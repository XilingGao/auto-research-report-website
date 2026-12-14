"""Offline publisher tests: real Git objects, publication journals and leased files."""

import contextlib
import errno
import gzip
import hashlib
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import threading
import time
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from test_static_cache_and_live_reports import (
    activate,
    feedback_data,
    json_bytes,
    snapshot_build,
    web_build,
)

from research_workbench.report_release import (
    REPORTS_V1,
    REPORTS_V2,
    LiveReportsManager,
)

SCRIPT = Path(__file__).resolve().parents[2] / "scripts/sync_live_reports.py"
spec = importlib.util.spec_from_file_location("workbench_sync_tested", SCRIPT)
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)


@contextlib.contextmanager
def health_endpoint(respond):
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            requests.append((self.path, dict(self.headers)))
            try:
                respond(self)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass  # Expected when a bounded client aborts a stream.

        def log_message(self, *_):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=lambda: server.serve_forever(poll_interval=0.01), daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/healthz", requests
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def health_response(handler, raw, *, status=200):
    handler.send_response(status)
    handler.send_header("Content-Length", str(len(raw)))
    if status in (301, 302):
        handler.send_header("Location", "/redirect-target")
    handler.end_headers()
    handler.wfile.write(raw)


def healthy_payload(commit, snapshot_id=None):
    return {
        "status": "ok",
        "service": "private-research-workbench",
        "webSourceCommit": commit,
        "backendSourceCommit": commit,
        "liveReports": {"activeSnapshotId": snapshot_id, "degraded": False},
    }


@contextlib.contextmanager
def health_server(commit, backend_commit=None):
    value = healthy_payload(commit)
    value["backendSourceCommit"] = backend_commit or commit
    with health_endpoint(lambda handler: health_response(handler, json_bytes(value))) as (url, _):
        yield url


@pytest.fixture
def curl_processes(monkeypatch):
    assert shutil.which("curl"), "Real curl is required for the offline transport regressions"
    start = subprocess.Popen
    processes = []

    def tracked(argv, *args, **kwargs):
        process = start(argv, *args, **kwargs)
        if Path(argv[0]).stem == "curl":
            processes.append((process, argv, kwargs))
        return process

    monkeypatch.setattr(sync.subprocess, "Popen", tracked)
    yield processes
    assert processes
    for process, argv, kwargs in processes:
        assert process.poll() is not None
        assert process.stdout.closed and process.stderr.closed
        assert Path(argv[0]).is_absolute() and Path(argv[0]).is_file()
        assert argv[1:7] == ["-q", "-sS", "--noproxy", "*", "--proto", "=http,https"]
        assert argv[-2] == "--" and kwargs["shell"] is False
        assert argv[argv.index("--max-redirs") + 1] == "0"
        assert argv[argv.index("--connect-timeout") + 1] == argv[argv.index("--max-time") + 1]
        assert not {"-L", "--location", "-k", "--insecure", "-b", "-c", "-u", "-H"} & set(argv)
        assert {key.upper() for key in kwargs["env"]} <= {
            "LANG",
            "LC_ALL",
            "SYSTEMROOT",
            "WINDIR",
            "SYSTEMDRIVE",
        }
    assert not any(thread.name.startswith("healthz-curl-") for thread in threading.enumerate())


class Repository:
    def __init__(self, root):
        self.root = root
        self.repo = root / "upstream"
        self.repo.mkdir()
        self.git("init", "-b", "main")
        self.git("config", "user.name", "Offline Fixture")
        self.git("config", "user.email", "fixture@example.invalid")
        self.git("config", "core.autocrlf", "false")
        _, seed = snapshot_build(root / "seed")
        shutil.copytree(seed / "word-reports", self.repo / "public/word-reports")
        self.feedback("initial")
        self.write("README.md", b"deployed app")
        self.first = self.commit()
        self.options = sync.parse_args(
            [
                "--once",
                "--reports-dir",
                str(root / "reports"),
                "--state-dir",
                str(root / "state"),
                "--repo-url",
                str(self.repo),
                "--allow-local-repo",
                "--no-privilege-drop",
                "--proxy",
                "",
                "--gc-keep-count",
                "3",
                "--gc-min-age-seconds",
                "0",
            ]
        )
        self.publisher = sync.Publisher(self.options)
        self.confirm(self.first)

    def git(self, *args):
        return (
            subprocess.check_output(
                ["git", "-C", str(self.repo), *args], stderr=subprocess.PIPE, timeout=30
            )
            .decode()
            .strip()
        )

    def write(self, name, raw):
        path = self.repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(raw)

    def feedback(self, text):
        for name, raw in feedback_data(text=text).items():
            self.write("public/" + name, raw)

    def commit(self):
        self.git("add", "--all")
        self.git("commit", "-qm", "offline fixture")
        return self.git("rev-parse", "HEAD")

    def confirm(self, commit, *, health_commit=None, backend_commit=None):
        web = self.root / ("deployed-" + commit)
        web_build(web)
        receipt = json.loads((web / "workbench-release.json").read_bytes())
        receipt["sourceCommit"] = commit
        (web / "workbench-release.json").write_bytes(json_bytes(receipt))
        self.options.deployed_web_dir = web
        with health_server(health_commit or commit, backend_commit) as url:
            self.options.healthz_url = url
            result = self.publisher.execute("confirm_app_baseline", commit)
        self.options.healthz_url = ""
        return result

    def once(self):
        result = self.publisher.execute("once")
        assert result["status"] != "error", result
        return result


@pytest.fixture
def repository(tmp_path):
    return Repository(tmp_path)


@pytest.mark.parametrize("kind", ["word", "feedback", "both"])
def test_one_commit_two_trees_and_full_archive(repository, kind):
    r = repository
    first = r.once()
    assert first["status"] == "published"
    assert first["active_format"] == REPORTS_V2
    if kind in {"word", "both"}:
        r.write("public/word-reports/live.json", b"new word bytes")
    if kind in {"feedback", "both"}:
        r.feedback("new feedback")
    commit = r.commit()
    second = r.once()
    assert second["status"] == "published"
    assert second["active_source_commit"] == commit
    assert second["active_snapshot_id"] != first["active_snapshot_id"]
    assert not second["pending_app_release"]
    assert second["active_reports_tree_oid"] == r.git("rev-parse", "HEAD:public/word-reports")
    assert second["active_feedback_tree_oid"] == r.git("rev-parse", "HEAD:public/feedback-pages")
    with r.publisher.active() as snapshot:
        assert len(
            [name for name in snapshot.files if name.startswith("feedback-pages/documents/")]
        ) == (4 if kind != "word" else 2)
    assert r.once()["status"] == "noop"


@pytest.mark.parametrize(
    "source,target",
    [
        ("README.md", "public/word-reports/moved-app.md"),
        ("public/word-reports/catalog.json", "moved-catalog.json"),
    ],
)
def test_renames_across_the_static_boundary_require_an_app_release(repository, source, target):
    r = repository
    initial = r.once()
    r.git("mv", source, target)
    commit = r.commit()
    assert r.git("diff", "--name-status", "--find-renames", r.first, commit).startswith("R100")
    result = r.once()
    assert result["status"] == "waiting_app_release" and result["pending_app_release"]
    assert result["last_accepted_commit"] == r.first
    assert r.publisher.pointer() == initial["active_snapshot_id"]


@pytest.mark.parametrize(
    "name",
    [
        "server/app.py",
        "public/feedback-pages-evil/a.json",
        "public/word-reports-old/a.json",
        "config/site.json",
    ],
)
def test_mixed_changes_wait_for_explicit_deployed_app_confirmation(repository, name):
    r = repository
    initial = r.once()
    pointer = (r.publisher.reports / "ACTIVE").read_bytes()
    r.feedback("new reader")
    r.write(name, b"application change")
    commit = r.commit()
    pending = r.once()
    assert pending["status"] == "waiting_app_release"
    assert pending["pending_app_release"]
    assert pending["last_accepted_commit"] == r.first
    assert (r.publisher.reports / "ACTIVE").read_bytes() == pointer
    rejected = r.confirm(r.first)
    assert rejected["status"] == "error" and rejected["reason"] == "unreleased_app_changes"
    rejected = r.confirm(commit, health_commit=r.first)
    assert rejected["status"] == "error" and rejected["reason"] == "deployed_health_commit"
    rejected = r.confirm(commit, backend_commit=r.first)
    assert rejected["status"] == "error" and rejected["reason"] == "deployed_backend_commit"
    confirmed = r.confirm(commit)
    assert confirmed["status"] == "app_baseline_confirmed"
    assert not confirmed["pending_app_release"]
    assert confirmed["app_baseline_receipt_sha256"]
    assert confirmed["app_baseline_confirmed_at"]
    assert r.once()["status"] == "published"
    r.feedback("pure static after deployment")
    r.commit()
    assert not r.once()["pending_app_release"]
    assert initial["active_snapshot_id"] != r.publisher.pointer()


def test_same_head_legacy_state_and_v1_force_v2_rebuild(repository):
    r = repository
    r.once()
    sid, root = snapshot_build(r.root / "legacy")
    # Re-sign the fixture as the exact already accepted commit, as legacy production does.
    manifest = json.loads((root / "word-reports-release.json").read_bytes())
    manifest["sourceCommit"] = r.first
    raw = json_bytes(manifest)
    sid = hashlib.sha256(raw).hexdigest()
    (root / "word-reports-release.json").write_bytes(raw)
    root.rename(r.publisher.snapshots / sid)
    activate(r.publisher.reports, sid)
    state = r.publisher.load_state()
    for key in (
        "active_feedback_tree_oid",
        "active_format",
        "app_baseline_commit",
        "app_baseline_checked_head",
        "app_baseline_confirmed_at",
        "app_baseline_receipt_sha256",
    ):
        del state[key]
    state.update(
        version=1,
        active_snapshot_id=sid,
        active_source_commit=r.first,
        pending_app_release=True,
        pending_app_changed_files_count=26,
    )
    with r.publisher.lock():
        sync.atomic_json(r.publisher.state_dir, "state.json", state)
    first = r.publisher.load_state()
    second = sync.validate_state(first)
    assert first == second and first["version"] == 2
    assert first["pending_app_release"]
    result = r.once()
    assert result["status"] == "published"
    assert result["active_format"] == REPORTS_V2
    assert result["pending_app_release"] and result["pending_app_changed_files_count"] == 26
    assert r.once()["status"] == "noop"
    # A stale feedback tree marker also forces a complete rebuild at the same head.
    with r.publisher.lock():
        r.publisher.state = r.publisher.load_state()
        r.publisher.state["active_feedback_tree_oid"] = "0" * 40
        r.publisher.save_state()
    assert r.once()["status"] == "published"


@pytest.mark.parametrize(
    "fault", ["before_seal", "after_seal", "after_journal", "before_active", "after_active"]
)
def test_publication_crash_recovery_obeys_active_commit_point(repository, monkeypatch, fault):
    r = repository
    initial = r.once()
    pointer = r.publisher.pointer()
    r.feedback("next batch")
    commit = r.commit()
    name = (
        "seal"
        if "seal" in fault
        else "save_state"
        if fault == "after_journal"
        else "replace_active"
    )
    original = getattr(r.publisher, name)
    crashed = False

    def crash(*args, **kwargs):
        nonlocal crashed
        trigger = not crashed and (
            name != "save_state" or r.publisher.state["pending_publication"] is not None
        )
        if trigger and fault.startswith("before"):
            crashed = True
            raise SystemExit("simulated power loss")
        result = original(*args, **kwargs)
        if trigger:
            crashed = True
            raise SystemExit("simulated power loss")
        return result

    monkeypatch.setattr(r.publisher, name, crash)
    with pytest.raises(SystemExit):
        r.publisher.execute("once")
    monkeypatch.setattr(r.publisher, name, original)
    assert (r.publisher.pointer() != pointer) == (fault == "after_active")
    # Recovery itself must not pretend an unpublished intent was ever visible.
    result = r.publisher.execute("resume")
    assert result["status"] == "resumed"
    assert result["pending_publication"] is None
    assert result["active_source_commit"] == (
        commit if fault == "after_active" else initial["active_source_commit"]
    )
    final = r.once()
    assert final["status"] == ("noop" if fault == "after_active" else "published")
    assert final["active_source_commit"] == commit
    assert not list(r.publisher.staging.iterdir())


def test_rollback_pairs_indexes_and_retains_hashes_while_paused(repository):
    r = repository
    first = r.once()
    with r.publisher.active() as old:
        old_pair = [
            old.root.read("feedback-pages/" + name) for name in ("index.json", "release.json")
        ]
    r.feedback("later historical archive")
    r.write("public/word-reports/live.json", b"later word")
    r.commit()
    latest = r.once()
    with r.publisher.active() as new:
        hashes = {
            name: dict(meta)
            for name, meta in new.files.items()
            if sync.is_immutable_report_path(name)
        }
    result = r.publisher.execute("rollback", first["active_snapshot_id"])
    assert result["status"] == "rolled_back"
    assert result["paused"] and result["pause_reason"] == "rollback"
    assert result["active_snapshot_id"] not in {
        first["active_snapshot_id"],
        latest["active_snapshot_id"],
    }
    with r.publisher.active() as snapshot:
        assert [
            snapshot.root.read("feedback-pages/" + name) for name in ("index.json", "release.json")
        ] == old_pair
        assert all(dict(snapshot.files[name]) == metadata for name, metadata in hashes.items())
    assert r.once()["status"] == "paused"
    assert r.publisher.execute("resume")["status"] == "resumed"
    assert r.once()["status"] == "published"


@pytest.mark.parametrize("io_errno", [errno.EMFILE, errno.EIO])
def test_rollback_io_fault_in_other_valid_history_aborts_without_losing_urls(
    repository, monkeypatch, io_errno
):
    from PIL import Image
    from test_static_cache_and_live_reports import v2_snapshot_build

    r = repository
    first = r.once()
    r.feedback("current batch")
    r.commit()
    r.once()
    pixels = io.BytesIO()
    with Image.new("RGB", (2, 2), "green") as image:
        image.save(pixels, format="PNG")
    raw = pixels.getvalue()
    historical_media = f"feedback-pages/media/{hashlib.sha256(raw).hexdigest()}.png"
    third, third_root = v2_snapshot_build(
        r.root / "other-history",
        text="Archive present only in the third history",
        mutate=lambda data, _manifest: data.update({historical_media: raw}),
    )
    third_root.rename(r.publisher.snapshots / third)
    third_snapshot = sync.validate_snapshot(r.publisher.snapshots / third, third)
    try:
        retained = {
            name: dict(metadata)
            for name, metadata in third_snapshot.files.items()
            if sync.is_immutable_report_path(name)
        }
    finally:
        third_snapshot.release()
    pointer = (r.publisher.reports / "ACTIVE").read_bytes()
    validate = sync.validate_snapshot
    faulted = False

    def transient_fault(directory, snapshot_id=None):
        nonlocal faulted
        if snapshot_id == third and not faulted:
            faulted = True
            raise OSError(io_errno, "simulated historical I/O failure")
        return validate(directory, snapshot_id)

    monkeypatch.setattr(sync, "validate_snapshot", transient_fault)
    failed = r.publisher.execute("rollback", first["active_snapshot_id"])
    assert faulted and failed["status"] == "error"
    assert (r.publisher.reports / "ACTIVE").read_bytes() == pointer
    state = r.publisher.load_state()
    assert state["paused"] and state["pause_reason"] == "rollback"
    assert state["pending_publication"] is None
    retried = r.publisher.execute("rollback", first["active_snapshot_id"])
    assert retried["status"] == "rolled_back" and retried["paused"]
    with r.publisher.active() as snapshot:
        assert historical_media in snapshot.files
        assert all(dict(snapshot.files[name]) == metadata for name, metadata in retained.items())


@pytest.mark.parametrize(
    "error_type",
    [OSError, gzip.BadGzipFile, EOFError, zlib.error],
    ids=["io_without_errno", "bad_gzip", "truncated_gzip", "invalid_deflate"],
)
def test_rollback_classifies_third_history_gzip_failure(repository, monkeypatch, error_type):
    from test_static_cache_and_live_reports import v2_snapshot_build

    r = repository
    first = r.once()
    r.feedback("current batch")
    r.commit()
    r.once()
    third, third_root = v2_snapshot_build(
        r.root / "gzip-history", text="Immutable URL unique to the third history"
    )
    third_root.rename(r.publisher.snapshots / third)
    history = sync.validate_snapshot(r.publisher.snapshots / third, third)
    try:
        assert history.encodings
        retained = {
            name: dict(metadata)
            for name, metadata in history.files.items()
            if sync.is_immutable_report_path(name)
        }
    finally:
        history.release()
    with r.publisher.active() as current:
        unique = set(retained) - set(current.files)
    assert unique
    pointer = (r.publisher.reports / "ACTIVE").read_bytes()
    failure = error_type("read failed")
    if error_type is OSError:
        assert failure.errno is None
    validate = sync.validate_snapshot
    read = gzip.GzipFile.read
    checking_third, faulted = False, False
    observed = []

    def validate_history(directory, snapshot_id=None):
        nonlocal checking_third
        checking_third = snapshot_id == third
        try:
            return validate(directory, snapshot_id)
        except (OSError, sync.ReleaseValidationError) as error:
            if checking_third:
                observed.append(error)
            raise
        finally:
            checking_third = False

    def interrupted_read(compressed, *args, **kwargs):
        nonlocal faulted
        if checking_third and not faulted:
            faulted = True
            raise failure
        return read(compressed, *args, **kwargs)

    monkeypatch.setattr(sync, "validate_snapshot", validate_history)
    monkeypatch.setattr(gzip.GzipFile, "read", interrupted_read)
    result = r.publisher.execute("rollback", first["active_snapshot_id"])
    assert faulted and len(observed) == 1
    state = r.publisher.load_state()
    assert state["paused"] and state["pause_reason"] == "rollback"
    assert state["pending_publication"] is None
    if error_type is OSError:
        assert observed[0] is failure  # The exact errno-less I/O error survives decoding.
        assert result["status"] == "error"
        assert (r.publisher.reports / "ACTIVE").read_bytes() == pointer
        retried = r.publisher.execute("rollback", first["active_snapshot_id"])
        assert retried["status"] == "rolled_back" and retried["paused"]
        with r.publisher.active() as snapshot:
            assert all(
                dict(snapshot.files[name]) == metadata for name, metadata in retained.items()
            )
    else:
        assert isinstance(observed[0], sync.ReleaseValidationError)
        assert observed[0].reason == "encoding_gzip" and observed[0].__cause__ is failure
        assert result["status"] == "rolled_back" and result["paused"]
        with r.publisher.active() as snapshot:
            assert not unique.intersection(snapshot.files)


def test_rollback_skips_only_proven_invalid_historical_contract(repository):
    r = repository
    first = r.once()
    r.feedback("current batch")
    r.commit()
    r.once()
    invalid = r.publisher.snapshots / ("0" * 64)
    invalid.mkdir()
    (invalid / "LEASE").write_bytes(b"")
    (invalid / sync.REPORTS_MANIFEST).write_bytes(b"not a snapshot")
    result = r.publisher.execute("rollback", first["active_snapshot_id"])
    assert result["status"] == "rolled_back" and result["paused"]


def test_unconfirmed_activation_retries_on_noop_with_a_rate_limit(repository, monkeypatch):
    r = repository
    now = [100.0]
    real_time = sync.time

    class Clock:
        def monotonic(self):
            return now[0]

        def __getattr__(self, name):
            return getattr(real_time, name)

    frame = {"activeSnapshotId": "not loaded yet", "degraded": False}
    calls = []

    class Health:
        def open(self, url, timeout):
            calls.append((url, timeout))
            response = io.BytesIO(json_bytes({"liveReports": dict(frame)}))
            response.status = 200
            return response

    monkeypatch.setattr(sync, "time", Clock())
    monkeypatch.setattr(sync.urllib.request, "build_opener", lambda *_: Health())
    monkeypatch.setattr(r.publisher.stop, "wait", lambda _delay: False)
    r.options.healthz_url = "http://127.0.0.1/healthz"
    first = r.once()
    snapshot_id = first["active_snapshot_id"]
    assert first["status"] == "published" and not first["activation_verified"]
    assert len(calls) == 3
    snapshots = set(r.publisher.snapshots.iterdir())
    monkeypatch.setattr(r.publisher, "seal", lambda *_: pytest.fail("A retry must not republish"))
    frame.update(activeSnapshotId=snapshot_id, degraded=False)
    early = r.once()
    assert early["status"] == "noop" and not early["activation_verified"]
    assert len(calls) == 3
    # Degraded, stale, absent and false-like values cannot confirm activation.
    for unhealthy in (
        {"activeSnapshotId": snapshot_id, "degraded": True},
        {"activeSnapshotId": "0" * 64, "degraded": False},
        {"activeSnapshotId": snapshot_id},
        {"activeSnapshotId": snapshot_id, "degraded": 0},
    ):
        now[0] += sync.ACTIVATION_RETRY_SECONDS
        frame.clear()
        frame.update(unhealthy)
        before = len(calls)
        result = r.once()
        assert result["status"] == "noop" and not result["activation_verified"]
        assert len(calls) == before + 3
        r.once()
        assert len(calls) == before + 3  # No additional probe within the interval.
    now[0] += sync.ACTIVATION_RETRY_SECONDS
    frame.clear()
    frame.update(activeSnapshotId=snapshot_id, degraded=False)
    before = len(calls)
    confirmed = r.once()
    assert confirmed["status"] == "noop" and confirmed["activation_verified"]
    assert confirmed["active_snapshot_id"] == snapshot_id and len(calls) == before + 1
    assert r.publisher.load_state()["activation_verified"]
    assert set(r.publisher.snapshots.iterdir()) == snapshots
    now[0] += sync.ACTIVATION_RETRY_SECONDS
    r.once()
    assert len(calls) == before + 1


def test_recovery_rechecks_activation_without_republishing(repository, monkeypatch):
    r = repository
    r.once()
    r.feedback("crash after pointer replacement")
    r.commit()
    replace = r.publisher.replace_active

    def crash(snapshot_id):
        replace(snapshot_id)
        raise SystemExit("simulated crash before bookkeeping")

    monkeypatch.setattr(r.publisher, "replace_active", crash)
    with pytest.raises(SystemExit):
        r.publisher.execute("once")
    monkeypatch.setattr(r.publisher, "replace_active", replace)
    snapshot_id = r.publisher.pointer()
    snapshots = set(r.publisher.snapshots.iterdir())
    probes = []

    class Health:
        def open(self, url, timeout):
            probes.append(url)
            response = io.BytesIO(
                json_bytes({"liveReports": {"activeSnapshotId": snapshot_id, "degraded": False}})
            )
            response.status = 200
            return response

    monkeypatch.setattr(sync.urllib.request, "build_opener", lambda *_: Health())
    monkeypatch.setattr(r.publisher, "seal", lambda *_: pytest.fail("Recovery must not republish"))
    r.options.healthz_url = "http://127.0.0.1/healthz"
    result = r.once()
    assert result["status"] == "noop" and result["activation_verified"]
    assert result["pending_publication"] is None
    assert result["active_snapshot_id"] == snapshot_id and len(probes) == 1
    assert set(r.publisher.snapshots.iterdir()) == snapshots


@pytest.mark.parametrize("mode", ["100755", "120000", "160000"])
def test_git_rejects_non_regular_feedback_modes(repository, mode):
    r = repository
    r.once()
    oid = r.git("rev-parse", "HEAD" if mode == "160000" else "HEAD:README.md")
    name = "public/feedback-pages/documents/" + "f" * 64 + ".json"
    r.git("update-index", "--add", "--cacheinfo", mode + "," + oid + "," + name)
    r.git("commit", "-qm", "hostile mode fixture")
    before = r.publisher.pointer()
    result = r.publisher.execute("once")
    assert result["status"] == "error" and result["reason"] == "git_entry"
    assert r.publisher.pointer() == before


def test_bad_candidate_does_not_publish_and_fetch_is_frozen(repository, monkeypatch):
    r = repository
    r.once()
    r.feedback("frozen commit")
    commit = r.commit()
    original = sync.Git.extract

    def moved(git, frozen, destination):
        r.feedback("remote moved after fetch")
        r.commit()
        assert frozen == commit
        return original(git, frozen, destination)

    monkeypatch.setattr(sync.Git, "extract", moved)
    assert r.once()["active_source_commit"] == commit
    monkeypatch.setattr(sync.Git, "extract", original)
    assert r.once()["active_source_commit"] == r.git("rev-parse", "HEAD")
    r.write("public/feedback-pages/release.json", b'{"inputs":NaN}')
    r.commit()
    pointer = (r.publisher.reports / "ACTIVE").read_bytes()
    assert r.publisher.execute("once")["status"] == "error"
    assert (r.publisher.reports / "ACTIVE").read_bytes() == pointer


@pytest.mark.skipif(os.name != "posix", reason="POSIX cross-process flock/GC contract")
def test_gc_respects_shared_snapshot_lease(repository):
    r = repository
    r.options.gc_keep_count = 1
    first = r.once()
    manager = LiveReportsManager(r.publisher.reports)
    manager.reload_if_changed()
    held = manager.acquire()
    try:
        r.feedback("next")
        r.commit()
        result = r.once()
        assert result["gc"]["skipped_leased"] == 1
        manager.reload_if_changed()
        assert (r.publisher.snapshots / first["active_snapshot_id"]).exists()
        held.release()
        held = None
        assert r.once()["gc"]["deleted"] == 1
    finally:
        if held:
            held.release()
        manager.close()


@pytest.mark.parametrize("path", ["relative", "../unsafe"])
def test_sync_path_requires_absolute_no_parent(path):
    with pytest.raises(sync.SyncError, match="unsafe_path"):
        sync.safe_path(path)


def test_legacy_pending_journal_migration_preserves_pause_and_flags():
    state = sync.default_state()
    for key in (
        "active_feedback_tree_oid",
        "active_format",
        "app_baseline_commit",
        "app_baseline_checked_head",
        "app_baseline_confirmed_at",
        "app_baseline_receipt_sha256",
    ):
        del state[key]
    state.update(
        version=1,
        pending_app_release=True,
        pending_app_changed_files_count=26,
        paused=True,
        pause_reason="rollback",
    )
    state["pending_publication"] = dict(
        snapshot_id="a" * 64,
        previous_id=None,
        source_commit="b" * 40,
        tree_oid="c" * 40,
        rollback=True,
        timestamp=1,
        at="2026-12-01T00:00:00Z",
    )
    migrated = sync.validate_state(state)
    assert migrated["paused"] and migrated["pending_app_release"]
    assert migrated["pending_publication"]["format"] == REPORTS_V1
    assert sync.validate_state(migrated) == migrated


def test_rollback_crash_after_pointer_keeps_pause_during_recovery(repository, monkeypatch):
    r = repository
    first = r.once()
    r.feedback("later batch")
    accepted = r.commit()
    r.once()
    original = r.publisher.replace_active

    def crash(snapshot_id):
        original(snapshot_id)
        raise SystemExit("simulated rollback power loss")

    monkeypatch.setattr(r.publisher, "replace_active", crash)
    with pytest.raises(SystemExit):
        r.publisher.execute("rollback", first["active_snapshot_id"])
    monkeypatch.setattr(r.publisher, "replace_active", original)
    visible = r.publisher.pointer()
    result = r.once()
    assert result["status"] == "paused"
    assert result["pause_reason"] == "rollback"
    assert result["pending_publication"] is None
    assert result["active_snapshot_id"] == visible
    assert result["last_accepted_commit"] == accepted


def test_rollback_rejects_conflicting_immutable_union_and_stays_paused(repository):
    from test_static_cache_and_live_reports import DAILY, v2_snapshot_build

    r = repository
    first = r.once()

    def conflict(data, manifest):
        doc = json.loads(data[DAILY])
        doc["title"] = "Conflicting archive at same immutable word URL"
        data[DAILY] = json_bytes(doc)

    sid, root = v2_snapshot_build(r.root / "other", mutate=conflict)
    root.rename(r.publisher.snapshots / sid)
    before = r.publisher.pointer()
    result = r.publisher.execute("rollback", first["active_snapshot_id"])
    assert result["status"] == "error" and result["reason"] == "immutable_conflict"
    assert r.publisher.pointer() == before
    state = r.publisher.load_state()
    assert state["paused"] and state["pause_reason"] == "rollback"


@pytest.mark.parametrize(
    "change",
    [
        {"version": True},
        {"paused": True},
        {"pending_app_release": 1},
        {"pending_app_changed_files_count": -1},
        {"active_feedback_tree_oid": "bad"},
        {"unexpected": "field"},
        {"pending_publication": []},
    ],
)
def test_invalid_state_is_not_silently_migrated_or_reset(change):
    with pytest.raises(sync.SyncError, match="state_schema"):
        sync.validate_state(sync.default_state() | change)


def test_non_fast_forward_requires_explicit_resume_before_paired_publication(repository):
    r = repository
    r.once()
    previous = r.publisher.pointer()
    r.git("checkout", "--orphan", "rewritten")
    r.feedback("reviewed rewritten static batch")
    rewritten = r.commit()
    r.git("branch", "-M", "main")
    paused = r.once()
    assert paused["status"] == "paused_non_fast_forward"
    assert r.publisher.pointer() == previous
    assert r.publisher.execute("resume")["allow_non_fast_forward_once"]
    result = r.once()
    assert result["status"] == "published" and result["active_source_commit"] == rewritten
    assert not result["allow_non_fast_forward_once"]


def test_production_acknowledgment_rejects_a_different_sync_wheel(repository, monkeypatch):
    from research_workbench import build_provenance

    r = repository
    r.options.no_privilege_drop = False
    monkeypatch.setattr(build_provenance, "read_build_commit", lambda: "0" * 40)
    with health_server(r.first) as url:
        r.options.healthz_url = url
        with pytest.raises(sync.SyncError, match="sync_wheel_commit"):
            r.publisher.confirm_app_baseline(r.first)


def test_curl_confirms_baseline_and_activation(repository, curl_processes):
    r = repository
    r.options.healthz_transport = "curl"

    def respond(handler):
        value = healthy_payload(r.first, r.publisher.state["active_snapshot_id"])
        health_response(handler, json_bytes(value))

    with health_endpoint(respond) as (url, requests):
        r.options.healthz_url = url
        result = r.publisher.execute("confirm_app_baseline", r.first)
        assert result["status"] == "app_baseline_confirmed"
        assert r.once()["activation_verified"]
        assert r.publisher.load_state()["activation_verified"]
        assert len(requests) == 2
    assert [argv[argv.index("--max-time") + 1] for _, argv, _ in curl_processes] == ["5", "2"]


def test_curl_delayed_activation_retries_on_noop_with_rate_limit(
    repository, monkeypatch, curl_processes
):
    r = repository
    now = [100.0]
    ready = [False]
    real_time = sync.time

    class Clock:
        def monotonic(self):
            return now[0]

        def __getattr__(self, name):
            return getattr(real_time, name)

    def respond(handler):
        snapshot_id = r.publisher.state["active_snapshot_id"] if ready[0] else "loading"
        health_response(handler, json_bytes(healthy_payload(r.first, snapshot_id)))

    monkeypatch.setattr(sync, "time", Clock())
    monkeypatch.setattr(r.publisher.stop, "wait", lambda _delay: False)
    r.options.healthz_transport = "curl"
    with health_endpoint(respond) as (url, requests):
        r.options.healthz_url = url
        first = r.once()
        assert first["status"] == "published" and not first["activation_verified"]
        assert len(requests) == 3
        snapshots = set(r.publisher.snapshots.iterdir())
        monkeypatch.setattr(
            r.publisher, "seal", lambda *_: pytest.fail("A retry must not republish")
        )
        ready[0] = True
        assert not r.once()["activation_verified"] and len(requests) == 3
        now[0] += sync.ACTIVATION_RETRY_SECONDS
        confirmed = r.once()
        assert confirmed["status"] == "noop" and confirmed["activation_verified"]
        assert confirmed["active_snapshot_id"] == first["active_snapshot_id"]
        assert r.publisher.load_state()["activation_verified"] and len(requests) == 4
        assert set(r.publisher.snapshots.iterdir()) == snapshots
        now[0] += sync.ACTIVATION_RETRY_SECONDS
        r.once()
        assert len(requests) == 4


@pytest.mark.parametrize("status", [201, 301, 302, 403, 500])
def test_curl_rejects_non_200_without_following_redirects(
    repository, monkeypatch, curl_processes, status
):
    r = repository
    r.options.healthz_transport = "curl"
    monkeypatch.setattr(r.publisher.stop, "wait", lambda _delay: False)
    r.publisher.state["active_snapshot_id"] = "a" * 64
    raw = json_bytes(healthy_payload(r.first, "a" * 64))

    def respond(handler):
        health_response(handler, raw, status=200 if handler.path == "/redirect-target" else status)

    with health_endpoint(respond) as (url, requests):
        r.options.healthz_url = url
        result = r.publisher.execute("confirm_app_baseline", r.first)
        assert result["status"] == "error" and result["reason"] == f"healthz_http_{status}"
        r.publisher.state["active_snapshot_id"] = "a" * 64
        r.publisher.verify_activation()
        assert not r.publisher.state["activation_verified"]
        assert len(requests) == 4 and all(path == "/healthz" for path, _ in requests)


@pytest.mark.parametrize(
    "case,reason",
    [
        ("invalid_json", "json_invalid"),
        ("duplicate_key", "json_duplicate_key"),
        ("non_object", "healthz_object_required"),
        ("missing_status", "deployed_health_commit"),
        ("wrong_status", "deployed_health_commit"),
        ("wrong_service", "deployed_health_commit"),
        ("wrong_web_commit", "deployed_health_commit"),
        ("missing_backend_commit", "deployed_backend_commit"),
        ("wrong_backend_commit", "deployed_backend_commit"),
    ],
)
def test_curl_baseline_enforces_strict_health_contract(repository, curl_processes, case, reason):
    r = repository
    value = healthy_payload(r.first)
    if case == "missing_status":
        del value["status"]
    elif case == "wrong_status":
        value["status"] = "error"
    elif case == "wrong_service":
        value["service"] = "other"
    elif case == "wrong_web_commit":
        value["webSourceCommit"] = "0" * 40
    elif case == "missing_backend_commit":
        del value["backendSourceCommit"]
    elif case == "wrong_backend_commit":
        value["backendSourceCommit"] = "0" * 40
    raw = {
        "invalid_json": b"not json",
        "duplicate_key": b'{"status":"ok","status":"ok"}',
        "non_object": b"[]",
    }.get(case, json_bytes(value))
    r.options.healthz_transport = "curl"
    with health_endpoint(lambda handler: health_response(handler, raw)) as (url, _):
        r.options.healthz_url = url
        result = r.publisher.execute("confirm_app_baseline", r.first)
        assert result["status"] == "error" and result["reason"] == reason


@pytest.mark.parametrize(
    "raw",
    [
        b"not json",
        b'{"liveReports":{},"liveReports":{}}',
        b"[]",
        b"{}",
        json_bytes({"liveReports": []}),
        json_bytes({"liveReports": {"degraded": False}}),
        json_bytes({"liveReports": {"activeSnapshotId": "a" * 64}}),
        json_bytes({"liveReports": {"activeSnapshotId": "a" * 64, "degraded": True}}),
        json_bytes({"liveReports": {"activeSnapshotId": "a" * 64, "degraded": 0}}),
        json_bytes({"liveReports": {"activeSnapshotId": "b" * 64, "degraded": False}}),
    ],
    ids=[
        "invalid-json",
        "duplicate-key",
        "non-object",
        "missing-live",
        "non-object-live",
        "missing-snapshot",
        "missing-degraded",
        "degraded",
        "false-like",
        "wrong-snapshot",
    ],
)
def test_curl_activation_rejects_unhealthy_payload(repository, monkeypatch, curl_processes, raw):
    r = repository
    r.options.healthz_transport = "curl"
    r.publisher.state["active_snapshot_id"] = "a" * 64
    monkeypatch.setattr(r.publisher.stop, "wait", lambda _delay: False)
    with health_endpoint(lambda handler: health_response(handler, raw)) as (url, requests):
        r.options.healthz_url = url
        r.publisher.verify_activation()
        assert not r.publisher.state["activation_verified"] and len(requests) == 3


def test_curl_accepts_exact_body_limit_without_status_bytes(curl_processes):
    raw = b'{"padding":"' + b"x" * (sync.HEALTHZ_MAX_BYTES - 15) + b'"}\n'
    assert len(raw) == sync.HEALTHZ_MAX_BYTES
    with health_endpoint(lambda handler: health_response(handler, raw)) as (url, _):
        assert sync.request_healthz(url, "curl", timeout=2) == {"padding": "x" * (len(raw) - 15)}


def test_curl_treats_url_globs_as_one_literal_path(curl_processes):
    with health_endpoint(lambda handler: health_response(handler, b"{}")) as (url, requests):
        url += "/{one,two}/[1-3]"
        options = sync.parse_args(["--once", "--healthz-transport", "curl", "--healthz-url", url])
        assert sync.request_healthz(options.healthz_url, options.healthz_transport, timeout=2) == {}
        assert [path for path, _ in requests] == ["/healthz/{one,two}/[1-3]"]


def test_curl_aborts_an_unbounded_response_after_one_excess_byte(curl_processes):
    disconnected = threading.Event()

    def respond(handler):
        handler.send_response(200)
        handler.end_headers()
        try:
            while True:
                handler.wfile.write(b"x" * 4096)
                handler.wfile.flush()
        finally:
            disconnected.set()

    with health_endpoint(respond) as (url, _):
        started = time.monotonic()
        with pytest.raises(sync.SyncError, match="^healthz_response_too_large$"):
            sync.request_healthz(url, "curl", timeout=2)
        assert time.monotonic() - started < 1.5
        assert disconnected.wait(1)


@pytest.mark.parametrize("timeout", [2, 5])
def test_curl_slow_response_times_out_and_reaps_child(curl_processes, timeout):
    release = threading.Event()
    finished = threading.Event()

    def respond(handler):
        try:
            handler.send_response(200)
            handler.end_headers()
            handler.wfile.write(b"{")
            handler.wfile.flush()
            release.wait(10)
        finally:
            finished.set()

    with health_endpoint(respond) as (url, _):
        started = time.monotonic()
        try:
            with pytest.raises(sync.SyncError, match="^healthz_curl_timeout$"):
                sync.request_healthz(url, "curl", timeout=timeout)
            assert timeout - 0.3 <= time.monotonic() - started < timeout + 1.5
        finally:
            release.set()
        assert finished.wait(1)


def test_curl_ignores_inherited_proxies_and_curl_config(tmp_path, monkeypatch, curl_processes):
    with health_endpoint(lambda handler: health_response(handler, b"proxy trap")) as (
        proxy,
        proxy_hits,
    ):
        proxy = proxy.removesuffix("/healthz")
        for key in (
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "http_proxy",
            "https_proxy",
            "all_proxy",
            "Http_Proxy",
        ):
            monkeypatch.setenv(key, proxy)
        for key in ("NO_PROXY", "no_proxy", "No_Proxy"):
            monkeypatch.setenv(key, "")
        for key in ("HOME", "CURL_HOME", "XDG_CONFIG_HOME"):
            monkeypatch.setenv(key, str(tmp_path))
        (tmp_path / ".curlrc").write_text(
            f'proxy = "{proxy}"\nnoproxy = ""\nheader = "Authorization: fixture-secret"\n'
            'header = "Cookie: fixture-secret"\n',
            encoding="utf-8",
        )
        with health_endpoint(lambda handler: health_response(handler, b'{"direct":true}')) as (
            url,
            hits,
        ):
            assert sync.request_healthz(url, "curl", timeout=2) == {"direct": True}
            assert len(hits) == 1 and not proxy_hits
            assert not {key.lower() for key in hits[0][1]} & {"authorization", "cookie"}


@pytest.mark.parametrize(
    "code,reason",
    [
        ("import time; time.sleep(60)", "healthz_curl_timeout"),
        (
            "import os,time; os.write(2,b'fixture-secret'*1000); time.sleep(60)",
            "healthz_curl_stderr_limit",
        ),
        ("import sys; sys.stderr.write('fixture-secret'); sys.exit(7)", "healthz_curl_exit_7"),
        (
            "import os; os.write(1,b'{}'); os.write(2,b'200fixture-secret')",
            "healthz_curl_status_invalid",
        ),
    ],
    ids=["python-deadline", "bounded-stderr", "sanitized-exit", "invalid-status"],
)
def test_curl_subprocess_guards_cleanup_and_sanitize_errors(monkeypatch, code, reason):
    start = subprocess.Popen
    children = []

    def substitute(_argv, **kwargs):
        # Deliberately ignore curl's own timeout to test the Python-side guard.
        process = start([sys.executable, "-c", code], **kwargs)
        children.append(process)
        return process

    monkeypatch.setattr(sync.subprocess, "Popen", substitute)
    started = time.monotonic()
    with pytest.raises(sync.SyncError, match="^" + reason + "$"):
        sync.request_healthz("http://127.0.0.1/healthz", "curl", timeout=0.3)
    assert time.monotonic() - started < 1.5
    assert len(children) == 1 and children[0].poll() is not None
    assert children[0].stdout.closed and children[0].stderr.closed
    assert not any(thread.name.startswith("healthz-curl-") for thread in threading.enumerate())


def test_healthz_transport_defaults_to_urllib_and_rejects_invalid_choice():
    assert sync.parse_args(["--once"]).healthz_transport == "urllib"
    assert sync.parse_args(["--once", "--healthz-transport", "curl"]).healthz_transport == "curl"
    with pytest.raises(sync.SyncError, match="^arguments_invalid$"):
        sync.parse_args(["--once", "--healthz-transport", "wget"])


@pytest.mark.parametrize("binary", [None, "curl", "/nonexistent/offline-curl"])
def test_curl_requires_an_existing_absolute_executable(monkeypatch, binary):
    monkeypatch.setattr(sync.Path, "is_file", lambda _: False)
    monkeypatch.setattr(sync.shutil, "which", lambda _: binary)
    with pytest.raises(sync.SyncError, match="^healthz_curl_unavailable$"):
        sync.request_healthz("http://127.0.0.1/healthz", "curl", timeout=2)


@pytest.mark.parametrize(
    "url",
    [
        "file:///etc/passwd",
        "http://127.0.0.1/healthz?q=1",
        "http://127.0.0.1/healthz#frag",
        "http://user:pass@127.0.0.1/healthz",
        "http://@127.0.0.1/healthz",
        "http://127.0.0.1/healthz\n",
        "http://127.0.0.1/healthz\x7f",
        "--next",
    ],
)
def test_curl_transport_requires_a_validated_health_url(url):
    with pytest.raises(sync.SyncError):
        sync.parse_args(["--once", "--healthz-transport", "curl", "--healthz-url", url])
