"""Conversation grouping is persisted without moving historical report sources."""

import pytest
import test_agent_runtime_and_sse as fixtures
from test_agent_runtime_and_sse import (
    ORIGIN,
    OTHER,
    OWNER,
    VIEWER,
    OfflineClient,
    app_for,
    headers,
    reserve,
)

env = fixtures.env
no_network = fixtures.no_network


def client(env, owner=OWNER):
    app, _ = app_for(env, owner=owner)
    return OfflineClient(app, base_url=ORIGIN, headers=headers(env, owner))


def test_move_and_ungroup_persist_and_preserve_messages(env):
    api = client(env)
    sid = env.kb.create_session(OWNER, title="Keep title")
    env.kb.append_message(OWNER, sid, "Keep message", role="user")
    url = f"/api/agent/sessions/{sid}/project"
    body = {"studyId": env.studies[OWNER], "expectedStudyId": None}
    moved = api.patch(url, json=body)
    assert moved.status_code == 200 and moved.json()["studyId"] == env.studies[OWNER]
    assert api.patch(url, json=body).status_code == 200
    reopened = client(env).get(f"/api/agent/sessions/{sid}").json()
    assert reopened["studyId"] == env.studies[OWNER] and reopened["title"] == "Keep title"
    assert reopened["messages"][0]["body"] == "Keep message"
    assert api.patch(url, json={"studyId": None, "expectedStudyId": None}).status_code == 409
    assert (
        api.patch(url, json={"studyId": None, "expectedStudyId": env.studies[OWNER]}).status_code
        == 200
    )
    assert client(env).get(f"/api/agent/sessions/{sid}").json()["studyId"] is None


def test_foreign_target_foreign_session_and_viewer_are_rejected(env):
    sid = env.kb.create_session(OWNER)
    url = f"/api/agent/sessions/{sid}/project"
    assert (
        client(env)
        .patch(url, json={"studyId": env.studies[OTHER], "expectedStudyId": None})
        .status_code
        == 404
    )
    assert (
        client(env, OTHER)
        .patch(url, json={"studyId": env.studies[OTHER], "expectedStudyId": None})
        .status_code
        == 404
    )
    viewer = env.kb.create_session(VIEWER)
    assert (
        client(env, VIEWER)
        .patch(
            f"/api/agent/sessions/{viewer}/project",
            json={"studyId": env.studies[VIEWER], "expectedStudyId": None},
        )
        .status_code
        == 403
    )


def test_reserved_turn_and_archived_session_cannot_move(env):
    sid = env.kb.create_session(OWNER)
    reserve(env, session=sid)
    body = {"studyId": env.studies[OWNER], "expectedStudyId": None}
    assert client(env).patch(f"/api/agent/sessions/{sid}/project", json=body).status_code == 409
    archived = env.kb.create_session(OWNER)
    with env.kb.transaction(OWNER) as db:
        db.execute(
            "UPDATE agent_sessions SET archived_at=? WHERE session_id=?", (env.clock(), archived)
        )
    assert (
        client(env).patch(f"/api/agent/sessions/{archived}/project", json=body).status_code == 409
    )


@pytest.mark.parametrize(
    "body",
    [
        {"studyId": None},
        {"studyId": [], "expectedStudyId": None},
        {"studyId": "", "expectedStudyId": None},
    ],
)
def test_move_requires_strict_target_and_expected_context(env, body):
    sid = env.kb.create_session(OWNER)
    assert client(env).patch(f"/api/agent/sessions/{sid}/project", json=body).status_code == 400
