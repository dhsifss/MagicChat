#!/usr/bin/env python3
"""Run Linux SFU/DB/generator containers and a native browser on one host."""

import argparse
import hashlib
import json
import os
import platform
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from datetime import UTC, datetime
from pathlib import Path

from rtc_html import report_html
from rtc_sfu_diagnostics import capture_admission
from rtc_host_resources import HostCPUWindow
from rtc_telemetry import DB_QUERY, LINUX_READ, parse_linux

ROOT = Path(__file__).resolve().parents[1]
SECRET = "secretsecretsecretsecretsecretsecret"


def run(*command, **kwargs):
    return subprocess.run(list(command), check=True, **kwargs)


def capture(*command):
    return run(*command, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30).stdout.strip()


def get(url):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(url, timeout=3) as response:
        return response.read()


def wait_ready(check, seconds=90):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        try:
            if check():
                return
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
        time.sleep(.5)
    raise TimeoutError("simulation service did not become ready")


def source_hashes():
    paths = sorted((ROOT / "server").rglob("*.go")) + [ROOT / "server/go.mod", ROOT / "server/go.sum"]
    return {str(path.relative_to(ROOT)): hashlib.sha256(path.read_bytes()).hexdigest() for path in paths}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host-ip", required=True, help="this Mac's reachable IPv4 interface address; advertised for container media")
    parser.add_argument("--layout-remote-videos", type=int, choices=[8, 9], default=8, help="layout probe: first page with local preview, or a full remote page")
    parser.add_argument("--headed", action="store_true", help="show the native browser DUT window for presentation validation")
    parser.add_argument("--browser-executable", type=Path, help="explicit locally installed browser for isolated DUT version comparisons")
    parser.add_argument("--audio-only", action="store_true", help="real product voice meeting; no camera publication")
    parser.add_argument("--members", type=int, default=9)
    parser.add_argument("--quality", choices=["360p", "720p", "1080p"], default="720p")
    parser.add_argument("--seconds", type=int, default=300)
    parser.add_argument("--baseline-seconds", type=int, default=0)
    parser.add_argument("--post-leave-seconds", type=int, default=0)
    parser.add_argument("--audio-file", type=Path, help="explicit 20ms Opus Ogg fixture; recorded by content hash")
    parser.add_argument("--warmup", type=int, default=10)
    parser.add_argument("--join-timeout-seconds", type=int, default=120, help="diagnostic robot admission HTTP budget; formal plan still requires readiness within 120s")
    parser.add_argument("--delay-ms", type=int, default=0, help="one-way SFU container egress netem delay")
    parser.add_argument("--loss-percent", type=float, default=0)
    parser.add_argument("--netem-seed", type=int, default=20261207)
    parser.add_argument("--sfu-batch-size", type=int, default=0, help="Linux UDP batch writes; 0 keeps the existing unbatched baseline")
    parser.add_argument("--sfu-batch-flush-ms", type=int, default=1)
    parser.add_argument("--sfu-udp-ports", type=int, default=8, help="Linux UDP mux socket count for controlled topology comparisons")
    parser.add_argument("--sfu-speaker-update-ms", type=int, default=0, help="speaker metadata interval; 0 preserves LiveKit's 400ms default")
    parser.add_argument("--robot-udp-read-buffer-kib", type=int, default=0, help="opt-in fixture process UDP SO_RCVBUF; 0 observes existing buffers")
    parser.add_argument("--robot-rtp-count", choices=["parsed", "fast"], default="parsed")
    parser.add_argument("--robot-peer-connection", choices=["dual", "single"], default="dual", help="test robot transport mode; native DUT keeps product defaults")
    parser.add_argument("--robot-process", choices=["combined", "separate"], default="combined", help="opt-in media child process in the same container and total quota")
    parser.add_argument("--robot-codec-profile", choices=["default", "fixture"], default="default")
    parser.add_argument("--robot-audio-subscriptions", choices=["all", "active"], default="active")
    parser.add_argument("--robot-audio-scene", choices=["quarter", "rotating-four", "single", "all"], default="quarter")
    parser.add_argument("--robot-join-concurrency", type=int, default=1, help="bounded robot admission workers; changes the joining ramp, not the steady media graph")
    parser.add_argument("--profile-sfu", action="store_true", help="capture 15 seconds of steady SFU CPU profile; diagnostic run")
    parser.add_argument("--diagnose-sfu-at-members", type=int, default=0, help="opt-in admission CPU, post-GC heap and goroutine profiles when online gauge reaches this count; 0 disables")
    parser.add_argument("--diagnose-generator-at-members", type=int, default=0, help="opt-in fixture admission profiles; separate mode samples only the media child")
    parser.add_argument("--profile-generator", action="store_true", help="capture 15 seconds of fixture CPU profile; diagnostic run")
    parser.add_argument("--profile-browser", action="store_true", help="capture 15 seconds of browser scheduling/compositor trace; diagnostic run")
    parser.add_argument("--capture-playback", action="store_true", help="save two meeting screenshots and video counters during warmup")
    parser.add_argument("--reuse-media-from", type=Path, help="reuse an earlier tmp/rtc-simulation/<UTC> media directory and dynamic.y4m byte for byte")
    parser.add_argument("--tools-image", default="magicchat/rtc-simulation-tools:local")
    parser.add_argument("--sfu-image", default="magicchat/rtc-sfu:speaker-discovery", help="explicit local SFU image with room-wide speaker discovery")
    parser.add_argument("--build", action="store_true", help="build the Linux test executable using the tools image and local Go module cache")
    parser.add_argument("--test-binary", type=Path, help="explicit locally built generator; requires source and dependency build receipts")
    for role, cpus, memory in [("sfu", 2, 1536), ("generator", 2, 2048), ("db", .5, 512)]:
        parser.add_argument(f"--{role}-cpus", type=float, default=cpus)
        parser.add_argument(f"--{role}-memory-mib", type=int, default=memory)
    for role in ["sfu", "generator"]:
        parser.add_argument(f"--{role}-go-memory-limit-mib", type=int, default=0, help="opt-in Go runtime soft memory limit; 0 keeps image defaults")
        parser.add_argument(f"--{role}-go-maxprocs", type=int, default=0, help="diagnostic Go CPU parallelism; 0 keeps automatic container defaults")
    parser.add_argument("--video-profile", choices=["baseline", "layout"], default="baseline", help="explicit new layout scenario; original single-layer baseline is retained")
    args = parser.parse_args()
    if args.layout_remote_videos == 9 and (args.video_profile != "layout" or args.members < 18):
        parser.error("nine remote videos require layout profile and at least 18 members")
    if sys.platform != "darwin":
        parser.error("this simulation runner currently supports a macOS host with arm64 Docker Linux")
    if args.browser_executable and not args.browser_executable.is_file():
        parser.error("browser executable does not exist")
    if not 2 <= args.members <= 100 or not 10 <= args.seconds <= 3600 or not 0 <= args.warmup <= 120:
        parser.error("members: 2–100; seconds: 10–3600; warmup: 0–120")
    if not 0 <= args.baseline_seconds <= 120 or not 0 <= args.post_leave_seconds <= 300:
        parser.error("baseline: 0–120; post-leave: 0–300 seconds")
    if args.audio_file and not args.audio_file.is_file():
        parser.error("audio-file does not exist")
    if args.diagnose_sfu_at_members != 0 and not 2 <= args.diagnose_sfu_at_members <= args.members:
        parser.error("SFU diagnostic threshold must be 0 or between 2 and the requested members")
    if args.diagnose_sfu_at_members and args.profile_sfu:
        parser.error("select admission diagnostics or steady SFU CPU profiling for one run")
    if args.diagnose_generator_at_members != 0 and not 2 <= args.diagnose_generator_at_members <= args.members:
        parser.error("generator diagnostic threshold must be 0 or between 2 and the requested members")
    if args.diagnose_generator_at_members and (args.profile_generator or args.diagnose_sfu_at_members):
        parser.error("select one admission diagnostic role and no overlapping generator CPU profile")
    if not 30 <= args.join_timeout_seconds <= 300:
        parser.error("join timeout: 30–300 seconds")
    if not 0 <= args.delay_ms <= 500 or not 0 <= args.loss_percent <= 10:
        parser.error("delay: 0–500ms; loss: 0–10%")
    if not 0 <= args.netem_seed < 2**32:
        parser.error("netem-seed must be an unsigned 32-bit integer")
    if not 0 <= args.sfu_batch_size <= 256 or not 1 <= args.sfu_batch_flush_ms <= 5:
        parser.error("batch size: 0–256; flush: 1–5 ms")
    if not 1 <= args.sfu_udp_ports <= 16:
        parser.error("SFU UDP port count: 1–16")
    if args.sfu_speaker_update_ms != 0 and not 100 <= args.sfu_speaker_update_ms <= 1000:
        parser.error("speaker update interval: 0 (default) or 100–1000 ms")
    if not 0 <= args.robot_udp_read_buffer_kib <= 4096:
        parser.error("robot UDP read buffer: 0–4096 KiB")
    if not 1 <= args.robot_join_concurrency <= 8:
        parser.error("robot join concurrency: 1–8")
    limits = {role: {"cpus": getattr(args, f"{role}_cpus"), "memory_mib": getattr(args, f"{role}_memory_mib")} for role in ["sfu", "generator", "db"]}
    if any(not .25 <= item["cpus"] <= 8 or not 256 <= item["memory_mib"] <= 8192 for item in limits.values()):
        parser.error("container CPU limit: 0.25–8 cores; memory: 256–8192 MiB")
    go_memory_limits = {role: getattr(args, f"{role}_go_memory_limit_mib") for role in ["sfu", "generator"]}
    go_maxprocs = {role: getattr(args, f"{role}_go_maxprocs") for role in ["sfu", "generator"]}
    if any(not 0 <= value <= 16 for value in go_maxprocs.values()):
        parser.error("Go parallelism: 0–16 (0=automatic)")
    if any(value != 0 and not 256 <= value < limits[role]["memory_mib"] for role, value in go_memory_limits.items()):
        parser.error("Go memory soft limit must be 0 or at least 256 MiB and below its container memory limit")
    if args.reuse_media_from:
        args.reuse_media_from = args.reuse_media_from.resolve()
        required = ["media/360p.h264", "media/720p.h264", "media/1080p.h264", "media/audio.ogg", "dynamic.y4m"]
        if not all((args.reuse_media_from / name).is_file() for name in required):
            parser.error("reuse-media-from must contain three H264 files, media/audio.ogg and dynamic.y4m")
    import ipaddress
    address = ipaddress.ip_address(args.host_ip)
    if address.version != 4 or address.is_loopback or address.is_unspecified or address.is_multicast:
        parser.error("host-ip must be a reachable IPv4 address of this host")
    # Binding proves this address belongs to the host; never probe an unrelated IP.
    with socket.socket() as sock:
        sock.bind((args.host_ip, 0))
    for number in [17470, 17490, 17880, 17881, 17898, *([17899] if args.profile_sfu or args.diagnose_sfu_at_members else [])]:
        with socket.socket() as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind(("127.0.0.1", number))
    info = json.loads(capture("docker", "info", "--format", "{{json .}}"))
    if sum(item["memory_mib"] for item in limits.values()) * 1024**2 > info["MemTotal"]:
        parser.error("combined container memory limits exceed Docker VM memory")
    if info["Architecture"] not in {"aarch64", "arm64"}:
        parser.error("this first simulation build currently requires an arm64 Docker engine")
    binary = args.test_binary.resolve() if args.test_binary else ROOT / "tmp/rtc-simulation/httpserver-linux-arm64.test"
    if args.test_binary and args.build:
        parser.error("build alternate test binaries with rtc-build-generator.py first")
    if not binary.is_relative_to(ROOT):
        parser.error("test binary must be inside the workspace for the container mount")
    if args.build:
        binary.parent.mkdir(parents=True, exist_ok=True)
        sources = source_hashes()
        module_cache = capture("go", "env", "GOMODCACHE")
        run("docker", "run", "--rm", "--cpus", "4", "--memory", "3g", "-v", f"{ROOT}:/workspace", "-v", f"{module_cache}:/go/pkg/mod:ro", "-v", "magicchat-rtc-simulation-build-cache:/root/.cache/go-build", args.tools_image, "go", "test", "-p", "4", "-c", "-o", f"/workspace/{binary.relative_to(ROOT)}", ".")
        if sources != source_hashes():
            parser.error("sources changed during compilation; rebuild before testing")
        binary.with_suffix(".sources.json").write_text(json.dumps(sources, indent=2))
    if not binary.exists():
        parser.error("build tmp/rtc-simulation/httpserver-linux-arm64.test with the documented Docker command first")
    # Reject a stale test executable; build provenance is written by prepare.
    provenance = json.loads(binary.with_suffix(".sources.json").read_text())
    if provenance != source_hashes():
        parser.error("test binary sources changed; run again with --build")
    generator_build = None
    if args.test_binary:
        generator_build = json.loads(binary.with_suffix(".build.json").read_text())
        if generator_build.get("validation_error"):
            parser.error("alternate generator build was invalidated; rebuild before testing")
        if generator_build["test_binary_sha256"] != hashlib.sha256(binary.read_bytes()).hexdigest():
            parser.error("alternate test binary does not match its build receipt")
        module = (ROOT / generator_build["module_dir"]).resolve()
        if not module.is_relative_to(ROOT):
            parser.error("alternate generator module must be inside the workspace")
        current = {str(p.relative_to(module)): hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(module.rglob("*")) if p.is_file() and ".git" not in p.relative_to(module).parts}
        if current != generator_build["module_source_sha256"]:
            parser.error("alternate generator dependency sources changed; rebuild before testing")
    if args.robot_codec_profile == "fixture" and not (generator_build or {}).get("fixture_codecs"):
        parser.error("fixture codecs require an explicit generator build with SDK provenance")
    if (generator_build or {}).get("fixture_codecs"):
        sdk = (ROOT / generator_build["sdk_module_dir"]).resolve()
        if not sdk.is_relative_to(ROOT):
            parser.error("fixture SDK sources must remain inside the workspace")
        current = {str(p.relative_to(sdk)): hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(sdk.rglob("*")) if p.is_file() and ".git" not in p.relative_to(sdk).parts}
        if current != generator_build["sdk_module_source_sha256"]:
            parser.error("fixture SDK sources changed; rebuild before testing")
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    output = ROOT / "artifacts/rtc-load" / f"{stamp}-simulation-{args.quality}-{args.members}p-delay{args.delay_ms}"
    output.mkdir(parents=True)
    scratch = ROOT / "tmp/rtc-simulation" / stamp
    scratch.mkdir(parents=True)
    media = scratch / "media"
    media.mkdir()
    prefix = f"mc-rtc-sim-{stamp.lower()}"
    network = prefix
    containers = {role: f"{prefix}-{role}" for role in ["db", "sfu", "generator"]}
    stop = threading.Event()
    diagnostics_stop = threading.Event()
    admission_profiler = None
    processes = []
    phase = "setup"
    results = []
    manifest = {
        "schema_version": 1, "run_id": stamp, "git_sha": capture("git", "rev-parse", "HEAD"),
        "simulation": True, "audio_only": args.audio_only, "hybrid": True, "dut_focus": "meeting-popup", "headed": args.headed, "quality": args.quality, "browser_members": args.members,
        "steady_seconds": args.seconds, "warmup_seconds": args.warmup,
        "baseline_seconds": args.baseline_seconds, "post_leave_seconds": args.post_leave_seconds,
        "audio_fixture": str(args.audio_file) if args.audio_file else "synthetic-tone",
        "join_timeout_seconds": args.join_timeout_seconds,
        "scope": f"single physical host; Docker Linux VM with independent SFU, database and combined business/generator containers; native {'headed' if args.headed else 'headless'} DUT; no distributed capacity claim",
        "platform": platform.platform(), "docker_vm": {key: info.get(key) for key in ["OperatingSystem", "Architecture", "NCPU", "MemTotal", "ServerVersion"]},
        "host": {"cpu": capture("sysctl", "-n", "machdep.cpu.brand_string"), "cpu_count": os.cpu_count(), "memory_bytes": int(capture("sysctl", "-n", "hw.memsize")), "agent_browser": capture("agent-browser", "--version"), "ffmpeg": capture("ffmpeg", "-version").splitlines()[0], "turn": False},
        "netem": {"direction": "SFU eth0 egress only; includes SFU signaling responses and media", "delay_ms": args.delay_ms, "loss_percent": args.loss_percent, "seed": args.netem_seed},
        "robot_audio_profile": "dtx", "robot_pacing": "paced", "sfu_udp_mode": "mux", "sfu_udp_ports": args.sfu_udp_ports,
        "robot_udp_read_buffer_kib": args.robot_udp_read_buffer_kib, "robot_rtp_count": args.robot_rtp_count,
        "robot_peer_connection": args.robot_peer_connection,
        "video_profile": args.video_profile, "target_video_fps": 15 if args.video_profile == "layout" else 30, "visible_tiles": 9, "thumbnail_dimensions": [320, 180],
        "thumbnail_video_fps": 5 if args.video_profile == "layout" else None,
        "layout_remote_videos": args.layout_remote_videos,
        "layout_rate_control": "VP9 realtime CBR" if args.video_profile == "layout" else None,
        "layout_video_bitrate_bps": {"main": {"360p": 300000, "720p": 750000, "1080p": 480000}[args.quality], "thumbnail": 60000} if args.video_profile == "layout" else None,
        "client_media_sha256": {name: hashlib.sha256((ROOT/name).read_bytes()).hexdigest() for name in ["client/shared/rtc-subscriptions.ts", "client/shared/rtc-browser-media.ts", "client/web/src/features/rtc/rtc-provider.tsx", "client/web/tests/browser/rtc-hybrid-load.mjs", "client/web/tests/browser/rtc-presentation-observer.mjs", "client/web/tests/browser/rtc-media-observer.ts"]},
        "robot_process": args.robot_process, "robot_codec_profile": args.robot_codec_profile,
        "robot_join_concurrency": args.robot_join_concurrency,
        "robot_audio_subscriptions": args.robot_audio_subscriptions, "robot_audio_scene": args.robot_audio_scene,
        "sfu_batch_io": {"batch_size": args.sfu_batch_size, "max_flush_interval_ms": args.sfu_batch_flush_ms if args.sfu_batch_size else None},
        "sfu_speaker_update_ms": args.sfu_speaker_update_ms or 400,
        "profile_sfu": args.profile_sfu,
        "diagnose_sfu_at_members": args.diagnose_sfu_at_members,
        "diagnose_generator_at_members": args.diagnose_generator_at_members,
        "profile_generator": args.profile_generator,
        "profile_browser": args.profile_browser,
        "capture_playback": args.capture_playback,
        "browser_executable": str(args.browser_executable) if args.browser_executable else "agent-browser-default",
        "sfu_image": args.sfu_image,
        "limits": limits,
        "go_memory_limits_mib": go_memory_limits,
        "go_maxprocs": go_maxprocs,
        "limitations": ["single physical host and shared Linux VM/kernel; virtual NIC/NAT, not independent machines or physical network", "business and robot generator share one container", f"{'headed' if args.headed else 'headless'} browser with synthetic capture; robots do not decode", f"DTX synthetic audio scene={args.robot_audio_scene}, subscriptions={args.robot_audio_subscriptions}; " + ("VP9 layered main15/thumbnail5" if args.video_profile == "layout" else "paced H264 K=4"), "one-way SFU egress shaping; no claim of symmetric RTT or public TURN", "tc random seed cannot reproduce packet scheduling; actual RTP losses are reported separately", "container memory usage is not process RSS; container stats include setup and cleanup unless explicitly windowed", "native browser RSS is a process-tree sum and can double-count shared pages; browser detection uses new Chromium roots during this run"],
        "source_sha256": {**provenance, "scripts/rtc-simulate.py": hashlib.sha256(Path(__file__).read_bytes()).hexdigest()},
        "test_binary_sha256": hashlib.sha256(binary.read_bytes()).hexdigest(),
        "generator_build": generator_build,
    }
    # HEAD alone does not identify the working tree used by the native DUT.
    dut_paths = [*sorted((ROOT / "client/shared").rglob("*.ts")), *sorted((ROOT / "client/web/src").rglob("*.ts")), *sorted((ROOT / "client/web/src").rglob("*.tsx")), *sorted((ROOT / "client/web/tests/browser").glob("*")), ROOT / "pnpm-lock.yaml", ROOT / "deploy/rtc-simulation/Dockerfile"]
    manifest["source_sha256"].update({str(path.relative_to(ROOT)): hashlib.sha256(path.read_bytes()).hexdigest() for path in dut_paths if path.is_file()})
    for name in ["client/web/package.json","client/web/pnpm-lock.yaml"]:
        manifest["source_sha256"][name] = hashlib.sha256((ROOT / name).read_bytes()).hexdigest()
    manifest["source_sha256"]["scripts/rtc_sfu_diagnostics.py"] = hashlib.sha256((ROOT / "scripts/rtc_sfu_diagnostics.py").read_bytes()).hexdigest()
    manifest["source_sha256"]["scripts/rtc_host_resources.py"] = hashlib.sha256((ROOT / "scripts/rtc_host_resources.py").read_bytes()).hexdigest()
    manifest["source_sha256"]["scripts/rtc_telemetry.py"] = hashlib.sha256((ROOT / "scripts/rtc_telemetry.py").read_bytes()).hexdigest()
    def save():
        (output / "manifest.json").write_text(json.dumps(manifest, indent=2))

    def event(name, **fields):
        with (output / "phases.jsonl").open("a") as stream:
            stream.write(json.dumps({"utc": datetime.now(UTC).isoformat(), "monotonic": time.monotonic(), "phase": name, **fields}) + "\n")
        print(name, fields, flush=True)

    def start(command, name, cwd=ROOT, env=None):
        log = (output / f"{name}.log").open("w")
        proc = subprocess.Popen(command, cwd=cwd, env=env, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        processes.append((proc, log))
        return proc

    def sample():
        tick = 0
        with (output / "container-resources.jsonl").open("w") as stream:
            while not stop.is_set():
                started = time.monotonic()
                try:
                    raw = capture("docker", "stats", "--no-stream", "--format", "{{json .}}", *containers.values())
                    stream.write(json.dumps({"utc": datetime.now(UTC).isoformat(), "monotonic": started, "phase": phase, "containers": [json.loads(line) for line in raw.splitlines()]}) + "\n")
                    stream.flush()
                    with (output / "host-memory.jsonl").open("a") as host_memory:
                        host_memory.write(json.dumps({"utc": datetime.now(UTC).isoformat(), "phase": phase, "vm_stat": capture("vm_stat")}) + "\n")
                    with (output / "container-cgroups.jsonl").open("a") as cgroups:
                        for role, name in containers.items():
                            try:
                                data = parse_linux(capture("docker", "exec", name, "sh", "-c", LINUX_READ))
                            except (OSError, ValueError, subprocess.SubprocessError):
                                continue
                            utc = datetime.now(UTC).isoformat()
                            with (output / "container-telemetry.jsonl").open("a") as telemetry:
                                telemetry.write(json.dumps({"utc": utc, "role": role, "phase": phase, "data": data}) + "\n")
                            counters = {key: value for group in ["cpu_stat", "memory_events", "memory_stat"] for key, value in data.get(group, {}).items()}
                            if counters:
                                cgroups.write(json.dumps({"utc": utc, "role": role, "phase": phase, "counters": counters}) + "\n")
                            if "udp" in data:
                                with (output / "container-udp.jsonl").open("a") as udp_stream:
                                    udp_stream.write(json.dumps({"utc": utc, "role": role, "phase": phase, "counters": data["udp"]}) + "\n")
                    if tick % 2 == 0:
                        try:
                            database = json.loads(capture("docker", "exec", containers["db"], "psql", "-XAt", "-U", "rtc_load_test", "-d", "rtc_load_test", "-c", DB_QUERY))
                            with (output / "database-stats.jsonl").open("a") as database_stream:
                                database_stream.write(json.dumps({"utc": datetime.now(UTC).isoformat(), "phase": phase, "data": database}) + "\n")
                        except (OSError, ValueError, subprocess.SubprocessError):
                            pass
                    filename = f"sfu-metrics-{tick:05d}.prom"
                    (output / filename).write_bytes(get("http://127.0.0.1:17898/metrics"))
                    with (output / "metrics-index.jsonl").open("a") as index:
                        index.write(json.dumps({"utc": datetime.now(UTC).isoformat(), "monotonic": time.monotonic(), "phase": phase, "file": filename}) + "\n")
                    business_filename = f"business-metrics-{tick:05d}.prom"
                    (output / business_filename).write_bytes(get("http://127.0.0.1:17490/metrics"))
                    with (output / "business-metrics-index.jsonl").open("a") as index:
                        index.write(json.dumps({"utc": datetime.now(UTC).isoformat(), "phase": phase, "file": business_filename}) + "\n")
                except (OSError, ValueError, subprocess.SubprocessError) as error:
                    event("sampling-error", error=type(error).__name__)
                tick += 1
                stop.wait(max(0., 5 - (time.monotonic() - started)))

    # Sample native Chromium separately: docker stats can take several seconds.
    initial_pids = set(capture("ps", "-axo", "pid=").split())
    browser_roots = set()

    def sample_browser():
        cpu_window = HostCPUWindow()
        with (output / "process-resources.jsonl").open("w") as stream:
            while not stop.is_set():
                started = time.monotonic()
                try:
                    table = {}
                    cpu_table = {}
                    for line in capture("ps", "-axo", "pid=,ppid=,%cpu=,rss=,time=,args=").splitlines():
                        row = line.strip().split(None, 5)
                        if len(row) != 6:
                            continue
                        if row[0] not in initial_pids and "--remote-debugging-port" in row[5] and "--user-data-dir" in row[5] and "--type=" not in row[5]:
                            browser_roots.add(int(row[0]))
                        table[int(row[0])] = {"pid": int(row[0]), "ppid": int(row[1]), "cpu_percent_ps": float(row[2]), "rss_kib": int(row[3]), "cpu_time": row[4]}
                        cpu_table[int(row[0])] = {"command":row[5],"cpu_time":row[4]}
                    snapshot = {}
                    browser_pids = set()
                    for root in browser_roots:
                        selected = {root}
                        while True:
                            children = {pid for pid, row in table.items() if row["ppid"] in selected}
                            if children <= selected:
                                break
                            selected.update(children)
                        snapshot[f"browser-{root}"] = [table[pid] for pid in selected if pid in table]
                        browser_pids.update(selected)
                    stream.write(json.dumps({"utc": datetime.now(UTC).isoformat(), "monotonic": started, "phase": phase, "processes": snapshot,"host_cpu_window":cpu_window.observe(started,cpu_table,browser_pids)}) + "\n")
                    stream.flush()
                except (OSError, ValueError, subprocess.SubprocessError) as error:
                    event("browser-sampling-error", error=type(error).__name__)
                stop.wait(max(0., 1 - (time.monotonic() - started)))

    save()
    print(f"ARTIFACTS={output}", flush=True)
    # Container usage and process RSS remain distinct measurements.
    (output / "process-resources.jsonl").write_text("")
    sampler = None
    browser_sampler = None
    created = []
    network_created = False
    try:
        event("generate-media")
        with (output / "media-build.log").open("w") as log:
            if args.reuse_media_from:
                for name in ["360p.h264", "720p.h264", "1080p.h264", "audio.ogg"]:
                    shutil.copyfile(args.reuse_media_from / "media" / name, media / name)
                shutil.copyfile(args.reuse_media_from / "dynamic.y4m", scratch / "dynamic.y4m")
                manifest["media_reused_from"] = str(args.reuse_media_from.relative_to(ROOT)) if args.reuse_media_from.is_relative_to(ROOT) else str(args.reuse_media_from)
            else:
                for quality, width, height, bitrate in [("360p", 640, 360, 800000), ("720p", 1280, 720, 2000000), ("1080p", 1920, 1080, 4000000)]:
                    run("ffmpeg", "-f", "lavfi", "-i", f"testsrc2=size={width}x{height}:rate=30", "-t", "2", "-c:v", "libx264", "-threads", "2", "-preset", "veryfast", "-tune", "zerolatency", "-profile:v", "baseline", "-level:v", "4.0", "-pix_fmt", "yuv420p", "-b:v", str(bitrate), "-maxrate", str(bitrate), "-bufsize", str(bitrate*2), "-g", "30", "-bf", "0", "-x264-params", "aud=1:repeat-headers=1:scenecut=0:slices=1", "-f", "h264", str(media/f"{quality}.h264"), stdout=log, stderr=subprocess.STDOUT)
                run("ffmpeg", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "2", "-c:a", "libopus", "-ac", "1", "-b:a", "24k", "-vbr", "off", "-frame_duration", "20", "-application", "voip", str(media/"audio.ogg"), stdout=log, stderr=subprocess.STDOUT)
                run("ffmpeg", "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=30", "-t", "2", "-pix_fmt", "yuv420p", "-f", "yuv4mpegpipe", str(scratch/"dynamic.y4m"), stdout=log, stderr=subprocess.STDOUT)
        if args.video_profile == "layout":
            if args.reuse_media_from:
                raise ValueError("layout media must be freshly generated")
            with (output / "layout-media-build.log").open("w") as log:
                for quality, width, height, bitrate, fps in [("thumbnail", 320, 180, 60000, 5), ("360p", 640, 360, 300000, 15), ("720p", 1280, 720, 750000, 15), ("1080p", 1920, 1080, 480000, 24)]:
                    run("ffmpeg", "-y", "-f", "lavfi", "-i", f"testsrc2=size={width}x{height}:rate={fps}", "-t", "2", "-c:v", "libvpx-vp9", "-threads", "2", "-deadline", "realtime", "-cpu-used", "5", "-row-mt", "1", "-pix_fmt", "yuv420p", "-b:v", str(bitrate), "-minrate", str(bitrate), "-maxrate", str(bitrate), "-bufsize", str(bitrate*2), "-g", str(fps*2), "-f", "ivf", str(media/f"{quality}.ivf"), stdout=log, stderr=subprocess.STDOUT)
        if args.audio_file:
            shutil.copyfile(args.audio_file, media / "audio.ogg")
        manifest["robot_media_sha256"] = {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in media.iterdir()}
        manifest["dut_capture_sha256"] = hashlib.sha256((scratch / "dynamic.y4m").read_bytes()).hexdigest()
        manifest["images"] = {image: json.loads(capture("docker", "image", "inspect", image))[0]["Id"] for image in [args.tools_image, args.sfu_image, "postgres:17-alpine"]}
        manifest["sfu_image_labels"] = json.loads(capture("docker", "image", "inspect", args.sfu_image))[0]["Config"].get("Labels", {})
        if manifest["sfu_image_labels"].get("magicchat.rtc.speaker-discovery-patch", "none") == "none":
            raise ValueError("active audio requires an SFU with verified room-wide speaker discovery")
        config = scratch/"livekit.yaml"
        udp_ports = "17882" if args.sfu_udp_ports == 1 else f"17882-{17881 + args.sfu_udp_ports}"
        config.write_text(f'port: 7880\nbind_addresses: ["0.0.0.0"]\nprometheus:\n  port: 6789\nrtc:\n  tcp_port: 7881\n  udp_port: {udp_ports}\n  node_ip: {args.host_ip}\n  use_external_ip: false\n  advertise_internal_ip: true\nroom:\n  auto_create: false\n  empty_timeout: 360\n  departure_timeout: 360\nkeys:\n  devkey: {SECRET}\nlogging:\n  level: warn\n')
        if args.sfu_batch_size:
            config.write_text(config.read_text().replace("  tcp_port: 7881\n", f"  tcp_port: 7881\n  batch_io:\n    batch_size: {args.sfu_batch_size}\n    max_flush_interval: {args.sfu_batch_flush_ms}ms\n"))
        if args.sfu_speaker_update_ms:
            config.write_text(config.read_text() + f"audio:\n  update_interval: {args.sfu_speaker_update_ms}\n")
        if args.profile_sfu or args.diagnose_sfu_at_members:
            config.write_text(config.read_text() + "debug_handler:\n  port: 6790\n")
        config.chmod(0o600)
        run("docker", "network", "create", network, stdout=subprocess.DEVNULL)
        network_created = True
        def container(role, image, options, command):
            limit = manifest["limits"][role]
            if go_memory_limits.get(role):
                options = [*options, "-e", f"GOMEMLIMIT={go_memory_limits[role]}MiB"]
            if go_maxprocs.get(role):
                options = [*options, "-e", f"GOMAXPROCS={go_maxprocs[role]}"]
            run("docker", "create", "--name", containers[role], "--network", network, "--network-alias", role, "--cpus", str(limit["cpus"]), "--memory", f"{limit['memory_mib']}m", *options, image, *command, stdout=subprocess.DEVNULL)
            created.append(role)
            run("docker", "start", containers[role], stdout=subprocess.DEVNULL)
        container("db", "postgres:17-alpine", ["-e", "POSTGRES_USER=rtc_load_test", "-e", "POSTGRES_DB=rtc_load_test", "-e", "POSTGRES_HOST_AUTH_METHOD=trust", "--tmpfs", "/var/lib/postgresql/data"], [])
        wait_ready(lambda: subprocess.run(["docker", "exec", containers["db"], "pg_isready", "-U", "rtc_load_test"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False).returncode == 0)
        container("sfu", args.sfu_image, ["-v", f"{config}:/etc/livekit.yaml:ro", "-p", "127.0.0.1:17880:7880", "-p", "127.0.0.1:17898:6789", *(["-p", "127.0.0.1:17899:6790"] if args.profile_sfu or args.diagnose_sfu_at_members else []), "-p", f"{args.host_ip}:17881:7881/tcp", "-p", f"{args.host_ip}:{udp_ports}:{udp_ports}/udp"], ["--config", "/etc/livekit.yaml"])
        wait_ready(lambda: get("http://127.0.0.1:17880") is not None)
        netem = ["netem", "limit", "10000"]
        if args.delay_ms:
            netem += ["delay", f"{args.delay_ms}ms"]
        if args.loss_percent:
            netem += ["loss", f"{args.loss_percent}%"]
        netem += ["seed", str(args.netem_seed)]
        helper = ["docker", "run", "--rm", "--network", f"container:{containers['sfu']}", "--cap-add", "NET_ADMIN", "--entrypoint", "tc", args.tools_image]
        if args.delay_ms or args.loss_percent:
            run(*helper, "qdisc", "replace", "dev", "eth0", "root", *netem)
        (output/"qdisc-before.txt").write_text(capture(*helper, "-s", "qdisc", "show", "dev", "eth0"))
        ready = scratch/"browser-ready.json"
        envs = {"POSTGRES_TEST_DSN": "postgres://rtc_load_test@db:5432/rtc_load_test?sslmode=disable", "LIVEKIT_TEST_URL": "http://sfu:7880", "LIVEKIT_BROWSER_FIXTURE_PATH": f"/workspace/{ready.relative_to(ROOT)}", "LIVEKIT_BROWSER_CONTAINER": "true", "LIVEKIT_BROWSER_MEMBERS": str(args.members), "LIVEKIT_BROWSER_BOT_MEDIA_DIR": f"/workspace/{media.relative_to(ROOT)}", "LIVEKIT_BROWSER_BOT_AUDIO_PROFILE": "dtx", "LIVEKIT_BROWSER_BOT_PACING": "paced", "LIVEKIT_BROWSER_BOT_UDP_READ_BUFFER_KIB": str(args.robot_udp_read_buffer_kib), "LIVEKIT_BROWSER_BOT_RTP_COUNT": args.robot_rtp_count}
        if args.profile_generator or args.diagnose_generator_at_members:
            envs["LIVEKIT_BROWSER_PROFILE"] = "true"
        envs["LIVEKIT_BROWSER_BOT_PEER_CONNECTION"] = args.robot_peer_connection
        envs["LIVEKIT_BROWSER_BOT_PROCESS"] = args.robot_process
        envs["LIVEKIT_BROWSER_AUDIO_ONLY"] = str(args.audio_only).lower()
        envs["LIVEKIT_BROWSER_VIDEO_PROFILE"] = args.video_profile
        envs["LIVEKIT_BROWSER_LAYOUT_REMOTE_VIDEOS"] = str(args.layout_remote_videos)
        envs["LIVEKIT_BROWSER_BOT_CODEC_PROFILE"] = args.robot_codec_profile
        envs["LIVEKIT_BROWSER_BOT_AUDIO_SUBSCRIPTIONS"] = args.robot_audio_subscriptions
        envs["LIVEKIT_BROWSER_BOT_AUDIO_SCENE"] = args.robot_audio_scene
        envs["LIVEKIT_BROWSER_BOT_JOIN_CONCURRENCY"] = str(args.robot_join_concurrency)
        options = ["-v", f"{ROOT}:/workspace:ro", "-v", f"{scratch}:/workspace/{scratch.relative_to(ROOT)}", "-p", "127.0.0.1:17490:17490", "--entrypoint", f"/workspace/{binary.relative_to(ROOT)}"]
        for key, value in envs.items():
            options += ["-e", f"{key}={value}"]
        container("generator", args.tools_image, options, ["-test.run", "^TestRTCBrowserFixture$", "-test.v", "-test.timeout", f"{args.seconds+args.warmup+args.baseline_seconds+args.post_leave_seconds+600}s"])
        wait_ready(ready.exists)
        manifest["container_inspect"] = {role: json.loads(capture("docker", "inspect", containers[role]))[0]["HostConfig"] for role in created}
        manifest["container_go_environment"] = {role: [value for value in json.loads(capture("docker", "inspect", containers[role]))[0]["Config"]["Env"] if value.startswith(("GOMEMLIMIT=", "GOGC=", "GOMAXPROCS="))] for role in created}
        save()
        sampler = threading.Thread(target=sample, daemon=True)
        sampler.start()
        browser_sampler = threading.Thread(target=sample_browser, daemon=True)
        browser_sampler.start()
        if args.baseline_seconds:
            event("idle-baseline", seconds=args.baseline_seconds)
            stop.wait(args.baseline_seconds)
        phase = "hybrid-load"
        event(phase, status="started")
        env = {**os.environ, "RTC_TEST_TARGET": "http://127.0.0.1:17490", "RTC_LOAD_STATIC": "1"}
        vite = start(["pnpm", "exec", "vite", "--config", "tests/browser/vite.config.ts", "--port", "17470", "--strictPort"], "vite", ROOT/"client/web", env)
        wait_ready(lambda: vite.poll() is None and get("http://127.0.0.1:17470/tests/browser/rtc.html") is not None)
        driver_env = {**env, "RTC_LOAD_OUTPUT": str(output/"browser"), "RTC_LOAD_MEMBERS": str(args.members), "RTC_LOAD_QUALITY": args.quality, "RTC_LOAD_SECONDS": str(args.seconds), "RTC_LOAD_WARMUP": str(args.warmup), "RTC_LOAD_POST_LEAVE_SECONDS": str(args.post_leave_seconds), "RTC_LOAD_JOIN_TIMEOUT_SECONDS": str(args.join_timeout_seconds), "RTC_CALIBRATION_VIDEO": str(scratch/"dynamic.y4m"), "RTC_LOAD_HEADED": str(args.headed).lower()}
        driver_env["RTC_LOAD_AUDIO_ONLY"] = str(args.audio_only).lower()
        driver_env["RTC_LOAD_VIDEO_PROFILE"] = args.video_profile
        driver_env["RTC_LOAD_LAYOUT_REMOTE_VIDEOS"] = str(args.layout_remote_videos)
        driver_env["RTC_LOAD_PROFILE_BROWSER"] = str(args.profile_browser).lower()
        driver_env["RTC_LOAD_CAPTURE_PLAYBACK"] = str(args.capture_playback).lower()
        if args.browser_executable:
            driver_env["RTC_LOAD_BROWSER_EXECUTABLE"] = str(args.browser_executable.resolve())
        driver = start(["node", "tests/browser/rtc-hybrid-load.mjs"], "browser-driver", ROOT/"client/web", driver_env)
        if args.diagnose_sfu_at_members or args.diagnose_generator_at_members:
            role = "generator" if args.diagnose_generator_at_members else "sfu"
            threshold = args.diagnose_generator_at_members or args.diagnose_sfu_at_members
            admission_profiler = threading.Thread(target=capture_admission, args=(output, threshold, diagnostics_stop, args.join_timeout_seconds+60, event, role), daemon=True)
            admission_profiler.start()
        generator_profiler = None
        if args.profile_generator:
            def profile_generator():
                try:
                    events = output / "browser/events.jsonl"
                    wait_ready(lambda: events.exists() and any(json.loads(line)["phase"] == "steady" for line in events.read_text().splitlines()), seconds=args.join_timeout_seconds+120)
                    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                    with opener.open("http://127.0.0.1:17490/__rtc-test/cpu-profile?seconds=15", timeout=25) as response:
                        (output / "generator-cpu.pprof").write_bytes(response.read())
                except (OSError, ValueError, subprocess.SubprocessError) as error:
                    event("generator-profile-error", error=str(error))
            generator_profiler = threading.Thread(target=profile_generator, daemon=True)
            generator_profiler.start()
        profiler = None
        if args.profile_sfu:
            def profile():
                try:
                    events = output / "browser/events.jsonl"
                    wait_ready(lambda: events.exists() and any(json.loads(line)["phase"] == "steady" for line in events.read_text().splitlines()), seconds=240)
                    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                    with opener.open("http://127.0.0.1:17899/debug/pprof/profile?seconds=15", timeout=25) as response:
                        (output / "sfu-cpu.pprof").write_bytes(response.read())
                except (OSError, ValueError, subprocess.SubprocessError) as error:
                    event("profile-error", error=str(error))
            profiler = threading.Thread(target=profile, daemon=True)
            profiler.start()
        try:
            code = driver.wait(timeout=args.seconds+args.warmup+args.post_leave_seconds+max(240, args.join_timeout_seconds+120))
        except subprocess.TimeoutExpired:
            code = 124
            event("driver-timeout")
        results.append({"case": phase, "exit_code": code, "log": "browser-driver.log"})
        diagnostics_stop.set()
        if admission_profiler:
            admission_profiler.join(timeout=30)
        if profiler:
            profiler.join(timeout=30)
        if generator_profiler:
            generator_profiler.join(timeout=30)
        event(phase, exit_code=code)
        (output/"qdisc-after.txt").write_text(capture(*helper, "-s", "qdisc", "show", "dev", "eth0"))
        # Persist observed network/resource state before teardown.
        for role in created:
            (output/f"{role}-netdev.txt").write_text(capture("docker", "exec", containers[role], "cat", "/proc/net/dev"))
            (output/f"{role}-net-snmp.txt").write_text(capture("docker", "exec", containers[role], "cat", "/proc/net/snmp"))
        manifest["container_final_state"] = {role: json.loads(capture("docker", "inspect", containers[role]))[0]["State"] for role in created}
        phase = "cleanup"
        request = urllib.request.Request("http://127.0.0.1:17490/__rtc-test/stop", method="POST")
        with urllib.request.urlopen(request, timeout=5):
            pass
        manifest["completed"] = True
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        manifest["error"] = f"{type(error).__name__}: {error}"
        results.append({"case": phase, "exit_code": 1, "error": manifest["error"]})
        event("error", error=manifest["error"])
    finally:
        stop.set()
        diagnostics_stop.set()
        if admission_profiler:
            admission_profiler.join(timeout=30)
        if sampler:
            sampler.join(timeout=15)
        if browser_sampler:
            browser_sampler.join(timeout=5)
        for proc, log in reversed(processes):
            if proc.poll() is None:
                os.killpg(proc.pid, signal.SIGTERM)
                try:
                    proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    os.killpg(proc.pid, signal.SIGKILL)
                    proc.wait()
            log.close()
        for role in reversed(created):
            with (output/f"{role}.log").open("w") as log:
                subprocess.run(["docker", "logs", containers[role]], stdout=log, stderr=subprocess.STDOUT, check=False)
            subprocess.run(["docker", "rm", "-f", containers[role]], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
        if network_created:
            subprocess.run(["docker", "network", "rm", network], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
        manifest.update(results=results, finished_at=datetime.now(UTC).isoformat())
        save()
        event("finished", results=results)
    with (output/"report-generation.json").open("w") as log:
        run(sys.executable, str(ROOT/"scripts/rtc-report.py"), str(output), stdout=log, stderr=subprocess.STDOUT)
    report = (output/"report.md").read_text()
    report = report.replace("# 本地 RTC 混合媒体测试结果", "# 单机 Linux 多节点模拟测试")
    report = report.replace("SFU、数据库、业务 worker 与媒体机器人共用本机。", "SFU、数据库、业务／发生器位于独立 Linux 容器，DUT 为宿主浏览器；所有角色共用同一物理机。")
    report += f"\n本轮网络：SFU 容器 eth0 单向出口延迟 {args.delay_ms} ms，随机丢包 {args.loss_percent}%。qdisc 实际配置与统计见 qdisc-before.txt／qdisc-after.txt。资源限额、Docker VM 规格和镜像 ID 见 manifest.json，容器原始 CPU／内存用量见 container-resources.jsonl；这些内存值不作为进程 RSS。\n"
    (output/"report.md").write_text(report)
    (output/"report.html").write_text(report_html(report, "单机多节点模拟测试"))
    return int(not results or any(row["exit_code"] for row in results))


if __name__ == "__main__":
    raise SystemExit(main())
