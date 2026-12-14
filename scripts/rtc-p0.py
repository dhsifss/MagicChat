#!/usr/bin/env python3
"""Run isolated local RTC P0 checks and save raw resource and media evidence."""

import argparse
import hashlib
import json
import os
import platform
import signal
import socket
import subprocess
import threading
import time
import urllib.request
from datetime import UTC, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def utc():
    return datetime.now(UTC).isoformat()


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def udp_range(count):
    for _ in range(100):
        sockets = []
        try:
            first = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            sockets.append(first)
            first.bind(("127.0.0.1", 0))
            start = first.getsockname()[1]
            if start + count > 65535:
                continue
            for offset in range(1, count):
                sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
                sockets.append(sock)
                sock.bind(("127.0.0.1", start + offset))
            return str(start) if count == 1 else f"{start}-{start + count - 1}"
        except OSError:
            continue
        finally:
            for sock in sockets:
                sock.close()
    raise RuntimeError("could not allocate local UDP range")


def fetch(url):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(url, timeout=3) as response:
        return response.read()


def wait_ready(check, process, timeout=40):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"service exited: {process.returncode}")
        try:
            if check():
                return
        except (OSError, ValueError):
            pass
        time.sleep(0.25)
    raise TimeoutError("service readiness timed out")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--sfu-ice-profile",
        choices=["all", "loopback"],
        default="all",
        help="explicit interface scope for local ICE candidate gathering",
    )
    parser.add_argument(
        "--sfu-port-range-size",
        type=int,
        default=256,
        help="candidate UDP port budget in per-connection mode",
    )
    parser.add_argument("--robot-pacing", choices=["burst", "paced"], default="burst")
    parser.add_argument(
        "--sfu-udp-mode", choices=["mux", "per-connection"], default="mux"
    )
    parser.add_argument(
        "--robot-audio-profile", choices=["continuous", "dtx"], default="continuous"
    )
    parser.add_argument(
        "--sfu-send-side-bwe",
        action="store_true",
        help="compare asynchronous SFU sending with send-side congestion control",
    )
    parser.add_argument(
        "--profile-sfu",
        action="store_true",
        help="enable loopback SFU pprof for a diagnostic run",
    )
    parser.add_argument(
        "--sfu-udp-ports",
        type=int,
        default=1,
        help="number of SFU UDP mux sockets for a topology comparison",
    )
    parser.add_argument(
        "--livekit", type=Path, default=ROOT / "tmp/rtc-tools/livekit-server"
    )
    parser.add_argument(
        "--postgres-bin", type=Path, default=Path("/opt/homebrew/opt/postgresql@17/bin")
    )
    parser.add_argument("--soak-seconds", type=int, default=60)
    parser.add_argument("--skip-browser", action="store_true")
    parser.add_argument("--skip-soak", action="store_true")
    parser.add_argument("--browser-members", type=int, default=2)
    parser.add_argument(
        "--hybrid", action="store_true", help="one browser DUT plus Go media robots"
    )
    parser.add_argument("--quality", choices=["360p", "720p", "1080p"], default="360p")
    parser.add_argument("--steady-seconds", type=int, default=60)
    parser.add_argument("--warmup-seconds", type=int, default=10)
    parser.add_argument(
        "--skip-preflight",
        action="store_true",
        help="reuse a previously passed two-end media preflight",
    )
    args = parser.parse_args()
    if not 256 <= args.sfu_port_range_size <= 4096:
        parser.error("--sfu-port-range-size must be 256–4096")
    if not 1 <= args.sfu_udp_ports <= 16:
        parser.error("--sfu-udp-ports must be 1–16")
    if not 5 <= args.soak_seconds <= 3600:
        parser.error("--soak-seconds must be between 5 and 3600")
    if not 2 <= args.browser_members <= (100 if args.hybrid else 9):
        parser.error(
            "--browser-members must be 2–100 for hybrid or 2–9 for browser-only calibration"
        )
    if not 5 <= args.steady_seconds <= 3600 or not 0 <= args.warmup_seconds <= 300:
        parser.error("steady seconds must be 5–3600; warmup seconds must be 0–300")
    args.livekit = args.livekit.resolve()
    run_id = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    suffix = f"hybrid-{args.quality}-{args.browser_members}p" if args.hybrid else "p0"
    output = ROOT / "artifacts/rtc-load" / f"{run_id}-{suffix}"
    output.mkdir(parents=True)
    scratch = ROOT / "tmp/rtc-load" / run_id
    scratch.mkdir(parents=True)
    pgdata = scratch / "postgres"
    phase = "setup"
    services = []
    roles = {}
    stop_sampling = threading.Event()
    pg_started = False
    completed = False
    samples_thread = None
    results = []
    resource_stop = {"reason": None}
    initial_pids = set(
        subprocess.check_output(["ps", "-axo", "pid="], text=True).split()
    )
    pgport, sfuport, tcpport, metricsport = [port() for _ in range(4)]
    udpport = udp_range(
        args.sfu_port_range_size
        if args.sfu_udp_mode == "per-connection"
        else args.sfu_udp_ports
    )
    upstream = f"http://127.0.0.1:{sfuport}"
    env = os.environ.copy()
    # Never inherit opt-in test fixtures or relay settings from another task.
    for key in list(env):
        if (
            key.startswith(("LIVEKIT_TEST_", "LIVEKIT_BROWSER_"))
            or key == "LIVEKIT_MOBILE_FIXTURE_PATH"
        ):
            env.pop(key)
    env.update(
        POSTGRES_TEST_DSN=f"postgres://rtc_load_test@127.0.0.1:{pgport}/rtc_load_test?sslmode=disable",
        LIVEKIT_TEST_URL=upstream,
    )

    def run(command, **kwargs):
        return subprocess.run(list(map(str, command)), check=True, **kwargs)

    def start(command, name, cwd=ROOT, extra=None):
        log = (output / f"{name}.log").open("w")
        proc = subprocess.Popen(
            list(map(str, command)),
            cwd=cwd,
            env={**env, **(extra or {})},
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        services.append((proc, log))
        roles[name] = proc.pid
        return proc

    def finish(proc):
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGTERM)
            try:
                proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait()

    def event(name, **fields):
        with (output / "phases.jsonl").open("a") as stream:
            stream.write(
                json.dumps(
                    {
                        "utc": utc(),
                        "monotonic": time.monotonic(),
                        "phase": name,
                        **fields,
                    }
                )
                + "\n"
            )
        print(name, fields, flush=True)

    def sample():
        tick = 0
        with (output / "process-resources.jsonl").open("w") as stream:
            while not stop_sampling.is_set():
                sample_started = time.monotonic()
                try:
                    raw = subprocess.check_output(
                        ["ps", "-axo", "pid=,ppid=,%cpu=,rss=,time=,args="], text=True
                    )
                    table = {}
                    for line in raw.splitlines():
                        row = line.strip().split(None, 5)
                        if len(row) == 6:
                            if (
                                phase in {"browser-calibration", "hybrid-load"}
                                and row[0] not in initial_pids
                                and "--remote-debugging-port" in row[5]
                                and "--user-data-dir" in row[5]
                                and "--type=" not in row[5]
                            ):
                                roles[f"browser-{row[0]}"] = int(row[0])
                            table[int(row[0])] = {
                                "pid": int(row[0]),
                                "ppid": int(row[1]),
                                "cpu_percent_ps": float(row[2]),
                                "rss_kib": int(row[3]),
                                "cpu_time": row[4],
                                "executable": row[5].split(" --", 1)[0],
                            }
                    snapshot = {}
                    for name, root in list(roles.items()):
                        selected = {root}
                        for _ in range(8):
                            selected.update(
                                pid
                                for pid, row in table.items()
                                if row["ppid"] in selected
                            )
                        snapshot[name] = [
                            row for pid, row in table.items() if pid in selected
                        ]
                    stream.write(
                        json.dumps(
                            {
                                "utc": utc(),
                                "monotonic": time.monotonic(),
                                "phase": phase,
                                "processes": snapshot,
                            }
                        )
                        + "\n"
                    )
                    stream.flush()
                    if tick % 5 == 0:
                        if phase in {"browser-calibration", "hybrid-load"}:
                            pressure = int(
                                subprocess.check_output(
                                    [
                                        "sysctl",
                                        "-n",
                                        "kern.memorystatus_vm_pressure_level",
                                    ],
                                    text=True,
                                )
                            )
                            if pressure >= 2:
                                resource_stop["reason"] = "host_memory_pressure"
                                event("memory-pressure-stop", level=pressure)
                                for running, _ in services:
                                    if running.pid == roles.get("browser-driver"):
                                        finish(running)
                        for name, url in [
                            ("sfu", f"http://127.0.0.1:{metricsport}/metrics")
                        ]:
                            try:
                                filename = f"{name}-metrics-{tick:05d}.prom"
                                (output / filename).write_bytes(fetch(url))
                                with (output / "metrics-index.jsonl").open(
                                    "a"
                                ) as index:
                                    index.write(
                                        json.dumps(
                                            {
                                                "utc": utc(),
                                                "monotonic": time.monotonic(),
                                                "phase": phase,
                                                "file": filename,
                                            }
                                        )
                                        + "\n"
                                    )
                            except OSError:
                                pass
                    tick += 1
                except (OSError, ValueError, subprocess.SubprocessError) as error:
                    event("sampling-error", error=str(error))
                # Processing and metrics scraping consume part of the interval;
                # sleeping a full second afterwards causes cumulative drift.
                stop_sampling.wait(max(0.0, 1.0 - (time.monotonic() - sample_started)))

    def test(name, pattern, timeout, extra=None):
        nonlocal phase
        phase = name
        event(name, status="started")
        proc = start(
            [
                scratch / "httpserver.test",
                "-test.run",
                pattern,
                "-test.v",
                "-test.timeout",
                timeout,
            ],
            name,
            ROOT / "server/internal/httpserver",
            extra,
        )
        code = proc.wait()
        results.append({"case": name, "exit_code": code, "log": f"{name}.log"})
        event(name, status="passed" if code == 0 else "failed", exit_code=code)
        return code

    manifest = {
        "schema_version": 1,
        "run_id": run_id,
        "started_at": utc(),
        "git_sha": subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=ROOT, text=True
        ).strip(),
        "platform": platform.platform(),
        "cpu_count": os.cpu_count(),
        "scope": "local P0; SFU, DB and synthetic clients share one host; no production capacity claim",
        "sfu_version": "1.13.11",
        "soak_seconds": args.soak_seconds,
        "binary_sha256": hashlib.sha256(args.livekit.read_bytes()).hexdigest(),
        "ports": {"postgres": pgport, "sfu": sfuport, "metrics": metricsport},
        "limitations": [
            "synthetic soak video is 160x120 VP8 at 10 fps",
            "soak audio uses synthetic Opus payloads",
            "business and generator share one test process",
            "browser calibration is headless with fake capture",
            "TURN and distributed generators not configured",
        ],
    }
    (output / "manifest.json").write_text(json.dumps(manifest, indent=2))
    manifest["browser_members"] = args.browser_members
    manifest["host"] = {
        "cpu": subprocess.check_output(
            ["sysctl", "-n", "machdep.cpu.brand_string"], text=True
        ).strip(),
        "memory_bytes": int(
            subprocess.check_output(["sysctl", "-n", "hw.memsize"], text=True)
        ),
        "go": subprocess.check_output(["go", "version"], text=True).strip(),
        "ffmpeg": subprocess.check_output(
            ["ffmpeg", "-version"], text=True
        ).splitlines()[0],
        "postgres": subprocess.check_output(
            [str(args.postgres_bin / "postgres"), "--version"], text=True
        ).strip(),
        "clock_scope": "single-host; monotonic differences within each process; UTC alignment across processes",
        "topology": "loopback; PostgreSQL, SFU, business service, generator and DUT share host",
        "turn": False,
    }
    manifest.update(
        hybrid=args.hybrid,
        quality=args.quality if args.hybrid else None,
        steady_seconds=args.steady_seconds if args.hybrid else None,
        warmup_seconds=args.warmup_seconds if args.hybrid else None,
    )
    if args.hybrid:
        manifest["scope"] = (
            "local hybrid fixed single-layer H264 media robots plus production browser DUT; shared host; not a full adaptive product baseline"
        )
        manifest["limitations"] = [
            "robot media is pre-encoded single-layer H264 at 30fps with ring K=4; product DUT uses its real layout",
            "robots receive RTP without decoding",
            "audio robots use a synthetic Opus tone with approximately 25% active senders",
            "business service and robot generator share one test process",
            "DUT is headless Chromium with synthetic capture",
            "TURN and distributed generators not configured",
        ]
    manifest["source_sha256"] = {
        str(path.relative_to(ROOT)): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in [
            Path(__file__),
            ROOT / "server/internal/httpserver/rtc_livekit_test.go",
            ROOT / "server/internal/httpserver/rtc_soak_test.go",
            ROOT / "server/internal/httpserver/rtc_browser_fixture_test.go",
            ROOT / "server/internal/httpserver/rtc_bot_fixture_test.go",
            ROOT / "client/web/tests/browser/rtc-calibration.mjs",
            ROOT / "client/web/tests/browser/rtc-hybrid-load.mjs",
            ROOT / "client/web/tests/browser/rtc-presentation-observer.mjs",
            ROOT / "client/web/tests/browser/rtc-media-observer.ts",
            ROOT / "client/shared/rtc-browser-media.ts",
            ROOT / "client/shared/rtc-subscriptions.ts",
            ROOT / "client/web/src/features/rtc/rtc-provider.tsx",
            ROOT / "client/desktop/src/renderer/features/rtc/rtc-provider.tsx",
        ]
    }
    (output / "manifest.json").write_text(json.dumps(manifest, indent=2))
    print(f"ARTIFACTS={output}", flush=True)
    try:
        with (output / "postgres-init.log").open("w") as log:
            run(
                [
                    args.postgres_bin / "initdb",
                    "-D",
                    pgdata,
                    "-U",
                    "rtc_load_test",
                    "--auth=trust",
                    "--no-locale",
                    "--encoding=UTF8",
                ],
                stdout=log,
                stderr=subprocess.STDOUT,
            )
            run(
                [
                    args.postgres_bin / "pg_ctl",
                    "-D",
                    pgdata,
                    "-l",
                    output / "postgres.log",
                    "-o",
                    f"-h 127.0.0.1 -p {pgport} -k {scratch}",
                    "-w",
                    "start",
                ],
                stdout=log,
                stderr=subprocess.STDOUT,
            )
        pg_started = True
        roles["postgres"] = int((pgdata / "postmaster.pid").read_text().splitlines()[0])
        run(
            [
                args.postgres_bin / "createdb",
                "-h",
                "127.0.0.1",
                "-p",
                pgport,
                "-U",
                "rtc_load_test",
                "rtc_load_test",
            ]
        )
        config = scratch / "livekit.yaml"
        config.write_text(
            f'port: {sfuport}\nbind_addresses: ["127.0.0.1"]\nprometheus:\n  port: {metricsport}\nrtc:\n  tcp_port: {tcpport}\n  udp_port: {udpport}\n  use_external_ip: false\n  node_ip: 127.0.0.1\n  advertise_internal_ip: true\nroom:\n  auto_create: false\n  empty_timeout: 360\n  departure_timeout: 360\nkeys:\n  devkey: secretsecretsecretsecretsecretsecret\nlogging:\n  level: warn\n'
        )
        config.chmod(0o600)
        if args.sfu_ice_profile == "loopback":
            config.write_text(
                config.read_text().replace(
                    "rtc:\n",
                    'rtc:\n  enable_loopback_candidate: true\n  ips:\n    includes: ["127.0.0.1/32"]\n',
                    1,
                )
            )
        manifest["sfu_ice_profile"] = args.sfu_ice_profile
        if args.sfu_udp_mode == "per-connection":
            udp_start, udp_end = udpport.split("-")
            config.write_text(
                config.read_text().replace(
                    f"  udp_port: {udpport}\n",
                    f"  port_range_start: {udp_start}\n  port_range_end: {udp_end}\n",
                )
            )
        manifest["sfu_udp_mode"] = args.sfu_udp_mode
        manifest["sfu_port_range_size"] = (
            args.sfu_port_range_size if args.sfu_udp_mode == "per-connection" else None
        )
        if args.sfu_send_side_bwe:
            config.write_text(
                config.read_text().replace(
                    "rtc:\n",
                    "rtc:\n  congestion_control:\n    use_send_side_bwe: true\n    send_side_bwe_pacer: no-queue\n",
                    1,
                )
            )
        manifest["sfu_send_side_bwe"] = args.sfu_send_side_bwe
        manifest["robot_audio_profile"] = args.robot_audio_profile
        manifest["robot_pacing"] = args.robot_pacing
        manifest["sfu_udp_ports"] = args.sfu_udp_ports
        manifest["ports"]["sfu_udp"] = udpport
        (output / "manifest.json").write_text(json.dumps(manifest, indent=2))
        if args.profile_sfu:
            debugport = port()
            config.write_text(
                config.read_text() + f"debug_handler:\n  port: {debugport}\n"
            )
            manifest["ports"]["sfu_debug"] = debugport
            (output / "manifest.json").write_text(json.dumps(manifest, indent=2))
        sfu = start([args.livekit, "--config", config], "sfu")
        wait_ready(lambda: fetch(upstream) is not None, sfu)
        samples_thread = threading.Thread(target=sample, daemon=True)
        samples_thread.start()
        event("build-test-binary")
        with (output / "build.log").open("w") as log:
            run(
                [
                    "go",
                    "test",
                    "-c",
                    "-o",
                    scratch / "httpserver.test",
                    "./internal/httpserver",
                ],
                cwd=ROOT / "server",
                stdout=log,
                stderr=subprocess.STDOUT,
            )
        manifest["test_binary_sha256"] = hashlib.sha256(
            (scratch / "httpserver.test").read_bytes()
        ).hexdigest()
        if not args.skip_preflight:
            test(
                "two-end-media",
                "^TestRTCLiveKit(Media|Call|VideoSources|SignalRecovery)Integration$",
                "3m",
            )
        if not args.skip_soak:
            for mode in ["audio", "video"]:
                test(
                    f"100p-{mode}",
                    f"^TestRTCLiveKitParticipantSoak$/{mode}$",
                    f"{args.soak_seconds + 420}s",
                    {
                        "LIVEKIT_TEST_SOAK": "true",
                        "LIVEKIT_TEST_SOAK_DURATION": f"{args.soak_seconds}s",
                    },
                )
        if not args.skip_browser:
            nonlocal_ready = scratch / "browser-ready.json"
            phase = "hybrid-load" if args.hybrid else "browser-calibration"
            event(phase, status="started")
            media_dir = scratch / "media"
            if args.hybrid:
                media_dir.mkdir()
                with (output / "robot-media-build.log").open("w") as log:
                    for quality, width, height, bitrate in [
                        ("360p", 640, 360, 800000),
                        ("720p", 1280, 720, 2000000),
                        ("1080p", 1920, 1080, 4000000),
                    ]:
                        run(
                            [
                                "ffmpeg",
                                "-f",
                                "lavfi",
                                "-i",
                                f"testsrc2=size={width}x{height}:rate=30",
                                "-t",
                                "2",
                                "-c:v",
                                "libx264",
                                "-threads",
                                "2",
                                "-preset",
                                "veryfast",
                                "-tune",
                                "zerolatency",
                                "-profile:v",
                                "baseline",
                                "-level:v",
                                "4.0",
                                "-pix_fmt",
                                "yuv420p",
                                "-b:v",
                                bitrate,
                                "-maxrate",
                                bitrate,
                                "-bufsize",
                                bitrate * 2,
                                "-g",
                                "30",
                                "-bf",
                                "0",
                                "-x264-params",
                                "aud=1:repeat-headers=1:scenecut=0:slices=1",
                                "-f",
                                "h264",
                                media_dir / f"{quality}.h264",
                            ],
                            stdout=log,
                            stderr=subprocess.STDOUT,
                        )
                    run(
                        [
                            "ffmpeg",
                            "-f",
                            "lavfi",
                            "-i",
                            "sine=frequency=440:sample_rate=48000",
                            "-t",
                            "2",
                            "-c:a",
                            "libopus",
                            "-ac",
                            "1",
                            "-b:a",
                            "24k",
                            "-vbr",
                            "off",
                            "-frame_duration",
                            "20",
                            "-application",
                            "voip",
                            media_dir / "audio.ogg",
                        ],
                        stdout=log,
                        stderr=subprocess.STDOUT,
                    )
                manifest["robot_media_sha256"] = {
                    p.name: hashlib.sha256(p.read_bytes()).hexdigest()
                    for p in media_dir.iterdir()
                }
            fixture_env = {
                "LIVEKIT_BROWSER_FIXTURE_PATH": str(nonlocal_ready),
                "LIVEKIT_BROWSER_MEMBERS": str(args.browser_members),
            }
            if args.hybrid:
                fixture_env["LIVEKIT_BROWSER_BOT_MEDIA_DIR"] = str(media_dir)
                fixture_env["LIVEKIT_BROWSER_BOT_AUDIO_PROFILE"] = (
                    args.robot_audio_profile
                )
                fixture_env["LIVEKIT_BROWSER_BOT_PACING"] = args.robot_pacing
            fixture = start(
                [
                    scratch / "httpserver.test",
                    "-test.run",
                    "^TestRTCBrowserFixture$",
                    "-test.v",
                    "-test.timeout",
                    f"{args.steady_seconds + args.warmup_seconds + 900}s",
                ],
                "browser-fixture",
                ROOT / "server/internal/httpserver",
                fixture_env,
            )
            wait_ready(nonlocal_ready.exists, fixture, 90)
            vite = start(
                [
                    "pnpm",
                    "exec",
                    "vite",
                    "--config",
                    "tests/browser/vite.config.ts",
                    "--port",
                    "17470",
                    "--strictPort",
                ],
                "vite",
                ROOT / "client/web",
                {"RTC_TEST_TARGET": "http://127.0.0.1:17490", "RTC_LOAD_STATIC": "1"},
            )
            wait_ready(
                lambda: (
                    fetch("http://127.0.0.1:17470/tests/browser/rtc.html") is not None
                ),
                vite,
            )
            video = scratch / "dynamic-1080p.y4m"
            with (output / "ffmpeg.log").open("w") as log:
                run(
                    [
                        "ffmpeg",
                        "-f",
                        "lavfi",
                        "-i",
                        "testsrc2=size=1920x1080:rate=30",
                        "-t",
                        "2",
                        "-pix_fmt",
                        "yuv420p",
                        "-f",
                        "yuv4mpegpipe",
                        video,
                    ],
                    stdout=log,
                    stderr=subprocess.STDOUT,
                )
            with video.open("rb") as source:
                manifest["calibration_media"] = {
                    "generator": "ffmpeg testsrc2",
                    "width": 1920,
                    "height": 1080,
                    "fps": 30,
                    "duration_seconds": 2,
                    "bytes": video.stat().st_size,
                    "sha256": hashlib.file_digest(source, "sha256").hexdigest(),
                }
            driver_env = {
                "RTC_CALIBRATION_OUTPUT": str(output / "browser"),
                "RTC_CALIBRATION_VIDEO": str(video),
                "RTC_CALIBRATION_MEMBERS": str(args.browser_members),
            }
            if args.hybrid:
                driver_env.update(
                    RTC_LOAD_OUTPUT=str(output / "browser"),
                    RTC_LOAD_MEMBERS=str(args.browser_members),
                    RTC_LOAD_QUALITY=args.quality,
                    RTC_LOAD_SECONDS=str(args.steady_seconds),
                    RTC_LOAD_WARMUP=str(args.warmup_seconds),
                )
            browser = start(
                [
                    "node",
                    "tests/browser/rtc-hybrid-load.mjs"
                    if args.hybrid
                    else "tests/browser/rtc-calibration.mjs",
                ],
                "browser-driver",
                ROOT / "client/web",
                driver_env,
            )
            code = browser.wait()
            results.append(
                {
                    "case": phase,
                    "exit_code": code,
                    "log": "browser-driver.log",
                    "invalid_reason": resource_stop["reason"],
                }
            )
            event(phase, status="passed" if code == 0 else "failed", exit_code=code)
            urllib.request.urlopen(
                urllib.request.Request(
                    "http://127.0.0.1:17490/__rtc-test/stop", method="POST"
                ),
                timeout=5,
            ).close()
            fixture.wait(timeout=30)
        phase = "cleanup"
        completed = True
    finally:
        stop_sampling.set()
        if samples_thread:
            samples_thread.join(timeout=10)
        for proc, log in reversed(services):
            finish(proc)
            log.close()
        if pg_started:
            run(
                [
                    args.postgres_bin / "pg_ctl",
                    "-D",
                    pgdata,
                    "-m",
                    "fast",
                    "-w",
                    "stop",
                ],
                stdout=subprocess.DEVNULL,
            )
        manifest.update(finished_at=utc(), results=results, completed=completed)
        changed = [
            name
            for name, expected in manifest["source_sha256"].items()
            if hashlib.sha256((ROOT / name).read_bytes()).hexdigest() != expected
        ]
        if changed:
            manifest["source_changed_during_run"] = changed
            for result in results:
                result["invalid_reason"] = "test_source_changed_during_run"
                result["exit_code"] = result["exit_code"] or 1
        (output / "manifest.json").write_text(json.dumps(manifest, indent=2))
        event("finished", results=results)
    return int(any(item["exit_code"] for item in results))


if __name__ == "__main__":
    raise SystemExit(main())
