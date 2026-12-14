#!/usr/bin/env python3
"""Build local test generators with matched original/indexed Pion dependencies."""

import argparse
import hashlib
import importlib.util
import json
import os
import subprocess
import zipfile
from datetime import UTC, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MODULE = "github.com/pion/webrtc/v4@v4.2.26"
MODULE_SUM = "h1:RX3FUQVHhr488sgPFJWthbbtxpuYNm3XAgYDEj4RDyQ="
SDK_MODULE = "github.com/livekit/server-sdk-go/v2@v2.20.1"
SDK_PATCH = ROOT / "deploy/rtc-simulation/server-sdk-v2.20.1-rtp-codecs.patch"
PATCH = ROOT / "deploy/rtc-simulation/webrtc-v4.2.26-ssrc-index.patch"


def module_hashes(root):
    return {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(root.rglob("*")) if p.is_file() and ".git" not in p.relative_to(root).parts}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--fixture-codecs", action="store_true", help="build explicit RTP codec support for the fixed media fixture")
    parser.add_argument("--tools-image", default="magicchat/rtc-simulation-tools:local")
    args = parser.parse_args()
    args.output = args.output.resolve()
    args.output.mkdir(parents=True, exist_ok=True)
    spec = importlib.util.spec_from_file_location("rtc_simulate", ROOT / "scripts/rtc-simulate.py")
    simulation = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(simulation)
    sources = simulation.source_hashes()
    scratch = ROOT / "tmp/rtc-generator-builds" / datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    scratch.mkdir(parents=True)
    info = json.loads(subprocess.check_output(["go", "mod", "download", "-json", MODULE]))
    if info["Sum"] != MODULE_SUM:
        raise ValueError("pinned Pion module checksum mismatch")
    cache = subprocess.check_output(["go", "env", "GOMODCACHE"], text=True).strip()
    image = json.loads(subprocess.check_output(["docker", "image", "inspect", args.tools_image]))[0]["Id"]
    commands = []

    def run(name, command, cwd=ROOT):
        with (args.output / f"{name}.log").open("w") as log:
            result = subprocess.run(command, cwd=cwd, env={**os.environ, "GOMAXPROCS": "4"}, stdout=log, stderr=subprocess.STDOUT, check=False)
        commands.append({"name": name, "command": command, "exit_code": result.returncode})
        (args.output / "commands.json").write_text(json.dumps(commands, indent=2))
        result.check_returncode()

    sdk = None
    if args.fixture_codecs:
        sdk_info = json.loads(subprocess.check_output(["go", "mod", "download", "-json", SDK_MODULE]))
        expected = [line.split()[2] for line in (ROOT/"server/go.sum").read_text().splitlines() if line.startswith("github.com/livekit/server-sdk-go/v2 v2.20.1 ")]
        if expected != [sdk_info["Sum"]]:
            raise ValueError("SDK checksum does not match the repository lock file")
        sdk = scratch / "server-sdk"
        sdk.mkdir()
        with zipfile.ZipFile(sdk_info["Zip"]) as archive:
            for entry in archive.infolist():
                path = sdk / Path(entry.filename).relative_to(SDK_MODULE)
                if entry.is_dir(): path.mkdir(parents=True, exist_ok=True)
                else:
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(archive.read(entry))
        run("sdk-checkout", ["git", "init", "-q"], sdk)
        run("sdk-patch-check", ["git", "apply", "--check", str(SDK_PATCH)], sdk)
        run("sdk-patch-apply", ["git", "apply", str(SDK_PATCH)], sdk)
        run("sdk-codec-format", ["gofmt", "-w", "room.go", "rtp_codecs_test.go"], sdk)
        run("sdk-codec-race", ["go", "test", "-p", "4", "-race", ".", "-run", "^TestExplicitRTPCodecs", "-count=1"], sdk)
    binaries = {}
    for role in ["baseline", "ssrc-index"]:
        module = scratch / f"webrtc-{role}"
        module.mkdir()
        with zipfile.ZipFile(info["Zip"]) as archive:
            for entry in archive.infolist():
                path = module / Path(entry.filename).relative_to(MODULE)
                if entry.is_dir():
                    path.mkdir(parents=True, exist_ok=True)
                else:
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(archive.read(entry))
        if role == "ssrc-index":
            run("module-checkout", ["git", "init", "-q"], module)
            run("patch-check", ["git", "apply", "--check", str(PATCH)], module)
            run("patch-apply", ["git", "apply", str(PATCH)], module)
            original = module_hashes(scratch / "webrtc-baseline")
            patched = module_hashes(module)
            changed = {key for key in original.keys() | patched.keys() if original.get(key) != patched.get(key)}
            if changed != {"peerconnection.go", "sdp.go", "ssrc_index_test.go"}:
                raise ValueError(f"unexpected patched dependency files: {sorted(changed)}")
        run(f"{role}-negotiation-race", ["go", "test", "-p", "4", "-race", ".", "-run", "^Test(UnhandledTracksMatchesRepeatedFiltering|TrackDetailsFromSDP|_SSRC_Groups|SetRemoteDescription|RTPReceiver.*|TrackRemote.*|PeerConnection_Renegotiation_.*)$", "-count=1"], module)
        if role == "ssrc-index":
            run("ssrc-index-benchmark", ["go", "test", "-p", "4", ".", "-run", "^$", "-bench", "^BenchmarkUnhandledTracks$", "-benchmem", "-benchtime=300ms"], module)
        modfile = scratch / f"{role}.mod"
        modfile.write_bytes((ROOT / "server/go.mod").read_bytes())
        modfile.with_suffix(".sum").write_bytes((ROOT / "server/go.sum").read_bytes())
        container_module = "/workspace/" + str(module.relative_to(ROOT))
        modfile.write_text(modfile.read_text() + f"\nreplace github.com/pion/webrtc/v4 => {container_module}\n")
        if sdk:
            modfile.write_text(modfile.read_text() + "\nreplace github.com/livekit/server-sdk-go/v2 => /workspace/" + str(sdk.relative_to(ROOT)) + "\n")
        binary = scratch / f"httpserver-{role}-linux-arm64.test"
        run(f"{role}-build", ["docker", "run", "--rm", "--cpus", "4", "--memory", "3g", "-v", f"{ROOT}:/workspace", "-v", f"{cache}:/go/pkg/mod:ro", "-v", "magicchat-rtc-simulation-build-cache:/root/.cache/go-build", args.tools_image, "go", "test", "-p", "4", "-modfile", "/workspace/" + str(modfile.relative_to(ROOT)), *(["-tags", "rtc_fixture_codecs"] if sdk else []), "-c", "-o", "/workspace/" + str(binary.relative_to(ROOT)), "."])
        if sources != simulation.source_hashes():
            raise ValueError("sources changed during generator build")
        run(f"{role}-robot-tests", ["docker", "run", "--rm", "--cpus", "2", "--memory", "1g", "-v", f"{ROOT}:/workspace:ro", "--entrypoint", "/workspace/" + str(binary.relative_to(ROOT)), args.tools_image, "-test.run", "^TestRTCBot", "-test.v", "-test.timeout", "60s"])
        build = {"mode": role, "module": MODULE, "module_sum": MODULE_SUM, "patch_sha256": hashlib.sha256(PATCH.read_bytes()).hexdigest() if role == "ssrc-index" else "none", "module_dir": str(module.relative_to(ROOT)), "module_source_sha256": module_hashes(module), "test_binary_sha256": hashlib.sha256(binary.read_bytes()).hexdigest(), "tools_image_id": image}
        build["fixture_codecs"] = bool(sdk)
        build["sdk_module"] = SDK_MODULE if sdk else None
        build["sdk_patch_sha256"] = hashlib.sha256(SDK_PATCH.read_bytes()).hexdigest() if sdk else None
        build["sdk_module_sum"] = sdk_info["Sum"] if sdk else None
        build["sdk_module_dir"] = str(sdk.relative_to(ROOT)) if sdk else None
        build["sdk_module_source_sha256"] = module_hashes(sdk) if sdk else None
        binary.with_suffix(".sources.json").write_text(json.dumps(sources, indent=2))
        binary.with_suffix(".build.json").write_text(json.dumps(build, indent=2))
        binaries[role] = {"binary": str(binary.relative_to(ROOT)), **build}
    (args.output / "build.json").write_text(json.dumps(binaries, indent=2))
    print(args.output / "build.json")


if __name__ == "__main__":
    main()
