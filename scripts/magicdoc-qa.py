#!/usr/bin/env python3
"""Run and cold-backup the fixed, loopback-only MagicDoc acceptance stack."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess
import tarfile
import time
import urllib.request
import io
import zipfile
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
STATE = ROOT / "tmp/magicdoc-qa"
EDITOR = "magicdoc-qa-editor"
POSTGRES = "magicdoc-qa-postgres"
VOLUMES = {name: f"{EDITOR}-{name}" for name in ("postgresql", "rabbitmq", "redis")}
DSN = "postgres://postgres:magicdoc-qa@127.0.0.1:25432/magicdoc-qa?sslmode=disable"
BRIDGE = "magicdoc-integration-test-bridge-1234567890"
JWT = "magicdoc-integration-test-jwt-123456789012345"


def run(args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def docker(*args, **kwargs):
    return run(["docker", *args], **kwargs)


def env(**values):
    return {**os.environ, **values}


def request(path, method="GET"):
    with urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:28080" + path, method=method), timeout=5) as response:
        return response.read()


def wait_http(url, expected=None):
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=2) as response:
                if expected is None or response.read() == expected:
                    return
        except (OSError, ValueError):
            pass
        time.sleep(1)
    raise RuntimeError(f"service did not become ready: {url}; inspect {STATE}/*.log")


def process_stamp(pid):
    return subprocess.run(["ps", "-p", str(pid), "-o", "lstart="], capture_output=True, text=True).stdout.strip()


def processes():
    path = STATE / "processes.json"
    return json.loads(path.read_text()) if path.exists() else {}


def start(name, command, cwd=ROOT, environment=None):
    recorded = processes()
    old = recorded.get(name)
    if old and old["started"] and process_stamp(old["pid"]) == old["started"]:
        return
    with (STATE / f"{name}.log").open("ab") as log:
        child = subprocess.Popen(command, cwd=cwd, env=environment, stdout=log, stderr=log, start_new_session=True)
    recorded[name] = {"pid": child.pid, "started": process_stamp(child.pid)}
    (STATE / "processes.json").write_text(json.dumps(recorded))


def stop_process(name):
    recorded = processes()
    old = recorded.pop(name, None)
    if old and old["started"] and process_stamp(old["pid"]) == old["started"]:
        os.killpg(old["pid"], signal.SIGTERM)
        deadline = time.monotonic() + 40
        while process_stamp(old["pid"]) == old["started"]:
            if time.monotonic() > deadline:
                raise RuntimeError(f"{name} did not stop; preserve its state and inspect its log")
            time.sleep(0.2)
    (STATE / "processes.json").write_text(json.dumps(recorded))


def container_exists(name):
    return subprocess.run(["docker", "inspect", name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0


def start_editor():
    if container_exists(EDITOR):
        docker("start", EDITOR, stdout=subprocess.DEVNULL)
        return
    args = ["run", "-d", "--name", EDITOR, "--hostname", EDITOR, "-p", "127.0.0.1:28084:80"]
    for key, value in {"EXAMPLE_ENABLED": "false", "JWT_ENABLED": "true", "JWT_SECRET": JWT, "MAGICCHAT_HOST_URL": "http://host.docker.internal:28080", "MAGICCHAT_BRIDGE_SECRET": BRIDGE, "ALLOW_PRIVATE_IP_ADDRESS": "true"}.items():
        args += ["-e", f"{key}={value}"]
    for name in ("data", "state"):
        target = "/var/www/euro-office/Data" if name == "data" else "/var/lib/euro-office/documentserver"
        args += ["-v", f"{STATE / 'editor' / name}:{target}"]
    for name, volume in VOLUMES.items():
        args += ["-v", f"{volume}:/var/lib/{name}"]
    pinned = STATE / "restored-image.txt"
    docker(*args, pinned.read_text().strip() if pinned.exists() else "magicdoc/editor:local", stdout=subprocess.DEVNULL)


def up():
    STATE.mkdir(parents=True, exist_ok=True)
    binary = STATE / "bin/minio"
    if not binary.exists():
        raise RuntimeError("build the pinned MinIO binary first; see docs/magicdoc.md")
    if container_exists(POSTGRES):
        docker("start", POSTGRES, stdout=subprocess.DEVNULL)
    else:
        docker("run", "-d", "--name", POSTGRES, "-p", "127.0.0.1:25432:5432", "-e", "POSTGRES_PASSWORD=magicdoc-qa", "-e", "POSTGRES_DB=magicdoc-qa", "postgres:16-alpine", "-c", "max_locks_per_transaction=1024", stdout=subprocess.DEVNULL)
    start("minio", [str(binary), "server", "--address", "127.0.0.1:28090", "--console-address", "127.0.0.1:28091", str(STATE / "objects")], environment=env(MINIO_ROOT_USER="magicdoc-qa", MINIO_ROOT_PASSWORD="magicdoc-qa-storage-secret"))
    start_editor()
    wait_http("http://127.0.0.1:28090/minio/health/live")
    wait_http("http://127.0.0.1:28084/healthcheck", b"true")
    start("host", ["go", "test", "./internal/httpserver", "-run", "^TestMagicDocDurableFixture$", "-count=1", "-timeout", "50m"], ROOT / "server", env(MAGICDOC_QA_READY_PATH=str(STATE / "ready.json"), MAGICDOC_QA_DSN=DSN, MAGICDOC_QA_S3_URL="http://127.0.0.1:28090"))
    wait_http("http://127.0.0.1:28080/api/client/__magicdoc-test/bootstrap")
    start("collaboration", ["node", "dist/index.js"], ROOT / "document-server", env(DATABASE_URL=DSN + "&options=-c%20search_path%3Dmagicdoc_qa", DOCUMENT_SERVER_HOST="127.0.0.1", DOCUMENT_SERVER_PORT="28100", DOCUMENT_INTERNAL_SECRET=BRIDGE))
    wait_http("http://127.0.0.1:28100/healthz")
    start("web", ["pnpm", "exec", "vite", "--host", "127.0.0.1", "--port", "28070", "--strictPort"], ROOT / "client/web", env(TARGET="http://127.0.0.1:28080", DOCUMENT_SERVER_TARGET="http://127.0.0.1:28100"))
    wait_http("http://127.0.0.1:28070")
    print((STATE / "ready.json").read_text())


def stop():
    # Keep Go and S3 alive until the editor has stopped and sent final callbacks.
    stop_process("web")
    stop_process("collaboration")
    if container_exists(EDITOR):
        docker("stop", "-t", "60", EDITOR, stdout=subprocess.DEVNULL)
    if "host" in processes():
        try:
            request("/api/client/__magicdoc-test/stop", "POST")
        except OSError:
            pass
        stop_process("host")
    stop_process("minio")


def digest(path):
    value = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            value.update(chunk)
    return value.hexdigest()


def backup(destination):
    if destination.exists():
        raise RuntimeError("backup destination already exists")
    stop()
    destination.mkdir(parents=True)
    with (destination / "business.dump").open("wb") as output:
        docker("exec", POSTGRES, "pg_dump", "-U", "postgres", "-d", "magicdoc-qa", "-n", "magicdoc_qa", "-Fc", stdout=output)
    with tarfile.open(destination / "files.tar", "w") as archive:
        for name in ("objects", "editor/data", "editor/state", "ready.json.seed.json", "references.json"):
            archive.add(STATE / name, arcname=name)
    image = subprocess.check_output(["docker", "inspect", "--format", "{{.Image}}", EDITOR], text=True).strip()
    for name, volume in VOLUMES.items():
        with (destination / f"{name}.tar").open("wb") as output:
            docker("run", "--rm", "--entrypoint", "tar", "-v", f"{volume}:/source:ro", image, "-c", "-C", "/source", ".", stdout=output)
    manifest = {"version": 1, "image": image, "files": {path.name: digest(path) for path in destination.iterdir()}}
    (destination / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"Cold backup complete: {destination}")


def restore(source):
    manifest = json.loads((source / "manifest.json").read_text())
    expected = {"business.dump", "files.tar", "postgresql.tar", "rabbitmq.tar", "redis.tar"}
    if manifest["version"] != 1 or set(manifest["files"]) != expected:
        raise RuntimeError("unexpected acceptance backup manifest")
    for name, checksum in manifest["files"].items():
        if digest(source / name) != checksum:
            raise RuntimeError(f"backup checksum mismatch: {name}")
    stop()
    # Every destructive target below is a fixed acceptance resource.
    if container_exists(EDITOR):
        docker("rm", EDITOR, stdout=subprocess.DEVNULL)
    for name, volume in VOLUMES.items():
        exists = subprocess.run(["docker", "volume", "inspect", volume], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0
        if exists:
            docker("volume", "rm", volume, stdout=subprocess.DEVNULL)
        docker("volume", "create", volume, stdout=subprocess.DEVNULL)
        with (source / f"{name}.tar").open("rb") as archive:
            docker("run", "--rm", "-i", "--entrypoint", "tar", "-v", f"{volume}:/target", manifest["image"], "-x", "-p", "-C", "/target", stdin=archive)
    import shutil
    for name in ("objects", "editor/data", "editor/state"):
        shutil.rmtree(STATE / name, ignore_errors=True)
    with tarfile.open(source / "files.tar") as archive:
        archive.extractall(STATE, filter="data")
    # Drop this fixed isolated schema as a unit: pg_restore --clean cannot
    # individually drop inherited primary keys on the message partitions.
    docker("exec", POSTGRES, "psql", "-U", "postgres", "-d", "magicdoc-qa", "-v", "ON_ERROR_STOP=1", "-q", "-c", "SET client_min_messages=warning; DROP SCHEMA IF EXISTS magicdoc_qa CASCADE")
    with (source / "business.dump").open("rb") as dump:
        docker("exec", "-i", POSTGRES, "pg_restore", "-U", "postgres", "-d", "magicdoc-qa", "--exit-on-error", "--no-owner", stdin=dump)
    (STATE / "restored-image.txt").write_text(manifest["image"] + "\n")
    print("Acceptance data restored; run up and verify the saved revision and content")


def migrate(document_id, apply):
    values = dict(POSTGRES_HOST="127.0.0.1", POSTGRES_PORT="25432", POSTGRES_DB="magicdoc-qa", POSTGRES_USER="postgres", POSTGRES_PASSWORD="magicdoc-qa", PGOPTIONS="-c search_path=magicdoc_qa", ADMIN_PASSWORD="qa", AI_ASSISTANT_SECRET="qa", ASRMODEL_API_KEY="qa", PUBLIC_HOSTNAME="localhost", PUBLIC_ASSETS_HOSTNAME="localhost", PRIVATE_ASSETS_HOSTNAME="localhost", TEMPORARY_ASSETS_HOSTNAME="localhost", AWS_ENDPOINT_URL_S3="http://127.0.0.1:28090", AWS_REGION="us-east-1", AWS_ACCESS_KEY_ID="magicdoc-qa", AWS_SECRET_ACCESS_KEY="magicdoc-qa-storage-secret", S3_FORCE_PATH_STYLE="true", PUBLIC_ASSETS_BUCKET="magicdoc-qa-public", PRIVATE_ASSETS_BUCKET="magicdoc-qa-private", TEMPORARY_ASSETS_BUCKET="magicdoc-qa-temporary", MAGICDOC_ENABLED="true", MAGICDOC_PROJECT_IDS="*", MAGICDOC_EDITOR_URL="http://127.0.0.1:28084", MAGICDOC_INTERNAL_URL="http://127.0.0.1:28084", MAGICDOC_HOST_URL="http://host.docker.internal:28080", MAGICDOC_JWT_SECRET=JWT, MAGICDOC_BRIDGE_SECRET=BRIDGE)
    command = ["go", "run", "./cmd/migrate-documents", "--document-id", document_id, "--collaboration-url", "http://127.0.0.1:28100"]
    if apply:
        command.append("--apply")
    run(command, cwd=ROOT / "server", env=env(**values))


def document_request(document_id, suffix=""):
    value = urllib.request.Request(f"http://127.0.0.1:28080/api/client/documents/{document_id}{suffix}", headers={"Cookie": "user_session=magicdoc-browser-alice"})
    with urllib.request.urlopen(value, timeout=10) as response:
        return response.read()


def capture():
    seed = json.loads((STATE / "ready.json").read_text())
    result = []
    for document_id in (seed["document_id"], seed["legacy_id"]):
        metadata = json.loads(document_request(document_id))["data"]
        status = json.loads(document_request(document_id, "/editor-status"))["data"]
        revision = status["revision_id"]
        data = document_request(document_id, f"/download?format=docx&revision_id={revision}")
        text = "".join(ET.fromstring(zipfile.ZipFile(io.BytesIO(data)).read("word/document.xml")).itertext())
        result.append({"document_id": document_id, "revision_id": revision, "sha256": hashlib.sha256(data).hexdigest(), "text": text, "title": metadata["title"], "created_at": metadata["created_at"], "contributor_count": metadata["contributor_count"]})
    (STATE / "references.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(result, ensure_ascii=False, indent=2))


def verify():
    references = json.loads((STATE / "references.json").read_text())
    for reference in references:
        metadata = json.loads(document_request(reference["document_id"]))["data"]
        for field in ("title", "created_at", "contributor_count"):
            if metadata[field] != reference[field]:
                raise RuntimeError(f"restored document metadata differs: {field}")
        data = document_request(reference["document_id"], f"/download?format=docx&revision_id={reference['revision_id']}")
        if hashlib.sha256(data).hexdigest() != reference["sha256"]:
            raise RuntimeError("restored private revision differs from the original")
    print(f"Verified {len(references)} documents: identity, title, creation time, contributors and exact private revision bytes")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["up", "stop", "backup", "restore", "migrate", "capture", "verify"])
    parser.add_argument("target", nargs="?")
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    if args.action == "up": up()
    elif args.action == "stop": stop()
    elif args.action == "capture": capture()
    elif args.action == "verify": verify()
    elif args.action in ("backup", "restore"):
        if not args.target: parser.error("backup or restore requires a directory")
        (backup if args.action == "backup" else restore)(Path(args.target).resolve())
    else:
        if not args.target: parser.error("migrate requires a document UUID")
        migrate(args.target, args.apply)
