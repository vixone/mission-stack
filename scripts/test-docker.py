"""Run with python3 scripts/test-docker.py IMAGE [--models /absolute/cache]."""

import argparse
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
from contextlib import ExitStack, closing
from uuid import uuid4

ALPINE = "alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf"


def docker(*args):
    return subprocess.check_output(["docker", *args], encoding="utf-8").strip()


def volume(stack):
    name = docker("volume", "create", "mx-test-" + uuid4().hex)
    stack.callback(docker, "volume", "rm", name)
    return name


def test(image, models):
    with ExitStack() as stack:
        source, restored = volume(stack), volume(stack)
        mount = f"{source}:/data"
        flags = ["--rm", "--network=none", "--read-only", "--tmpfs", "/tmp"]
        model_args = []
        if models:
            model_args = ["-v", f"{models}:/models:ro",
                          "-e", "MEMORY_MODEL_DIR=/models"]

        def mx(*args, store=source):
            return docker("run", *flags, "-v", f"{store}:/data", *model_args, image, *args)

        # Each call uses a new container. Create the first daily snapshot at v2.
        user = docker("image", "inspect", image, "--format", "{{.Config.User}}")
        assert user == "65532:65532", user
        init = json.loads(mx("knowledge", "init", "--json"))
        assert init["schema_version"] == 2 and init["backup"]
        title = "Orchid release 東京"
        epic = mx("create", title, "--type", "epic", "--silent")
        assert json.loads(mx("show", epic, "--json"))[0]["title"] == title
        mx("knowledge", "associate", "--project", "demo", "--mission", epic)
        lesson = "Review the orchid release checklist."
        mx("remember", lesson, "--key", "orchid")
        report = json.loads(mx("memory", "reconcile", "--json"))
        assert report["status"]["verified"], report
        private = docker("run", *flags, "--user", user, "-v", mount + ":ro", ALPINE,
                         "stat", "-c", "%u:%a", "/data/.missions",
                         "/data/.missions/mx.db.memory-rust-v1",
                         "/data/.missions/mx.db.memory-rust-v1/index.db")
        assert private.splitlines() == ["65532:700", "65532:700", "65532:600"], private
        assert json.loads(mx("memory", "status", "--verify", "--json"))["status"]["verified"]
        result = json.loads(mx("memory", "lookup", "--mode", "archive", "--query", "release",
                               "--project", "demo", "--no-model", "--json"))
        assert result["outcome"] == "ok" and result["hits"][0]["id"] == epic, result
        if models:
            assert report["status"]["lesson_vectors"]["state"] == "ready", report
            check = json.loads(mx("memory", "check-duplicate", "--text", "orchid: " + lesson, "--json"))
            assert check["duplicate"]["verdict"] == "merge", check

        # Copy only completed snapshots out, not the live DB or the index.
        out = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        container = docker("create", "-v", mount, image, "version")
        try:
            docker("cp", container + ":/data/.missions/backup/.", str(out))
        finally:
            docker("rm", container)
        assert (out / Path(init["backup"]).name).is_file()
        snapshot = sorted(out.glob("mx-????????.db"))[-1]
        with closing(sqlite3.connect(snapshot.as_uri() + "?mode=ro", uri=True)) as db:
            assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]

        # Seed permissions in a fresh volume, then restore without overwriting.
        mx("version", store=restored)
        if sys.platform != "win32":
            snapshot.chmod(0o600)
        docker("run", *flags, "-v", f"{restored}:/data", "-v", f"{snapshot}:/snapshot:ro",
               ALPINE, "sh", "-ec", "test ! -e /data/.missions/mx.db; "
               "install -o 65532 -g 65532 -m 600 /snapshot /data/.missions/mx.db")
        assert json.loads(mx("show", epic, "--json", store=restored))[0]["title"] == title
        assert json.loads(mx("memory", "rebuild", "--json", store=restored))["status"]["verified"]
        print("PASS:", docker("image", "inspect", image, "--format",
                               "{{.Os}}/{{.Architecture}} {{.Size}} bytes {{.Config.User}}"))


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Run without -O so validation is enabled")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("image")
    parser.add_argument("--models", type=Path)
    args = parser.parse_args()
    test(args.image, args.models.resolve(strict=True) if args.models else None)
