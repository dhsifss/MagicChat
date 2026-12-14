#!/usr/bin/env python3
"""Serial, resumable 2–100-person matrix using a frozen local simulation profile."""

import argparse
import fcntl
import hashlib
import importlib.util
import json
import os
import shutil
import signal
import subprocess
import sys
import zipfile
from datetime import UTC, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ARTIFACTS = ROOT/"artifacts/rtc-load"
spec = importlib.util.spec_from_file_location("matrix_report", Path(__file__).with_name("rtc-matrix-report.py"))
report = importlib.util.module_from_spec(spec)
spec.loader.exec_module(report)


def now():
    return datetime.now(UTC).isoformat()


def option(command, key, value):
    if key in command:
        command[command.index(key)+1] = str(value)
    else:
        command.extend([key, str(value)])


def cases(counts, qualities, repetitions):
    return [{"id": f"r{repeat}-{count}p-{quality}", "repetition": repeat, "participants": count, "quality": quality, "status": "pending"}
            for repeat in range(1, repetitions+1) for count in counts
            for quality in qualities[(repeat-1) % len(qualities):]+qualities[:(repeat-1) % len(qualities)]]


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def capture(command):
    return subprocess.check_output(command, cwd=ROOT, text=True, timeout=30).strip()


def freeze(command, output):
    files = set()
    for base in ["client/shared", "client/web/src", "client/web/tests/browser", "server", "scripts", "deploy/livekit", "deploy/rtc-simulation"]:
        files.update(p for p in (ROOT/base).rglob("*") if p.is_file() and p.suffix in {".go", ".ts", ".tsx", ".mjs", ".py", ".html", ".yaml", ".yml", ".mod", ".sum", ".json", ".patch"} and not any(part in {"node_modules", ".git", "__pycache__"} for part in p.parts))
    files.update(ROOT/name for name in ["client/web/package.json", "client/web/pnpm-lock.yaml", "deploy/livekit/Dockerfile"])
    provenance = {str(p.relative_to(ROOT)): sha(p) for p in sorted(files)}
    binary = ROOT/command[command.index("--test-binary")+1]
    receipt = {"created_utc": now(), "source_sha256": provenance, "binary": str(binary.relative_to(ROOT)), "binary_sha256": sha(binary)}
    media_files = []
    if "--reuse-media-from" in command:
        media = ROOT/command[command.index("--reuse-media-from")+1]
        media_files = [media/"dynamic.y4m", *(media/"media").iterdir()]
    if "--audio-file" in command:
        media_files.append(ROOT/command[command.index("--audio-file")+1])
    receipt["media_sha256"] = {str(path.relative_to(ROOT)): sha(path) for path in media_files if path.is_file()}
    receipt["images"] = {name: json.loads(capture(["docker", "image", "inspect", name]))[0]["Id"] for name in [command[command.index("--sfu-image")+1], "magicchat/rtc-simulation-tools:local", "postgres:17-alpine"]}
    browser = command[command.index("--browser-executable")+1]
    receipt["browser_executable"] = browser
    receipt["browser_version"] = capture([browser, "--version"])
    with zipfile.ZipFile(output/"source-snapshot.zip", "w", zipfile.ZIP_DEFLATED) as archive:
        for path in files:
            archive.write(path, path.relative_to(ROOT))
    report.atomic(output/"freeze.json", json.dumps(receipt, indent=2)+"\n")
    return receipt


def verify(receipt):
    for path, digest in {**receipt["source_sha256"], **receipt["media_sha256"]}.items():
        if not (ROOT/path).is_file() or sha(ROOT/path) != digest:
            raise RuntimeError(f"frozen source changed: {path}")
    if sha(ROOT/receipt["binary"]) != receipt["binary_sha256"]:
        raise RuntimeError("frozen generator binary changed")
    for name, digest in receipt["images"].items():
        if json.loads(capture(["docker", "image", "inspect", name]))[0]["Id"] != digest:
            raise RuntimeError(f"frozen image changed: {name}")
    if capture([receipt["browser_executable"], "--version"]) != receipt["browser_version"]:
        raise RuntimeError("frozen browser version changed")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-command", type=Path, help="JSON argv from a calibrated rtc-simulate.py run")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--resume", type=Path)
    parser.add_argument("--participants", default="2,9,16,25,50,75,100")
    parser.add_argument("--qualities", default="360p,720p")
    parser.add_argument("--repetitions", type=int, default=1)
    parser.add_argument("--seconds", type=int, default=120)
    parser.add_argument("--warmup", type=int, default=30)
    parser.add_argument("--baseline", type=int, default=15)
    parser.add_argument("--post-leave", type=int, default=30)
    parser.add_argument("--fps-policy", choices=["legacy-30", "configured-24", "configured-15"], default="configured-15")
    args = parser.parse_args()
    if importlib.util.find_spec("matplotlib") is None:
        parser.error("use: uv run --with matplotlib python scripts/rtc-simulation-matrix.py ...")
    counts = [int(value) for value in args.participants.split(",")]
    qualities = args.qualities.split(",")
    if not counts or len(set(counts)) != len(counts) or any(not 2 <= n <= 100 for n in counts) or not qualities or len(set(qualities)) != len(qualities) or any(q not in {"360p", "720p", "1080p"} for q in qualities):
        parser.error("invalid matrix dimensions")
    if not 1 <= args.repetitions <= 3 or not 10 <= args.seconds <= 3600 or not 0 <= args.warmup <= 120 or not 0 <= args.baseline <= 120 or not 0 <= args.post_leave <= 300:
        parser.error("invalid repetitions or phase duration")
    output = (args.resume or args.output or ARTIFACTS/(datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")+"-full-matrix")).resolve()
    output.mkdir(parents=True, exist_ok=True)
    # One physical host / one set of test ports. The lock also protects resume.
    with (ARTIFACTS/"simulation-matrix.lock").open("w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            parser.error("another simulation matrix is running")
        if args.resume:
            plan = json.loads((output/"matrix.json").read_text())
            command = json.loads((output/"command.json").read_text())
            receipt = json.loads((output/"freeze.json").read_text())
            if any(case["status"] == "running" for case in plan["cases"]):
                parser.error("previous run still marked running; inspect and finalize it before resuming")
        else:
            if not args.base_command:
                parser.error("--base-command is required for a new batch")
            if (output/"matrix.json").exists():
                parser.error("output already contains a batch; use --resume")
            command = json.loads(args.base_command.read_text())
            if not isinstance(command, list) or len(command) < 2 or not command[1].endswith("scripts/rtc-simulate.py"):
                parser.error("base command must be an rtc-simulate.py argv")
            command[0] = sys.executable
            for key, value in [("--seconds", args.seconds), ("--warmup", args.warmup), ("--baseline-seconds", args.baseline), ("--post-leave-seconds", args.post_leave)]:
                option(command, key, value)
            if "--capture-playback" not in command:
                command.append("--capture-playback")
            report.atomic(output/"command.json", json.dumps(command, indent=2)+"\n")
            receipt = freeze(command, output)
            plan = {"id": output.name, "scope": "local single-host container simulation; active audio; fixed-media robots and product DUT", "started_utc": now(), "status": "running", "participants": sorted(counts), "qualities": qualities, "repetitions": args.repetitions, "steady_seconds": args.seconds, "warmup_seconds": args.warmup, "baseline_seconds": args.baseline, "post_leave_seconds": args.post_leave, "cases": cases(sorted(counts), qualities, args.repetitions)}
        if not args.resume:
            plan["fps_policy"] = args.fps_policy
            if "--video-profile" in command and command[command.index("--video-profile")+1] == "layout":
                plan["camera_profile"] = {"main_fps": 15, "thumbnail_fps": 5, "thumbnail_dimensions": [320, 180]}
        # uv environments can change between runner invocations.
        command[0] = sys.executable
        report.atomic(output/"command.json", json.dumps(command, indent=2))
        plan.update(status="running", runner_pid=os.getpid())
        (output/"runner.pid").write_text(str(os.getpid())+"\n")

        def save():
            plan["updated_utc"] = now()
            report.atomic(output/"matrix.json", json.dumps(plan, ensure_ascii=False, indent=2)+"\n")
            report.build(output)

        child = None

        def interrupt(signum, frame):
            raise KeyboardInterrupt

        signal.signal(signal.SIGTERM, interrupt)
        signal.signal(signal.SIGINT, interrupt)
        try:
            save()
            print(f"MATRIX={output}", flush=True)
            for case in plan["cases"]:
                if case["status"] != "pending":
                    continue
                verify(receipt)
                if shutil.disk_usage(ROOT).free < 15*1024**3:
                    raise RuntimeError("less than 15 GiB free; preserving results and stopping batch")
                actual = command.copy()
                option(actual, "--members", case["participants"])
                option(actual, "--quality", case["quality"])
                if "--video-profile" in actual and actual[actual.index("--video-profile")+1] == "layout":
                    option(actual, "--layout-remote-videos", 9 if case["participants"] >= 18 else 8)
                case.update(status="running", started_utc=now())
                save()
                print(f"START {case['id']} {now()}", flush=True)
                log_path = output/(case["id"]+".log")
                with log_path.open("w") as log:
                    child = subprocess.Popen(actual, cwd=ROOT, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
                    case["child_pid"] = child.pid
                    report.atomic(output/"matrix.json", json.dumps(plan, indent=2)+"\n")
                    code = child.wait(timeout=plan["steady_seconds"]+plan["warmup_seconds"]+plan["baseline_seconds"]+plan["post_leave_seconds"]+600)
                child = None
                for line in log_path.read_text().splitlines():
                    if line.startswith("ARTIFACTS="):
                        folder = Path(line.split("=", 1)[1]).resolve()
                        if folder.parent == ARTIFACTS and folder.is_dir():
                            case["run"] = folder.name
                            break
                case.update(status="completed" if code == 0 else "failed", exit_code=code, finished_utc=now())
                if case.get("run"):
                    folder = ARTIFACTS/case["run"]
                    report.atomic(folder/"reproduce-command.json", json.dumps(actual, indent=2))
                    with zipfile.ZipFile(output/"source-snapshot.zip") as archive:
                        for name in ["client/shared/rtc-browser-media.ts", "client/shared/rtc-subscriptions.ts"]:
                            target = folder/"source-snapshot"/name
                            target.parent.mkdir(parents=True, exist_ok=True)
                            target.write_bytes(archive.read(name))
                save()
                verify(receipt)
                print(f"END {case['id']} exit={code} run={case.get('run')} {now()}", flush=True)
                if case["participants"] == min(plan["participants"]) and code != 0:
                    raise RuntimeError("smallest-room video calibration failed; preserving evidence before larger scenarios")
            plan["status"] = "completed"
        except (KeyboardInterrupt, RuntimeError, OSError, subprocess.SubprocessError) as error:
            if child and child.poll() is None:
                # SIGINT lets rtc-simulate's finally block tear down its own containers.
                os.kill(child.pid, signal.SIGINT)
                try:
                    child.wait(timeout=90)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
            for case in plan["cases"]:
                if case["status"] == "running":
                    case.update(status="failed", finished_utc=now(), error=type(error).__name__+": "+str(error))
                    log_path = output/(case["id"]+".log")
                    for line in log_path.read_text().splitlines() if log_path.exists() else []:
                        if line.startswith("ARTIFACTS="):
                            case["run"] = Path(line.split("=", 1)[1]).name
            plan.update(status="interrupted" if isinstance(error, KeyboardInterrupt) else "blocked", error=type(error).__name__+": "+str(error))
            print(plan["error"], flush=True)
        finally:
            plan["finished_utc"] = now()
            save()
        return int(plan["status"] != "completed")


if __name__ == "__main__":
    raise SystemExit(main())
