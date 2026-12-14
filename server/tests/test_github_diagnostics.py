"""OAuth diagnostics/retry contract, including the real production log formatter."""

import asyncio
import json
import logging
import re
import ssl
from time import monotonic

import httpx
import pytest
import test_workbench_auth as auth_fixture

from research_workbench.auth import (
    AuthConfig,
    AuthStore,
    GitHubClient,
    GitHubIdentity,
    GitHubUnavailable,
)
from research_workbench.auth.models import AuthNotice
from research_workbench.auth.security import fingerprint
from research_workbench.logging import GITHUB_OAUTH_ERRORS, MetadataOnlyFormatter

CANARY = "PRIVATE-code-state-verifier-client_secret-access_token-Cookie-PII"
CONFIG = AuthConfig("https://workbench.example.test", "client", CANARY, bootstrap_github_id=101)
USER = {"id": 201, "login": "actual-user", "type": "User"}
TOKEN = {"access_token": CANARY}
KEYS = {"diag_id", "stage", "error_kind", "http_status", "oauth_error", "attempts", "duration_ms"}


@pytest.fixture
def auth_site(tmp_path):
    return auth_fixture.setup.__wrapped__(tmp_path)


def run(provider):
    return asyncio.run(provider.identity_from_code(CANARY, CANARY))


def provider_for(stage, outcomes, *, sleep=None, **kwargs):
    calls, waits = [], []
    sequence = iter(outcomes)

    async def pause(delay):
        waits.append(delay)
        if sleep:
            await sleep(delay)

    async def transport(request):
        target = "token_exchange" if request.method == "POST" else "user_fetch"
        calls.append(target)
        if target == stage:
            result = next(sequence)
            if isinstance(result, BaseException):
                raise result
            if callable(result):
                return await result()
            return result
        return httpx.Response(200, json=TOKEN if target == "token_exchange" else USER)

    return (
        GitHubClient(CONFIG, transport=httpx.MockTransport(transport), sleep=pause, **kwargs),
        calls,
        waits,
    )


def failure(provider, caplog, stage, kind, attempts, status=None, oauth=None):
    caplog.clear()
    with caplog.at_level(logging.WARNING, logger="research_workbench.auth.github"):
        with pytest.raises(GitHubUnavailable) as caught:
            run(provider)
    records = [r for r in caplog.records if r.name == "research_workbench.auth.github"]
    assert len(records) == 1
    record = records[0]
    assert record.msg == "github_unavailable" and record.args == () and not record.exc_info
    assert re.fullmatch(r"gh-[0-9a-f]{8}", caught.value.diagnostic_id)
    assert record.diag_id == caught.value.diagnostic_id
    assert (record.stage, record.error_kind, record.attempts) == (stage, kind, attempts)
    assert record.http_status == status and record.oauth_error == oauth
    assert type(record.duration_ms) is int and record.duration_ms >= 0
    rendered = MetadataOnlyFormatter().format(record)
    metadata = json.loads(rendered.split("github_unavailable ", 1)[1])
    assert set(metadata) == KEYS
    for key in KEYS:
        assert metadata[key] == getattr(record, key)
    assert CANARY not in rendered + str(caught.value) + record.getMessage()
    assert "error_description" not in rendered and "https://" not in rendered
    return metadata


@pytest.mark.parametrize(
    "error_type,kind",
    [
        (httpx.ProxyError, "proxy_connect_error"),
        (httpx.ConnectError, "connect_error"),
        (httpx.ConnectTimeout, "timeout"),
        (httpx.ReadTimeout, "timeout"),
        (httpx.RemoteProtocolError, "protocol_error"),
    ],
)
@pytest.mark.parametrize("recover", [True, False])
def test_user_transient_transport_has_one_bounded_retry(caplog, error_type, kind, recover):
    second = httpx.Response(200, json=USER) if recover else error_type(CANARY)
    provider, calls, waits = provider_for("user_fetch", [error_type(CANARY), second])
    if recover:
        assert run(provider) == GitHubIdentity(201, "actual-user")
    else:
        failure(provider, caplog, "user_fetch", kind, 2)
    assert calls == ["token_exchange", "user_fetch", "user_fetch"]
    assert len(waits) == 1 and 0.2 <= waits[0] <= 0.5


@pytest.mark.parametrize("status", [502, 503, 504])
@pytest.mark.parametrize("recover", [True, False])
def test_user_transient_http_has_one_retry(caplog, status, recover):
    second = httpx.Response(200, json=USER) if recover else httpx.Response(status, text=CANARY)
    provider, calls, waits = provider_for(
        "user_fetch", [httpx.Response(status, text=CANARY), second]
    )
    if recover:
        assert run(provider).github_id == 201
    else:
        failure(provider, caplog, "user_fetch", "http_error", 2, status)
    assert calls == ["token_exchange", "user_fetch", "user_fetch"] and len(waits) == 1


@pytest.mark.parametrize("stage", ["token_exchange", "user_fetch"])
@pytest.mark.parametrize("status", [301, 307, 401, 403, 404, 422, 429, 500, 501])
def test_denials_and_redirects_are_never_retried(caplog, stage, status):
    provider, calls, waits = provider_for(
        stage,
        [httpx.Response(status, text=CANARY, headers={"Location": "https://evil.test/" + CANARY})],
    )
    failure(provider, caplog, stage, "rate_limited" if status == 429 else "http_error", 1, status)
    assert calls.count(stage) == 1 and waits == []


@pytest.mark.parametrize("status", [502, 503, 504])
def test_token_http_5xx_never_replays_code(caplog, status):
    provider, calls, waits = provider_for("token_exchange", [httpx.Response(status, text=CANARY)])
    failure(provider, caplog, "token_exchange", "http_error", 1, status)
    assert calls == ["token_exchange"] and not waits


@pytest.mark.parametrize(
    "error_type",
    [
        httpx.ProxyError,
        httpx.ReadTimeout,
        httpx.ReadError,
        httpx.WriteError,
        httpx.WriteTimeout,
        httpx.RemoteProtocolError,
        httpx.LocalProtocolError,
        httpx.PoolTimeout,
    ],
)
def test_post_ambiguous_failures_never_replay_code(caplog, error_type):
    provider, calls, waits = provider_for(
        "token_exchange", [error_type("https://user:" + CANARY + "@proxy.test/?code=" + CANARY)]
    )
    expected = {
        httpx.ProxyError: "proxy_connect_error",
        httpx.ReadTimeout: "timeout",
        httpx.ReadError: "read_error",
        httpx.WriteError: "unknown",
        httpx.WriteTimeout: "timeout",
        httpx.RemoteProtocolError: "protocol_error",
        httpx.LocalProtocolError: "protocol_error",
        httpx.PoolTimeout: "timeout",
    }[error_type]
    failure(provider, caplog, "token_exchange", expected, 1)
    assert calls == ["token_exchange"] and not waits


@pytest.mark.parametrize("error_type", [httpx.ConnectError, httpx.ConnectTimeout])
@pytest.mark.parametrize("recover", [True, False])
def test_post_retries_only_pre_send_connection_errors(caplog, error_type, recover):
    second = httpx.Response(200, json=TOKEN) if recover else error_type(CANARY)
    provider, calls, waits = provider_for("token_exchange", [error_type(CANARY), second])
    if recover:
        assert run(provider).github_id == 201
        assert calls == ["token_exchange", "token_exchange", "user_fetch"]
    else:
        failure(
            provider,
            caplog,
            "token_exchange",
            "timeout" if error_type is httpx.ConnectTimeout else "connect_error",
            2,
        )
        assert calls == ["token_exchange", "token_exchange"]
    assert len(waits) == 1


def test_tls_cert_failure_is_typed_and_never_relaxed_or_retried_for_post(caplog):
    error = httpx.ConnectError(CANARY)
    error.__cause__ = ssl.SSLCertVerificationError(CANARY)
    provider, calls, waits = provider_for("token_exchange", [error])
    failure(provider, caplog, "token_exchange", "tls_error", 1)
    assert calls == ["token_exchange"] and not waits
    with pytest.raises(ValueError):
        GitHubClient(CONFIG, total_timeout=21)

    async def probe():
        async with GitHubClient(CONFIG)._client() as client:
            assert not client.follow_redirects
            assert client._transport._pool._ssl_context.verify_mode == ssl.CERT_REQUIRED
            assert client._transport._pool._ssl_context.check_hostname
            assert client.timeout.connect == 8

    asyncio.run(probe())


@pytest.mark.parametrize("stage", ["token_exchange", "user_fetch"])
@pytest.mark.parametrize(
    "error_type,kind",
    [
        (httpx.ReadError, "read_error"),
        (httpx.WriteError, "unknown"),
        (httpx.WriteTimeout, "timeout"),
        (httpx.LocalProtocolError, "protocol_error"),
        (httpx.PoolTimeout, "timeout"),
    ],
)
def test_non_retryable_transport_errors(caplog, stage, error_type, kind):
    provider, calls, waits = provider_for(stage, [error_type(CANARY)])
    failure(provider, caplog, stage, kind, 1)
    assert calls.count(stage) == 1 and not waits


@pytest.mark.parametrize("status", [200, 400])
@pytest.mark.parametrize("oauth", sorted(GITHUB_OAUTH_ERRORS) + [CANARY, ["not-a-string"], None])
def test_oauth_json_errors_whitelisted_even_at_200_and_never_retried(caplog, status, oauth):
    provider, calls, waits = provider_for(
        "token_exchange",
        [
            httpx.Response(
                status, json={"error": oauth, "error_description": CANARY, "access_token": CANARY}
            )
        ],
    )
    expected = oauth if isinstance(oauth, str) and oauth in GITHUB_OAUTH_ERRORS else "other"
    failure(provider, caplog, "token_exchange", "oauth_error", 1, status, expected)
    assert calls == ["token_exchange"] and not waits


@pytest.mark.parametrize("stage", ["token_exchange", "user_fetch"])
def test_invalid_json_is_not_retried(caplog, stage):
    provider, calls, waits = provider_for(stage, [httpx.Response(200, text=CANARY)])
    failure(provider, caplog, stage, "invalid_json", 1, 200)
    assert calls.count(stage) == 1 and not waits


@pytest.mark.parametrize(
    "payload",
    [
        None,
        [],
        {},
        {"access_token": None},
        {"access_token": 1},
        {"access_token": ""},
        {"access_token": "x" * 4097},
        {"access_token": "a b"},
        {"access_token": "a\r\nb"},
        {"access_token": "é"},
        {"access_token": "\x00"},
        {"access_token": "\x7f"},
    ],
)
def test_invalid_tokens_are_not_retried(caplog, payload):
    provider, calls, waits = provider_for(
        "token_exchange", [httpx.Response(200, content=json.dumps(payload))]
    )
    failure(provider, caplog, "token_exchange", "invalid_token_payload", 1, 200)
    assert calls == ["token_exchange"] and not waits


@pytest.mark.parametrize(
    "payload",
    [
        None,
        [],
        {},
        {"id": 1, "login": "bot", "type": "Bot"},
        {**USER, "id": True},
        {**USER, "id": 0},
        {**USER, "id": 2**63},
        {**USER, "login": CANARY + "@example.test"},
        {**USER, "login": None},
    ],
)
def test_invalid_identity_is_not_retried(caplog, payload):
    provider, calls, waits = provider_for(
        "user_fetch", [httpx.Response(200, content=json.dumps(payload))]
    )
    failure(provider, caplog, "user_fetch", "invalid_identity", 1, 200)
    assert calls == ["token_exchange", "user_fetch"] and not waits


def test_wall_clock_budget_covers_both_stages_and_backoff(caplog):
    async def slow_response():
        await asyncio.sleep(0.03)
        return httpx.Response(200, json=TOKEN)

    provider, calls, waits = provider_for("token_exchange", [slow_response], total_timeout=0.01)
    started = monotonic()
    failure(provider, caplog, "token_exchange", "timeout", 1)
    assert monotonic() - started < 0.5 and calls == ["token_exchange"] and not waits

    async def slow_backoff(_):
        await asyncio.sleep(0.1)

    provider, calls, waits = provider_for(
        "user_fetch", [httpx.ReadTimeout(CANARY)], sleep=slow_backoff, total_timeout=0.01
    )
    failure(provider, caplog, "user_fetch", "timeout", 1)
    assert calls == ["token_exchange", "user_fetch"] and len(waits) == 1

    async def token_response():
        await asyncio.sleep(0.03)
        return httpx.Response(200, json=TOKEN)

    async def user_response():
        await asyncio.sleep(0.03)
        return httpx.Response(200, json=USER)

    calls = []

    async def transport(request):
        calls.append(request.method)
        return await (token_response() if request.method == "POST" else user_response())

    provider = GitHubClient(CONFIG, transport=httpx.MockTransport(transport), total_timeout=0.05)
    failure(provider, caplog, "user_fetch", "timeout", 1)
    assert calls == ["POST", "GET"]


@pytest.mark.parametrize(
    "payload,status,kind",
    [
        (USER, 403, "http_error"),
        ({}, 200, "invalid_identity"),
        (None, 200, "invalid_identity"),
    ],
)
def test_admin_lookup_contract_and_safe_stage(caplog, payload, status, kind):
    calls = []

    def transport(request):
        calls.append(request)
        return httpx.Response(status, content=json.dumps(payload))

    client = GitHubClient(CONFIG, transport=httpx.MockTransport(transport))
    with caplog.at_level(logging.WARNING), pytest.raises(GitHubUnavailable):
        asyncio.run(client.resolve_identity("alice"))
    record = caplog.records[-1]
    assert (
        record.stage == "admin_user_lookup" and record.error_kind == kind and record.attempts == 1
    )
    assert CANARY not in MetadataOnlyFormatter().format(record)
    assert len(calls) == 1 and "authorization" not in calls[0].headers


def test_production_formatter_drops_all_untrusted_fields_and_exception_text():
    record = logging.LogRecord(
        "github", logging.WARNING, "", 1, "github_unavailable", (CANARY,), None
    )
    record.__dict__.update(
        diag_id=CANARY,
        stage=CANARY,
        error_kind=CANARY,
        oauth_error=CANARY,
        http_status=True,
        attempts=CANARY,
        duration_ms=CANARY,
        code=CANARY,
        state=CANARY,
        code_verifier=CANARY,
        client_secret=CANARY,
        access_token=CANARY,
        Cookie=CANARY,
        url="https://proxy/?code=" + CANARY,
        error_description=CANARY,
        exc_info=(ValueError, ValueError(CANARY), None),
        stack_info=CANARY,
    )
    output = MetadataOnlyFormatter().format(record)
    assert CANARY not in output and "https://" not in output
    data = json.loads(output.split("github_unavailable ", 1)[1])
    assert set(data) == KEYS and data["diag_id"] is None
    assert data["oauth_error"] is None and data["http_status"] is None
    record.stage, record.oauth_error = "token_exchange", CANARY
    assert '"oauth_error": "other"' in MetadataOnlyFormatter().format(record)
    record.stage = "user_fetch"
    assert '"oauth_error": null' in MetadataOnlyFormatter().format(record)


@pytest.mark.parametrize("path", ["/api/session", "/auth/session"])
def test_diagnostic_reaches_one_use_session_notice_unchanged_contract(auth_site, path):
    service, _, store, _, factory, _ = auth_site
    provider, calls, _ = provider_for("token_exchange", [httpx.ReadTimeout(CANARY)])
    service.github = provider
    client = factory()
    state = auth_fixture.start(client)
    callback = client.get("/auth/github/callback", params={"state": state, "code": CANARY})
    assert callback.status_code == 303
    response = client.get(path)
    detail = response.json()["detail"]
    assert response.status_code == 503
    assert detail["code"] == "github_unavailable"
    assert detail["message"] == "GitHub 登录暂不可用，请稍后重试。"
    assert re.fullmatch(r"gh-[0-9a-f]{8}", detail["diagnosticId"])
    assert set(detail) == {"code", "message", "diagnosticId"}
    assert "no-store" in response.headers["cache-control"]
    assert CANARY not in response.text + str(response.headers)
    assert client.get(path).status_code == 401
    with store.connection() as connection:
        assert not connection.execute("SELECT * FROM wb_auth_notices").fetchall()
    assert calls == ["token_exchange"]


def test_notice_schema_and_old_read_write_remain_rollback_compatible(tmp_path):
    store = AuthStore(tmp_path / "auth.sqlite", clock=lambda: 100)
    store.initialize()
    with store.connection() as connection:
        schema = connection.execute(
            "SELECT type,name,sql FROM sqlite_master ORDER BY name"
        ).fetchall()
        # Exact previous-release SQL (including its four-value positional INSERT).
        connection.execute(
            "INSERT INTO wb_auth_notices VALUES (?,?,?,?)",
            (fingerprint("old"), "github_unavailable", None, 200),
        )
        connection.execute(
            "INSERT INTO wb_auth_notices VALUES (?,?,?,?)",
            (fingerprint("old-admission"), "member_not_allowed", "alice", 200),
        )
    store.initialize()
    assert store.consume_notice("old") == AuthNotice("github_unavailable")
    assert store.consume_notice("old-admission") == AuthNotice(
        "member_not_allowed", github_login="alice"
    )
    token = store.notice("github_unavailable", None, 100, diagnostic_id="gh-1234abcd")
    with store.connection() as connection:
        assert (
            connection.execute("SELECT type,name,sql FROM sqlite_master ORDER BY name").fetchall()
            == schema
        )
        old_read = connection.execute(
            "SELECT code,github_login FROM wb_auth_notices WHERE token_hash=? AND expires_at>?",
            (fingerprint(token), 100),
        ).fetchone()
        assert old_read == ("github_unavailable", "gh-1234abcd")
        connection.execute(
            "INSERT INTO wb_auth_notices VALUES (?,?,?,?)",
            (fingerprint("rollback"), "oauth_failed", None, 200),
        )
    assert store.consume_notice(token) == AuthNotice(
        "github_unavailable", diagnostic_id="gh-1234abcd"
    )
    assert store.consume_notice(token) is None
    assert store.consume_notice("rollback") == AuthNotice("oauth_failed")


@pytest.mark.parametrize("value", [CANARY, "gh-1234abcd\n", "x", 123, None])
def test_invalid_diagnostic_never_persisted_or_returned(tmp_path, value):
    store = AuthStore(tmp_path / "auth.sqlite", clock=lambda: 100)
    store.initialize()
    token = store.notice("github_unavailable", CANARY, 100, diagnostic_id=value)
    with store.connection() as connection:
        assert connection.execute("SELECT github_login FROM wb_auth_notices").fetchone() == (None,)
    assert store.consume_notice(token) == AuthNotice("github_unavailable")
    assert GitHubUnavailable(value).diagnostic_id is None
