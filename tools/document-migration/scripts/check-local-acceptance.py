#!/usr/bin/env python3
"""Disposable PostgreSQL + real MagicDoc + simulated legacy-data acceptance.

Usage: python3 tools/document-migration/scripts/check-local-acceptance.py \
         --magicdoc-source /absolute/path/to/MagicDoc
Requires Docker, Go, Node and the installed migration tool dependencies.
No external deployment or existing database is used. MagicDoc source is read-only;
the additional authorization test is injected with go test -overlay.
"""
import argparse
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
import uuid

ROOT = Path(__file__).resolve().parents[3]
TOOLS = ROOT / "tools/document-migration"


def run(args, *, cwd=ROOT, env=None, data=None):
    result = subprocess.run([str(x) for x in args], cwd=cwd, env=env,
                            input=data, text=True, capture_output=True)
    if result.returncode:
        raise RuntimeError(f"Command failed: {args[0]}\n{result.stdout}\n{result.stderr}")
    return result.stdout


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--magicdoc-source", type=Path, required=True)
    options = parser.parse_args()
    target = (options.magicdoc_source / "studio/server").resolve()
    if not (target / "admin.go").is_file():
        raise RuntimeError("Not a MagicDoc source tree containing the admin server")
    revision = run(["git", "rev-parse", "HEAD"], cwd=target).strip()
    name = "magicchat-acceptance-" + uuid.uuid4().hex[:12]
    process = None
    summary = {"magicdoc_commit": revision, "checks": []}
    with tempfile.TemporaryDirectory(prefix="magicchat-acceptance-") as temporary:
        work = Path(temporary)
        try:
            run(["docker", "run", "--detach", "--rm", "--name", name,
                 "-e", "POSTGRES_PASSWORD=migration-test-only", "-e", "POSTGRES_DB=migration_validation",
                 "-p", "127.0.0.1::5432", "postgres:16-alpine"])
            port = run(["docker", "port", name, "5432/tcp"]).strip().rsplit(":", 1)[1]
            for _ in range(60):
                ready = subprocess.run(["docker", "exec", name, "pg_isready", "-U", "postgres"], capture_output=True)
                if ready.returncode == 0:
                    break
                time.sleep(0.25)
            else:
                raise RuntimeError("Disposable PostgreSQL did not become ready")
            env = os.environ.copy()
            env.update(DB_HOST="127.0.0.1", DB_PORT=port, DB_NAME="migration_validation",
                       DB_USER="postgres", DB_PWD="migration-test-only", STUDIO_TEST_DATABASE="migration_validation")
            env["DOCUMENT_MIGRATION_TEST_DSN"] = f"host=127.0.0.1 port={port} user=postgres password=migration-test-only dbname=migration_validation sslmode=disable"
            for command in ["typecheck", "test", "build"]:
                output = run(["pnpm", command], cwd=TOOLS)
                if command == "test":
                    (work / "node-tests.log").write_text(output)
                summary["checks"].append("node_" + command)
            output = run(["go", "test", "-count=1", "./internal/documentmigration", "./internal/config", "./cmd/document-migrate"], cwd=ROOT / "server", env=env)
            summary["checks"].append("source_snapshot_images_and_persistent_postgres_fences")
            binary = work / "document-migrate"
            run(["go", "build", "-o", binary, "./cmd/document-migrate"], cwd=ROOT / "server")
            admin_binary = work / "magicdoc-admin"
            run(["go", "build", "-o", admin_binary, "."], cwd=target)
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                admin_port = sock.getsockname()[1]
            admin = f"http://127.0.0.1:{admin_port}"
            env.update(MAGICDOC_OIDC_ISSUER="https://issuer.invalid", MAGICDOC_OIDC_ORIGIN="https://docs.invalid",
                       MAGICDOC_ADMIN_LISTEN=f"127.0.0.1:{admin_port}", MAGICDOC_ADMIN_ALLOWLIST="127.0.0.1")
            with (work / "admin.log").open("w") as log:
                process = subprocess.Popen([str(admin_binary), "admin"], cwd=target, env=env, stdout=log, stderr=log)
                probe = admin + "/admin/v1/folders/default?owner_sub=10000000-0000-4000-8000-000000000001"
                for _ in range(120):
                    if process.poll() is not None:
                        raise RuntimeError("Disposable admin failed: " + (work / "admin.log").read_text())
                    try:
                        with urllib.request.urlopen(probe, timeout=1) as response:
                            if response.status == 200:
                                break
                    except (OSError, urllib.error.URLError):
                        pass
                    time.sleep(0.1)
                else:
                    raise RuntimeError("Disposable admin did not become ready")
                receipt = work / "receipt.json"
                env.update(MAGICDOC_MIGRATION_ISOLATED_ADMIN_URL=admin, MIGRATION_ACCEPTANCE_RECEIPT=str(receipt))
                run(["node", TOOLS / "scripts/check-admin-integration.mjs"], env=env)
                summary["checks"].append("real_admin_rich_image_table_same_title_cycle_groups_nested_empty_multi_owner_and_idempotency")
                summary["checks"].append("real_admin_create_content_permission_commits_with_lost_responses_recover")
                overlay = work / "overlay.json"
                overlay.write_text(json.dumps({"Replace": {
                    str((target / "markdown_images_test.go").resolve()):
                    str((TOOLS / "acceptance/permissions_test.go.txt").resolve())
                }}))
                output = run(["go", "test", "-overlay=" + str(overlay), "-count=1", "-run", "^TestMigratedResourceAcceptance$", "-v", "./..."], cwd=target, env=env)
                if "--- PASS: TestMigratedResourceAcceptance" not in output:
                    raise RuntimeError("Authorization acceptance did not execute: " + output)
                summary["checks"].append("migrated_resources_owner_member_manage_trash_restore_outsider_personal_isolation_leave_and_disabled")
                output = run(["go", "test", "-count=1", "-run", "^Test(Sharing|GroupsAndCards|MarkdownSameName)$", "-v", "./..."], cwd=target, env=env)
                for test in ["TestSharing", "TestGroupsAndCards", "TestMarkdownSameName"]:
                    if f"--- PASS: {test}" not in output:
                        raise RuntimeError(test + " did not execute")
                summary["checks"].append("magicdoc_sharing_group_revocation_and_duplicate_names")
                command_chain(name, binary, env, admin, work)
                summary["checks"].append("go_freeze_export_check_import_verify_finalize_repeat_and_late_save_rejection")
                print(json.dumps({"status": "passed", **summary}, ensure_ascii=False, indent=2))
        finally:
            if process and process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
            subprocess.run(["docker", "rm", "--force", name], capture_output=True)


def command_chain(container, binary, env, admin, work):
    def sql(statement):
        return run(["docker", "exec", "-i", container, "psql", "-U", "postgres", "-d", "migration_validation", "-v", "ON_ERROR_STOP=1", "-At"], data=statement)
    owner, project, document, group, instance = [str(uuid.uuid4()) for _ in range(5)]
    statements = [
        "CREATE TABLE users(id uuid,status text)",
        "CREATE TABLE projects(id uuid primary key,name text,owner_user_id uuid,is_personal bool,deleted_at timestamptz)",
        "CREATE TABLE conversations(id uuid,kind text,status text)",
        "CREATE TABLE project_groups(project_id uuid,conversation_id uuid)",
        "CREATE TABLE documents(id uuid primary key,project_id uuid,parent_id uuid,kind text,title text,created_by_user_id uuid,document_type text,content_engine text,initial_markdown text,deleted_at timestamptz)",
        "CREATE TABLE document_external_bindings(document_id uuid,service_url text,remote_key text)",
        "CREATE TABLE temporary_files(id uuid,object_key text,size_bytes bigint)",
        "CREATE TABLE document_collab_states(document_id uuid)",
        "CREATE TABLE document_office_contents(document_id uuid)",
        "CREATE TABLE document_office_revisions(document_id uuid)",
        "CREATE TABLE document_office_sessions(document_id uuid)",
        f"INSERT INTO users VALUES('{owner}','active')",
        f"INSERT INTO projects VALUES('{project}','命令项目-{project}','{owner}',false,NULL)",
        f"INSERT INTO conversations VALUES('{group}','group','active')",
        f"INSERT INTO project_groups VALUES('{project}','{group}')",
        f"INSERT INTO documents VALUES('{document}','{project}',NULL,'document','命令正文-{document}','{owner}','markdown',NULL,'# 保留正文',NULL)"
    ]
    sql(";\n".join(statements) + ";")
    script = (ROOT / "server/migrations/00082_document_migration_fence.sql").read_text().split("-- +goose Down")[0]
    sql(script)
    env = env.copy()
    env.update(POSTGRES_HOST="127.0.0.1", POSTGRES_PORT=env["DB_PORT"], POSTGRES_DB="migration_validation",
               POSTGRES_USER="postgres", POSTGRES_PASSWORD="migration-test-only", AWS_ENDPOINT_URL_S3="http://127.0.0.1:9000",
               AWS_REGION="test", AWS_ACCESS_KEY_ID="test", AWS_SECRET_ACCESS_KEY="test", PUBLIC_ASSETS_BUCKET="public",
               PRIVATE_ASSETS_BUCKET="private", TEMPORARY_ASSETS_BUCKET="temporary")
    args = ["--instance", instance, "--package", work / "package", "--converter", TOOLS / "dist/migrate-cli.js", "--maintenance-confirmed"]
    for command in ["freeze", "export", "check", "import", "verify", "finalize", "finalize"]:
        extra = []
        if command in ["import", "verify", "finalize"]:
            extra = ["--admin-url", admin, "--target-maintenance-confirmed"]
        if command == "finalize":
            # User permissions were tested separately against migrated resources;
            # here the flag exercises the command's acceptance gate only.
            extra += ["--permissions-confirmed"]
        run([binary, command, *args, *extra], env=env)
    assert sql("SELECT status FROM document_migration_projects;").strip() == "completed"
    try:
        sql("UPDATE documents SET initial_markdown='stale callback';")
    except RuntimeError as error:
        if "migration source is completed" not in str(error):
            raise
    else:
        raise RuntimeError("Completed source accepted a late save")


if __name__ == "__main__":
    main()
