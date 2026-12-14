"""Wheel attestation is mandatory for deployment acknowledgment, optional for dev."""

import json
import os

import pytest

from research_workbench.build_provenance import read_build_commit


def test_build_commit_absent_in_development(tmp_path):
    assert read_build_commit(tmp_path) is None


def test_installed_wheel_commit_is_read_without_git(tmp_path):
    value = {"format": "research-workbench-build-v1", "sourceCommit": "a" * 40}
    (tmp_path / "_build-provenance.json").write_text(json.dumps(value))
    assert read_build_commit(tmp_path) == "a" * 40


@pytest.mark.parametrize(
    "raw",
    [
        b'{"format":"research-workbench-build-v1","sourceCommit":"bad"}',
        b'{"format":"research-workbench-build-v1","sourceCommit":true}',
        b'{"format":"other","sourceCommit":null}',
        b'{"format":"research-workbench-build-v1","sourceCommit":null,"extra":0}',
        b'{"format":"research-workbench-build-v1","sourceCommit":null,"sourceCommit":null}',
        b'{"format":"research-workbench-build-v1","sourceCommit":NaN}',
        b"x" * 1025,
    ],
)
def test_invalid_wheel_provenance_fails_closed(tmp_path, raw):
    (tmp_path / "_build-provenance.json").write_bytes(raw)
    with pytest.raises((ValueError, OSError)):
        read_build_commit(tmp_path)


@pytest.mark.skipif(os.name != "posix", reason="POSIX no-follow contract")
def test_wheel_provenance_cannot_follow_a_link(tmp_path):
    outside = tmp_path / "outside.json"
    outside.write_text("{}")
    package = tmp_path / "package"
    package.mkdir()
    (package / "_build-provenance.json").symlink_to(outside)
    with pytest.raises((ValueError, OSError)):
        read_build_commit(package)


@pytest.mark.skipif(os.name != "posix", reason="Backend runtime uses POSIX storage locks")
def test_health_reports_the_loaded_backend_wheel_commit(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from research_workbench import app as app_module
    from research_workbench.auth import AuthConfig
    from research_workbench.config import WorkbenchConfig

    origin = "https://workbench.example"
    monkeypatch.setattr(app_module, "BACKEND_SOURCE_COMMIT", "a" * 40)
    application = app_module.create_app(
        config=WorkbenchConfig(origin, tmp_path, minimum_free_bytes=0),
        auth_config=AuthConfig(origin, "offline-client", "s" * 43, bootstrap_github_id=1),
    )
    client = TestClient(application, base_url=origin)
    try:
        response = client.get("/healthz")
        assert response.status_code == 200
        assert response.json()["backendSourceCommit"] == "a" * 40
        assert response.headers["cache-control"] == "no-store"
    finally:
        client.close()
