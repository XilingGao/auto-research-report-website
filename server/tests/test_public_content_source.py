"""Shared Golden projection plus sealed-source and real Notes HTTP checks."""

import hashlib
import importlib
import json
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import quote

import pytest
import test_notes_memory_and_rbac_api as harness
import test_phase2b_fault_matrix_e2e as matrix

from research_workbench.public_content_source import (
    PublicSourceResolver,
    SourceResolutionError,
    decode_public_anchor,
    parse_source_identity,
    project_daily,
    project_topic,
    resolve_document,
)
from research_workbench.report_release import SafeDirectory

GOLDEN = json.loads(
    (
        Path(__file__).resolve().parents[2] / "docs/contracts/public-content-selection/golden.json"
    ).read_text(encoding="utf-8")
)
api_factory = harness.api_factory
database_factory = harness.database_factory
database_templates = harness.database_templates
python_signer = harness.python_signer
templates = matrix.templates
worlds = matrix.worlds


def identity(kind):
    doc = GOLDEN[kind]
    return (
        f"daily:{doc['day']}@{doc['sha256']}"
        if kind == "daily"
        else f"topic:sample@{doc['version']}"
    )


def anchor(pointer, start, end):
    return f"pub-sel:v1?ptr={quote(pointer, safe='')}&s={start}&e={end}"


def test_shared_projections():
    assert project_daily(GOLDEN["daily"]) == GOLDEN["dailyBlocks"]
    assert project_topic(GOLDEN["topic"]) == GOLDEN["topicBlocks"]


@pytest.mark.parametrize("value", GOLDEN["invalidAnchors"])
def test_shared_invalid_anchors(value):
    with pytest.raises(SourceResolutionError):
        decode_public_anchor(value)


@pytest.mark.parametrize("value", GOLDEN["invalidSources"])
def test_shared_invalid_sources(value):
    with pytest.raises(SourceResolutionError):
        parse_source_identity(value)


@pytest.mark.parametrize("row", GOLDEN["selections"])
def test_shared_positions(row):
    result = resolve_document(
        identity(row["kind"]),
        anchor(row["pointer"], row["start"], row["end"]),
        GOLDEN[row["kind"]],
        row["exact"],
    )
    assert result["highlightText"] == row["exact"]


@pytest.mark.parametrize("row", GOLDEN["ranges"])
def test_multi_paragraph_ranges(row):
    first, last = quote(row["first"], safe=""), quote(row["last"], safe="")

    def resolve(a, start, b, end, exact=None):
        anchor = f"pub-sel:v2?ptr={a}&s={start}&to={b}&e={end}"
        return resolve_document(identity(row["kind"]), anchor, GOLDEN[row["kind"]], exact)

    snapshot = resolve(first, row["start"], last, row["end"], row["exact"])
    assert snapshot["endBlockPointer"] == row["last"]
    assert snapshot["highlightText"] == row["exact"]
    for a, start, b, end, exact in [
        (last, 0, first, 1, None),
        (first, 999, last, 1, None),
        (first, 0, last, 999, None),
        (first, row["start"], last, row["end"], "省略中间段"),
    ]:
        with pytest.raises(SourceResolutionError):
            resolve(a, start, b, end, exact)


@pytest.mark.parametrize(
    "suffix", ["&pre=secret", "&suf=secret", "&exact=secret", "&s=2", "&unknown=1", "\n"]
)
def test_opaque_or_context_anchors_rejected(suffix):
    with pytest.raises(SourceResolutionError):
        decode_public_anchor(anchor("/abstract", 0, 1) + suffix)


@pytest.mark.parametrize(
    "source", ["daily:2026-12-02", "topic:../private@" + "a" * 64, "daily:2026-02-30@" + "a" * 64]
)
def test_invalid_sources(source):
    with pytest.raises(SourceResolutionError):
        parse_source_identity(source)


@pytest.fixture
def sealed(tmp_path):
    folder = tmp_path / "site"
    path = f"word-reports/{GOLDEN['daily']['day']}/{GOLDEN['daily']['sha256']}/report.json"
    file = folder / path
    file.parent.mkdir(parents=True)
    raw = json.dumps(GOLDEN["daily"], ensure_ascii=False).encode()
    file.write_bytes(raw)
    static = SimpleNamespace(
        directory=folder,
        files={path: {"sha256": hashlib.sha256(raw).hexdigest(), "size": len(raw)}},
    )
    target = {
        "dailyReportId": identity("daily"),
        "anchor": anchor("/sections/0/blocks/1/paragraphs/0", 1, 2),
    }
    return PublicSourceResolver(static), target, file, static


@pytest.mark.parametrize(
    "artifact",
    sorted((Path(__file__).resolve().parents[2] / "public/analysis-text").glob("*/*.json")),
    ids=lambda artifact: artifact.parent.name + "-" + artifact.stem[:8],
)
def test_published_analysis_uses_website_snapshot_even_with_live_reports(tmp_path, artifact):
    topic = artifact.parent.name
    version = artifact.stem
    path = f"analysis-text/{topic}/{version}.json"
    raw = artifact.read_bytes()
    quote = json.loads(raw)["sections"][0]["groups"][2]["paragraphs"][0][:12]
    file = tmp_path / path
    file.parent.mkdir(parents=True)
    file.write_bytes(raw)
    metadata = {"sha256": version, "size": len(raw)}
    static = SimpleNamespace(directory=tmp_path, files={path: metadata})
    resolver = PublicSourceResolver(static, live_manager=lambda: pytest.fail("expected website"))
    target = {
        "dailyReportId": f"topic:{topic}@{version}",
        "anchor": anchor("/analysis/0/2/0", 0, 12),
    }
    assert resolver.resolve(target, quote)["highlightText"] == quote
    with pytest.raises(SourceResolutionError, match="quote_mismatch"):
        resolver.resolve(target, "另一段原文")
    file.write_bytes(raw + b" ")
    metadata.update(size=len(raw) + 1, sha256=hashlib.sha256(raw + b" ").hexdigest())
    with pytest.raises(SourceResolutionError, match="artifact_mismatch"):
        resolver.resolve(target, quote)


def test_sealed_artifact_and_tampering(sealed):
    resolver, target, file, _ = sealed
    assert resolver.resolve(target, "😀")["highlightText"] == "😀"
    for text in ("伪造", "", "重复"):
        with pytest.raises(SourceResolutionError, match="quote_mismatch"):
            resolver.resolve(target, text)
    with pytest.raises(SourceResolutionError):
        resolver.resolve({**target, "anchor": anchor("/intro/0", 0, 999)})
    file.write_bytes(file.read_bytes().replace(b"counts", b"countS"))
    with pytest.raises(SourceResolutionError, match="artifact_mismatch"):
        resolver.resolve(target)


def test_snapshot_lease_released_on_success_and_failure(sealed):
    _, target, _, static = sealed
    with SafeDirectory(static.directory) as root:
        released = []
        snapshot = SimpleNamespace(
            files=static.files, root=root, release=lambda: released.append(True)
        )
        resolver = PublicSourceResolver(
            live_manager=lambda: SimpleNamespace(acquire=lambda: snapshot)
        )
        assert resolver.resolve(target)["highlightText"] == "😀"
        with pytest.raises(SourceResolutionError):
            resolver.resolve(target, "伪造")
        assert len(released) == 2


@pytest.fixture
def public_api(monkeypatch, sealed, api_factory):
    resolver, target, _, _ = sealed
    original = harness.build_agent_notes_router

    def configured_router(**kwargs):
        router = original(**kwargs)
        router.service.public_source_resolver = resolver
        return router

    monkeypatch.setattr(harness, "build_agent_notes_router", configured_router)
    api = api_factory()
    return api, target


def test_real_notes_roundtrip_isolation_and_permanent_delete(public_api):
    api, target = public_api
    event = harness.note_event(target=target, highlightText="😀")
    path = harness.item_path()
    created = api.request("PUT", path, json=event, headers={"Idempotency-Key": "public-create"})
    assert created.status_code == 200, created.text
    assert (
        api.request("PUT", path, json=event, headers={"Idempotency-Key": "public-create"}).json()
        == created.json()
    )
    fetched = api.request("GET", path)
    assert fetched.status_code == 200
    assert "😀" in fetched.text and target["anchor"] in fetched.text
    assert api.request("GET", path, owner=harness.OTHER).status_code == 404
    deleted = api.request(
        "DELETE", path, headers={"Idempotency-Key": "public-delete", "X-Note-Version": "2"}
    )
    assert deleted.status_code == 200
    assert api.request("GET", path).status_code == 404
    event["version"] = 3
    assert (
        api.request(
            "PUT", path, json=event, headers={"Idempotency-Key": "public-restore"}
        ).status_code
        == 410
    )


def test_public_resolve_route_and_forged_write(public_api):
    api, target = public_api
    resolved = api.request("GET", "/api/notes/v1/public-source", params=target)
    assert resolved.status_code == 200, resolved.text
    assert resolved.json()["highlightText"] == "😀"
    assert "no-store" in resolved.headers["cache-control"]
    assert api.client.get("/api/notes/v1/public-source", params=target).status_code == 401
    event = harness.note_event(target=target, highlightText="伪造")
    assert (
        api.request(
            "PUT", harness.item_path(), json=event, headers={"Idempotency-Key": "forged"}
        ).status_code
        == 422
    )
    assert api.request("GET", harness.item_path()).status_code == 404


def test_signed_batch_cannot_bypass_public_source_validation(public_api):
    api, target = public_api
    response = api.batch(
        [
            harness.note_event("valid-public", target=target, highlightText="😀"),
            harness.note_event("forged-public", target=target, highlightText="伪造"),
        ]
    )
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "validation_failed"
    # Contract validation rejects the batch atomically, including earlier events.
    assert api.request("GET", harness.item_path("valid-public")).status_code == 404
    assert api.request("GET", harness.item_path("forged-public")).status_code == 404


def test_origin_csrf_and_viewer_still_apply(public_api):
    api, target = public_api
    event = harness.note_event(target=target, highlightText="😀")
    headers = api.headers(csrf=False)
    headers["Idempotency-Key"] = "missing-csrf"
    assert api.client.put(harness.item_path(), json=event, headers=headers).status_code == 403
    assert (
        api.request(
            "PUT",
            harness.item_path(),
            json=event,
            headers={"Origin": "https://evil.example", "Idempotency-Key": "bad-origin"},
        ).status_code
        == 403
    )
    api.role("viewer")
    api.login()
    assert (
        api.request(
            "PUT",
            harness.item_path(),
            json=event,
            headers={"Idempotency-Key": "viewer-write"},
        ).status_code
        == 403
    )
    assert api.request("GET", "/api/notes/v1/public-source", params=target).status_code == 200


def test_public_page_media_and_table_context_are_pinned_to_sealed_bytes(tmp_path):
    pixels = b"archived graphic"
    image_hash = hashlib.sha256(pixels).hexdigest()
    document = {
        "page": "home",
        "title": "首页",
        "route": "/",
        "blocks": [
            {"text": "统计图", "context": "趋势", "media": image_hash},
            {"text": "80", "context": "吞吐 · GPU · 速率"},
        ],
    }
    raw = json.dumps(document, ensure_ascii=False).encode()
    version = hashlib.sha256(raw).hexdigest()
    path = f"feedback-pages/documents/{version}.json"
    file = tmp_path / path
    file.parent.mkdir(parents=True)
    file.write_bytes(raw)
    metadata = {"size": len(raw), "sha256": version}
    image_path = f"feedback-pages/media/{image_hash}.png"
    image = tmp_path / image_path
    image.parent.mkdir(parents=True)
    image.write_bytes(pixels)
    files = {path: metadata, image_path: {"sha256": image_hash, "size": len(pixels)}}
    resolver = PublicSourceResolver(SimpleNamespace(directory=tmp_path, files=files))
    target = {"dailyReportId": f"page:home@{version}", "anchor": anchor("/blocks/0", 0, 3)}
    result = resolver.resolve(target, "统计图")
    assert (result["media"], result["pageTitle"]) == (image_hash, "首页")
    result = resolver.resolve({**target, "anchor": anchor("/blocks/1", 0, 2)}, "80")
    assert result["context"] == "吞吐 · GPU · 速率"
    assert "media" not in result
    image.write_bytes(b"X" * len(pixels))
    with pytest.raises(SourceResolutionError, match="artifact_mismatch"):
        resolver.resolve(target)
    image.write_bytes(pixels)
    with pytest.raises(SourceResolutionError, match="quote_mismatch"):
        resolver.resolve(target, "另一图")
    with pytest.raises(SourceResolutionError, match="version_mismatch"):
        resolver.resolve({**target, "dailyReportId": f"page:topics@{version}"})
    file.write_bytes(raw + b" ")
    metadata.update(size=len(raw) + 1, sha256=hashlib.sha256(raw + b" ").hexdigest())
    with pytest.raises(SourceResolutionError, match="artifact_mismatch"):
        resolver.resolve(target)


def test_edited_page_resolves_each_quote_only_in_its_published_version(tmp_path):
    folder = tmp_path / "feedback-pages" / "documents"
    folder.mkdir(parents=True)
    files = {}
    targets = []
    route = "/topics/feedback-acceptance"
    for text in ("首版结论", "修订结论"):
        document = {
            "page": "topics-feedback-acceptance",
            "route": route,
            "title": "专题",
            "blocks": [{"text": text, "context": "专题"}],
        }
        raw = json.dumps(document, ensure_ascii=False).encode()
        version = hashlib.sha256(raw).hexdigest()
        path = folder / f"{version}.json"
        path.write_bytes(raw)
        files[path.relative_to(tmp_path).as_posix()] = {"sha256": version, "size": len(raw)}
        (folder.parent / "index.json").write_text(json.dumps({route: version}), encoding="utf-8")
        targets.append(
            {
                "dailyReportId": f"page:topics-feedback-acceptance@{version}",
                "anchor": anchor("/blocks/0", 0, 4),
            }
        )

    resolver = PublicSourceResolver(SimpleNamespace(directory=tmp_path, files=files))
    for target, excerpt in zip(targets, ("首版结论", "修订结论"), strict=True):
        assert resolver.resolve(target, excerpt)["highlightText"] == excerpt
    with pytest.raises(SourceResolutionError, match="quote_mismatch"):
        resolver.resolve(targets[0], "修订结论")


@pytest.mark.parametrize(
    ("route", "eligible"),
    [
        ("/topics/demo?view=analysis", True),
        ("/reports/2026-10-23", True),
        ("/", False),
        ("/topics", False),
        ("/contributors", False),
        ("/group-mods/demo", False),
    ],
)
def test_generation_material_requires_a_report_view_and_text(tmp_path, route, eligible):
    key = route.split("?")[0].strip("/").replace("/", "-") or "home"
    doc = {
        "page": key,
        "route": route,
        "title": "标题",
        "blocks": [
            {"text": "正文", "context": "段落"},
            {"text": "图", "context": "图注", "fingerprint": "abc"},
        ],
    }
    raw = json.dumps(doc).encode()
    version = hashlib.sha256(raw).hexdigest()
    path = f"feedback-pages/documents/{version}.json"
    file = tmp_path / path
    file.parent.mkdir(parents=True)
    file.write_bytes(raw)
    resolver = PublicSourceResolver(
        SimpleNamespace(directory=tmp_path, files={path: {"size": len(raw), "sha256": version}})
    )
    target = {"dailyReportId": f"page:{key}@{version}", "anchor": anchor("/blocks/0", 0, 2)}
    if eligible:
        assert resolver.resolve(target, "正文", for_generation=True)["highlightText"] == "正文"
    else:
        with pytest.raises(SourceResolutionError, match="not_report_body"):
            resolver.resolve(target, for_generation=True)
    with pytest.raises(SourceResolutionError, match="not_report_body"):
        resolver.resolve({**target, "anchor": anchor("/blocks/1", 0, 1)}, for_generation=True)


def test_composed_app_keeps_public_resolver_and_phase2d_services(worlds, sealed, monkeypatch):
    """Exercise the merge boundary through real app composition, auth and SQLite."""
    _, target, _, static = sealed
    app_module = importlib.import_module("research_workbench.app")
    # Supply a sealed public artifact without a full frontend build. Routing,
    # resolver, authentication, Notes transactions and workers remain real.
    monkeypatch.setattr(
        app_module,
        "PublicSourceResolver",
        lambda _static, *, live_manager: PublicSourceResolver(static, live_manager=live_manager),
    )
    api = worlds()
    response = api.request("GET", "/api/notes/v1/public-source", params=target)
    assert response.status_code == 200, response.text
    assert response.json()["highlightText"] == "😀"
    assert api.app.state.agent_outbox_worker is not None
    event = harness.note_event("composed-public", target=target, highlightText="😀")
    created = api.request(
        "PUT",
        harness.item_path("composed-public"),
        json=event,
        headers={"Idempotency-Key": "composed-public"},
    )
    assert created.status_code == 200, created.text
    assert (
        api.request("GET", harness.item_path("composed-public"), owner=matrix.OTHER).status_code
        == 404
    )
    event["highlightText"] = "伪造"
    event["version"] = 2
    rejected = api.request(
        "PUT",
        harness.item_path("composed-public"),
        json=event,
        headers={"Idempotency-Key": "composed-forged"},
    )
    assert rejected.status_code == 422, rejected.text


@pytest.fixture
def live_page(tmp_path):
    from test_static_cache_and_live_reports import DAY, activate, feedback_data, v2_snapshot_build

    from research_workbench.report_release import LiveReportsManager

    reports = tmp_path / "reports"
    first, old_root = v2_snapshot_build(reports)

    def retain(data, manifest):
        for name, raw in feedback_data().items():
            if "/documents/" in name or "/media/" in name:
                data[name] = raw

    second, new_root = v2_snapshot_build(reports, text="Updated text", mutate=retain)
    manager = LiveReportsManager(reports)
    activate(reports, first)
    manager.reload_if_changed()
    resolver = PublicSourceResolver(live_manager=lambda: manager)
    index = json.loads((old_root / "feedback-pages/index.json").read_bytes())
    version = index["/reports/latest"]
    target = {"dailyReportId": f"page:reports-{DAY}@{version}", "anchor": anchor("/blocks/0", 0, 9)}
    try:
        yield resolver, target, manager, reports, first, second, old_root, new_root
    finally:
        manager.close()


def test_live_v2_page_media_old_history_and_exclusive_source(live_page, monkeypatch):
    from test_static_cache_and_live_reports import activate, exclusive_available

    from research_workbench.project_evidence.resolver import EvidenceResolver

    resolver, target, manager, reports, first, second, old_root, new_root = live_page
    assert resolver.resolve(target, "Published")["artifactSha256"] in target["dailyReportId"]
    assert (
        resolver.resolve(target, "Published", for_generation=True)["highlightText"] == "Published"
    )
    evidence = EvidenceResolver(None, None, public_resolver=resolver, clock=lambda: 0)
    resolved, document = resolver.resolve_for_evidence(target)
    assert evidence._public_identity(target, resolved, document).prKey is None
    image_target = {**target, "anchor": anchor("/blocks/1", 0, 6)}
    reads = []
    original = SafeDirectory.read
    original_open = SafeDirectory.open
    switched = False

    def open_file(root, name, **kwargs):
        # Both document reads and streaming media verification use the held root.
        if name.startswith("feedback-pages/"):
            reads.append((root.path, name))
        return original_open(root, name, **kwargs)

    def read(root, name, **kwargs):
        nonlocal switched
        raw = original(root, name, **kwargs)
        if name.startswith("feedback-pages/documents/") and not switched:
            switched = True
            activate(reports, second)
            manager.reload_if_changed()
        return raw

    monkeypatch.setattr(SafeDirectory, "read", read)
    monkeypatch.setattr(SafeDirectory, "open", open_file)
    result = resolver.resolve(image_target, "Figure")
    assert result["media"]
    selected = [(root, name) for root, name in reads if root == old_root]
    assert any("/documents/" in name for _, name in selected)
    assert any("/media/" in name for _, name in selected)
    assert manager.summary()["activeSnapshotId"] == second
    if __import__("os").name == "posix":
        assert exclusive_available(old_root)
    assert resolver.resolve(target, "Published")["highlightText"] == "Published"
    with pytest.raises(SourceResolutionError, match="quote_mismatch"):
        resolver.resolve(target, "forged")
    with pytest.raises(SourceResolutionError, match="version_mismatch"):
        resolver.resolve(
            {**target, "dailyReportId": target["dailyReportId"].replace("reports-", "other-", 1)}
        )
    with pytest.raises(SourceResolutionError, match="not_report_body"):
        resolver.resolve(image_target, for_generation=True)
    # A sealed web copy cannot mask a missing v2 archive.
    static = SimpleNamespace(directory=old_root, files={})
    resolver.static = static
    with pytest.raises(SourceResolutionError, match="source_unavailable"):
        resolver.resolve(
            {**target, "dailyReportId": target["dailyReportId"].split("@")[0] + "@" + "0" * 64}
        )
    image = new_root / f"feedback-pages/media/{result['media']}.png"
    raw = image.read_bytes()
    image.write_bytes(b"X" * len(raw))
    with pytest.raises(SourceResolutionError, match="artifact_mismatch"):
        resolver.resolve(image_target)
    image.unlink()
    with pytest.raises(SourceResolutionError, match="source_unavailable"):
        resolver.resolve(image_target)


@pytest.mark.parametrize("initial_format", ["v1", "v2"])
@pytest.mark.parametrize("failure", [None, "selection", "identity"])
def test_evidence_uses_one_lease_across_switch_and_releases_on_errors(
    tmp_path, monkeypatch, initial_format, failure
):
    from test_static_cache_and_live_reports import (
        activate,
        exclusive_available,
        json_bytes,
        snapshot_build,
        v2_snapshot_build,
    )

    from research_workbench.project_evidence.resolver import EvidenceResolver
    from research_workbench.report_release import LiveReportsManager
    from research_workbench.research_contracts import EvidenceLocator

    reports = tmp_path / "reports"
    document = {
        "page": "topics-evidence-switch",
        "route": "/topics/evidence-switch",
        "title": "First batch",
        "blocks": [{"text": "First batch https://arxiv.org/abs/2610.35868v2", "context": "First"}],
    }
    raw = json_bytes(document)
    version = hashlib.sha256(raw).hexdigest()
    path = f"feedback-pages/documents/{version}.json"

    def include(data, _manifest):
        data[path] = raw
        index = json.loads(data["feedback-pages/index.json"])
        index[document["route"]] = version
        data["feedback-pages/index.json"] = json_bytes(index)
        data["feedback-pages/release.json"] = json_bytes(
            {
                "inputs": "c" * 64,
                "index": hashlib.sha256(data["feedback-pages/index.json"]).hexdigest(),
            }
        )

    if initial_format == "v1":
        first, old_root = snapshot_build(reports)
        web = tmp_path / "web"
        (web / path).parent.mkdir(parents=True)
        (web / path).write_bytes(raw)
        static = SimpleNamespace(directory=web, files={path: {"sha256": version, "size": len(raw)}})
    else:
        first, old_root = v2_snapshot_build(reports, mutate=include)
        static = None
    second, _ = v2_snapshot_build(reports, text="Second batch without the old page")
    manager = LiveReportsManager(reports)
    activate(reports, first)
    manager.reload_if_changed()
    public = PublicSourceResolver(static, live_manager=lambda: manager)
    evidence = EvidenceResolver(None, None, public_resolver=public, clock=lambda: 0)
    target = {
        "dailyReportId": f"page:{document['page']}@{version}",
        "anchor": anchor("/blocks/0", 0, 11),
    }
    locator = EvidenceLocator(
        page=None, section=target["anchor"], locationId=None, parseVersion=None
    )
    acquisitions, roots, excerpts = [], [], []
    acquire = manager.acquire
    read = SafeDirectory.read
    module = importlib.import_module("research_workbench.public_content_source")
    project = module.resolve_document

    def counted_acquire():
        snapshot = acquire()
        acquisitions.append(snapshot.snapshot_id)
        return snapshot

    def recorded_read(root, name, **kwargs):
        if name == path:
            roots.append(root)
        return read(root, name, **kwargs)

    def switch_after_excerpt(*args, **kwargs):
        result = project(*args, **kwargs)
        excerpts.append(result["highlightText"])
        activate(reports, second)
        manager.reload_if_changed()
        if initial_format == "v2":
            assert not exclusive_available(old_root)
        if failure == "selection":
            raise SourceResolutionError("position_mismatch")
        return result

    def identity_failure(*_args):
        raise ValueError("identity extraction failed")

    monkeypatch.setattr(manager, "acquire", counted_acquire)
    monkeypatch.setattr(SafeDirectory, "read", recorded_read)
    monkeypatch.setattr(module, "resolve_document", switch_after_excerpt)
    if failure == "identity":
        monkeypatch.setattr(evidence, "_public_identity", identity_failure)
    try:
        if failure:
            with pytest.raises(SourceResolutionError if failure == "selection" else ValueError):
                evidence._public(target["dailyReportId"], version, locator)
        else:
            result = evidence._public(target["dailyReportId"], version, locator)
            assert result.identity.arxivId == "2610.35868"
            assert result.identity.version == 2
            assert result.source_id == target["dailyReportId"]
        assert acquisitions == [first]
        assert excerpts == ["First batch"]
        assert manager.summary()["activeSnapshotId"] == second
        assert len(roots) == 1 and roots[0].fd is None
        assert exclusive_available(old_root)
    finally:
        manager.close()


def test_page_media_above_json_limit_is_streamed_with_the_media_limit(tmp_path, monkeypatch):
    import io

    from PIL import Image
    from test_static_cache_and_live_reports import DAY, activate, feedback_data, v2_snapshot_build

    from research_workbench.report_release import MAX_FILE_BYTES, MAX_JSON_BYTES, LiveReportsManager

    assert MAX_JSON_BYTES == 32 * 1024 * 1024
    assert MAX_FILE_BYTES == 64 * 1024 * 1024
    encoded = io.BytesIO()
    with Image.new("RGB", (4000, 3000), "navy") as image:
        image.save(encoded, format="PNG", compress_level=0)
    pixels = encoded.getvalue()
    assert MAX_JSON_BYTES < len(pixels) <= MAX_FILE_BYTES
    data = feedback_data(pixels=pixels)
    reports = tmp_path / "reports"
    sid, _ = v2_snapshot_build(reports, mutate=lambda files, _manifest: files.update(data))
    manager = LiveReportsManager(reports)
    activate(reports, sid)
    manager.reload_if_changed()  # The actual PNG passes snapshot verify/decode first.
    assert manager.summary()["activeSnapshotId"] == sid
    index = json.loads(data["feedback-pages/index.json"])
    target = {
        "dailyReportId": f"page:reports-{DAY}@{index['/reports/latest']}",
        "anchor": anchor("/blocks/1", 0, 6),
    }
    read = SafeDirectory.read

    def no_buffered_image_read(root, name, **kwargs):
        assert not name.startswith("feedback-pages/media/"), "Media must use the chunked verifier"
        return read(root, name, **kwargs)

    monkeypatch.setattr(SafeDirectory, "read", no_buffered_image_read)
    try:
        result = PublicSourceResolver(live_manager=lambda: manager).resolve(target)
        assert result["media"] == hashlib.sha256(pixels).hexdigest()
        assert result["highlightText"] == "Figure"
    finally:
        manager.close()


def test_page_media_above_64_mib_is_rejected(tmp_path):
    from research_workbench.report_release import (
        MAX_FILE_BYTES,
        MAX_JSON_BYTES,
        ReleaseValidationError,
    )

    assert MAX_FILE_BYTES == 64 * 1024 * 1024 > MAX_JSON_BYTES
    image = tmp_path / "large.png"
    with image.open("wb") as stream:
        stream.truncate(MAX_FILE_BYTES + 1)
    with image.open("rb") as stream:
        media = hashlib.file_digest(stream, "sha256").hexdigest()
    image_path = f"feedback-pages/media/{media}.png"
    (tmp_path / image_path).parent.mkdir(parents=True)
    image.rename(tmp_path / image_path)
    document = {
        "page": "home",
        "route": "/",
        "title": "Home",
        "blocks": [{"text": "Image", "context": "Home", "media": media}],
    }
    raw = json.dumps(document).encode()
    version = hashlib.sha256(raw).hexdigest()
    path = f"feedback-pages/documents/{version}.json"
    (tmp_path / path).parent.mkdir(parents=True)
    (tmp_path / path).write_bytes(raw)
    files = {
        path: {"size": len(raw), "sha256": version},
        image_path: {"size": MAX_FILE_BYTES + 1, "sha256": media},
    }
    with SafeDirectory(tmp_path) as root:
        with pytest.raises(ReleaseValidationError, match="unsafe_file"):
            root.open(image_path, size=MAX_FILE_BYTES + 1)
    target = {"dailyReportId": f"page:home@{version}", "anchor": anchor("/blocks/0", 0, 5)}
    with pytest.raises(SourceResolutionError, match="source_unavailable"):
        PublicSourceResolver(SimpleNamespace(directory=tmp_path, files=files)).resolve(target)


def test_v1_live_page_keeps_whole_website_fallback(tmp_path):
    from test_static_cache_and_live_reports import DAY, activate, feedback_data, snapshot_build

    from research_workbench.report_release import LiveReportsManager

    reports = tmp_path / "reports"
    sid, _ = snapshot_build(reports)
    web = tmp_path / "web"
    files = {}
    for name, raw in feedback_data().items():
        path = web / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(raw)
        files[name] = {"sha256": hashlib.sha256(raw).hexdigest(), "size": len(raw)}
    index = json.loads((web / "feedback-pages/index.json").read_bytes())
    manager = LiveReportsManager(reports)
    activate(reports, sid)
    manager.reload_if_changed()
    try:
        resolver = PublicSourceResolver(
            SimpleNamespace(directory=web, files=files), live_manager=lambda: manager
        )
        result = resolver.resolve(
            {
                "dailyReportId": f"page:reports-{DAY}@{index['/reports/latest']}",
                "anchor": anchor("/blocks/0", 0, 9),
            }
        )
        assert result["highlightText"] == "Published"
    finally:
        manager.close()


def test_live_v2_page_real_notes_rbac_roundtrip(live_page, api_factory, monkeypatch):
    resolver, target, *_ = live_page
    original = harness.build_agent_notes_router

    def configured_router(**kwargs):
        router = original(**kwargs)
        router.service.public_source_resolver = resolver
        return router

    monkeypatch.setattr(harness, "build_agent_notes_router", configured_router)
    api = api_factory()
    event = harness.note_event(target=target, highlightText="Published")
    created = api.request(
        "PUT", harness.item_path(), json=event, headers={"Idempotency-Key": "live-page-create"}
    )
    assert created.status_code == 200, created.text
    assert "Published" in api.request("GET", harness.item_path()).text
    assert api.request("GET", harness.item_path(), owner=harness.OTHER).status_code == 404


def test_live_v2_page_real_feedback_submit_and_rbac(live_page, worlds, monkeypatch):
    from functools import partial

    _, target, _, reports, *_ = live_page
    # Use the composed app's own manager and shared resolver, including its
    # normal auth/CSRF/feedback routes, against temporary private stores.
    # The fixture's publication files are not an application web receipt.
    # Only a small separately sealed web base is needed by the composed app.
    from test_static_cache_and_live_reports import web_build

    web = reports.parent / "feedback-api-web"
    web_build(web)
    monkeypatch.setattr(
        matrix,
        "WorkbenchConfig",
        partial(
            matrix.WorkbenchConfig,
            web_dir=web,
            reports_dir=reports,
            feedback_reviewer_ids=frozenset({harness.OWNER}),
        ),
    )
    api = worlds()
    body = {
        "target": target,
        "highlightText": "Published",
        "rating": "problem",
        "reason": "other",
        "note": "Offline v2 check",
    }
    path = "/api/feedback/v1/items"
    headers = {"Idempotency-Key": "live-v2-feedback"}
    created = api.request("POST", path, json=body, headers=headers)
    assert created.status_code == 201, created.text
    detail = path + "/" + created.json()["id"]
    assert api.request("GET", detail).json()["snapshot"]["highlightText"] == "Published"
    assert api.request("GET", detail, owner=harness.OTHER).status_code == 404
    assert (
        api.request(
            "POST",
            path,
            json=body | {"highlightText": "forged"},
            headers={"Idempotency-Key": "forged-live-v2"},
        ).status_code
        == 422
    )
    assert (
        api.client.post(path, json=body, headers=api.headers(csrf=False) | headers).status_code
        == 403
    )


def test_public_search_reuses_same_v2_lease_across_activation(tmp_path, monkeypatch):
    from test_static_cache_and_live_reports import activate, json_bytes, v2_snapshot_build

    from research_workbench.public_content_search import search_publications
    from research_workbench.report_release import LiveReportsManager

    reports = tmp_path / "reports"

    def topic(text):
        def update(data, manifest):
            document = {
                "page": "topics-example",
                "route": "/topics/example",
                "title": "Example",
                "blocks": [{"text": text, "context": "Example"}],
            }
            raw = json_bytes(document)
            version = hashlib.sha256(raw).hexdigest()
            data[f"feedback-pages/documents/{version}.json"] = raw
            index = json.loads(data["feedback-pages/index.json"])
            index[document["route"]] = version
            data["feedback-pages/index.json"] = json_bytes(index)
            data["feedback-pages/release.json"] = json_bytes(
                {
                    "inputs": "c" * 64,
                    "index": hashlib.sha256(data["feedback-pages/index.json"]).hexdigest(),
                }
            )

        return update

    first, _ = v2_snapshot_build(reports, mutate=topic("pinneduniquetoken"))
    second, _ = v2_snapshot_build(reports, mutate=topic("newuniquetoken"))
    manager = LiveReportsManager(reports)
    activate(reports, first)
    manager.reload_if_changed()
    resolver = PublicSourceResolver(live_manager=lambda: manager)
    original_read, original_acquire = SafeDirectory.read, manager.acquire
    switched, acquisitions = False, []

    def read(root, name, **kwargs):
        nonlocal switched
        raw = original_read(root, name, **kwargs)
        if name == "word-reports/catalog.json" and not switched:
            switched = True
            activate(reports, second)
            manager.reload_if_changed()
        return raw

    def acquire():
        acquisitions.append(True)
        return original_acquire()

    monkeypatch.setattr(SafeDirectory, "read", read)
    monkeypatch.setattr(manager, "acquire", acquire)
    try:
        result = search_publications(resolver, "pinneduniquetoken")
        assert len(acquisitions) == 1
        assert len(result["results"]) == 1
        assert result["results"][0]["text"] == "pinneduniquetoken"
        assert manager.summary()["activeSnapshotId"] == second
        assert (
            search_publications(resolver, "newuniquetoken")["results"][0]["text"]
            == "newuniquetoken"
        )
    finally:
        manager.close()
