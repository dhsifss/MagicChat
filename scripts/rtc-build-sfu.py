#!/usr/bin/env python3
"""Build the current SFU from the production Dockerfile and record its image ID."""

import argparse
import hashlib
import json
import subprocess
from datetime import UTC, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--image", default="magicchat/rtc-sfu:speaker-feedback-fix")
    parser.add_argument("--platform", choices=["linux/arm64", "linux/amd64"], default="linux/arm64")
    args = parser.parse_args()
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    dockerfile = ROOT / "deploy/livekit/Dockerfile"
    command = ["docker", "build", "--platform", args.platform, "-f", str(dockerfile), "-t", args.image, str(ROOT)]
    with (output / "build.log").open("w") as log:
        subprocess.run(command, cwd=ROOT, stdout=log, stderr=subprocess.STDOUT, check=True)
    version = subprocess.check_output(["docker", "run", "--rm", args.image, "--version"], text=True).strip()
    image = json.loads(subprocess.check_output(["docker", "image", "inspect", args.image], text=True))[0]
    receipt = {
        "created_utc": datetime.now(UTC).isoformat(),
        "image": args.image,
        "image_id": image["Id"],
        "platform": args.platform,
        "version": version,
        "command": command,
        "dockerfile_sha256": hashlib.sha256(dockerfile.read_bytes()).hexdigest(),
        "patch_sha256": {p.name: hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted((ROOT / "deploy/livekit/patches").glob("*.patch")) if p.name in dockerfile.read_text()},
        "labels": image.get("Config", {}).get("Labels", {}),
    }
    (output / "build.json").write_text(json.dumps(receipt, indent=2) + "\n")
    print(output / "build.json")


if __name__ == "__main__":
    main()
