"""Minimal GitHub web OAuth; tokens are neither persisted nor logged."""

import asyncio
import logging
import secrets
import ssl
from time import monotonic
from urllib.parse import urlencode

import httpx

from ..logging import GITHUB_OAUTH_ERRORS
from .models import GitHubIdentity, github_login, safe_diagnostic_id

logger = logging.getLogger(__name__)


class GitHubUnavailable(RuntimeError):
    def __init__(self, diagnostic_id=None):
        self.diagnostic_id = safe_diagnostic_id(diagnostic_id)
        super().__init__("GitHub identity verification unavailable")


class _Failure(Exception):
    def __init__(self, kind, status=None, oauth_error=None):
        self.kind, self.status, self.oauth_error = kind, status, oauth_error


def _tls_error(error):
    # Inspect exception types, never messages (which may contain proxy credentials).
    seen = set()
    while error is not None and id(error) not in seen:
        seen.add(id(error))
        if isinstance(error, ssl.SSLError):
            return True
        error = error.__cause__ or error.__context__
    return False


def _error_kind(error):
    if isinstance(error, httpx.ProxyError):
        return "proxy_connect_error"
    if _tls_error(error):
        return "tls_error"
    if isinstance(error, (httpx.TimeoutException, TimeoutError)):
        return "timeout"
    if isinstance(error, httpx.ConnectError):
        return "connect_error"
    if isinstance(error, httpx.ReadError):
        return "read_error"
    if isinstance(error, httpx.ProtocolError):
        return "protocol_error"
    return "unknown"


class GitHubClient:
    def __init__(self, config, *, transport=None, sleep=asyncio.sleep, total_timeout=20):
        self.config = config
        self.transport = transport
        self.sleep = sleep
        # One wall-clock budget for BOTH OAuth steps, including backoff and retries.
        if not 0 < total_timeout <= 20:
            raise ValueError("invalid GitHub time budget")
        self.total_timeout = total_timeout

    def authorization_url(self, state, challenge):
        return "https://github.com/login/oauth/authorize?" + urlencode(
            {
                "client_id": self.config.github_client_id,
                "redirect_uri": self.config.callback_url,
                "scope": "",  # Public identity only; no repository or email scope.
                "state": state,
                "code_challenge": challenge,
                "code_challenge_method": "S256",
                "prompt": "select_account",
            }
        )

    def _client(self):
        return httpx.AsyncClient(
            transport=self.transport,
            timeout=min(8, self.total_timeout),
            follow_redirects=False,
            headers={"Accept": "application/vnd.github+json", "User-Agent": "research-workbench"},
        )

    @staticmethod
    def _identity(payload):
        if not isinstance(payload, dict) or payload.get("type") != "User":
            raise ValueError("invalid GitHub identity")
        return GitHubIdentity(payload.get("id"), payload.get("login"))

    @staticmethod
    def _unavailable(stage, attempts, started, error):
        diagnostic_id = "gh-" + secrets.token_hex(4)
        metadata = {
            "diag_id": diagnostic_id,
            "stage": stage,
            "error_kind": error.kind if isinstance(error, _Failure) else _error_kind(error),
            "http_status": error.status if isinstance(error, _Failure) else None,
            "oauth_error": error.oauth_error if isinstance(error, _Failure) else None,
            "attempts": attempts,
            "duration_ms": int(max(0, monotonic() - started) * 1000),
        }
        logger.warning("github_unavailable", extra=metadata)
        raise GitHubUnavailable(diagnostic_id) from None

    async def _request(self, client, stage, progress, method, url, **kwargs):
        for attempt in (1, 2):
            progress[0] = attempt
            try:
                result = await client.request(method, url, **kwargs)
            except httpx.HTTPError as error:
                if stage == "token_exchange":
                    # httpcore maps ConnectError/ConnectTimeout only around socket/TLS
                    # establishment, before the OAuth POST. ProxyError has no such
                    # public guarantee; conservatively NEVER replay it or any read,
                    # write, pool, or protocol failure, even when a proxy is used.
                    retryable = isinstance(
                        error, (httpx.ConnectError, httpx.ConnectTimeout)
                    ) and not _tls_error(error)
                else:
                    retryable = isinstance(
                        error,
                        (
                            httpx.ProxyError,
                            httpx.ConnectError,
                            httpx.ConnectTimeout,
                            httpx.ReadTimeout,
                            httpx.RemoteProtocolError,
                        ),
                    )
                if not retryable or attempt == 2:
                    raise
            else:
                if result.is_success:
                    return result
                if (
                    stage == "token_exchange"
                    or result.status_code not in {502, 503, 504}
                    or attempt == 2
                ):
                    oauth = None
                    if stage == "token_exchange":
                        try:
                            payload = result.json()
                        except (ValueError, TypeError):
                            payload = None
                        if isinstance(payload, dict) and "error" in payload:
                            value = payload["error"]
                            oauth = (
                                value
                                if isinstance(value, str) and value in GITHUB_OAUTH_ERRORS
                                else "other"
                            )
                    kind = (
                        "rate_limited"
                        if result.status_code == 429
                        else "oauth_error"
                        if oauth
                        else "http_error"
                    )
                    raise _Failure(kind, result.status_code, oauth)
                await result.aclose()
            await self.sleep(0.2 + secrets.randbelow(301) / 1000)

    @staticmethod
    def _payload(result):
        try:
            return result.json()
        except (ValueError, TypeError):
            raise _Failure("invalid_json", result.status_code) from None

    async def identity_from_code(self, code, verifier):
        stage, progress, started = "token_exchange", [0], monotonic()
        try:
            async with asyncio.timeout(self.total_timeout), self._client() as client:
                result = await self._request(
                    client,
                    stage,
                    progress,
                    "POST",
                    "https://github.com/login/oauth/access_token",
                    headers={"Accept": "application/json"},
                    data={
                        "client_id": self.config.github_client_id,
                        "client_secret": self.config.github_client_secret,
                        "code": code,
                        "redirect_uri": self.config.callback_url,
                        "code_verifier": verifier,
                    },
                )
                payload = self._payload(result)
                if isinstance(payload, dict) and "error" in payload:
                    value = payload["error"]
                    safe = (
                        value
                        if isinstance(value, str) and value in GITHUB_OAUTH_ERRORS
                        else "other"
                    )
                    raise _Failure("oauth_error", result.status_code, safe)
                token = payload.get("access_token") if isinstance(payload, dict) else None
                if (
                    not isinstance(token, str)
                    or not 1 <= len(token) <= 4096
                    or not token.isascii()
                    or any(ord(c) < 33 or ord(c) == 127 for c in token)
                ):
                    raise _Failure("invalid_token_payload", result.status_code)
                # Identity is always re-read; hints/cached names never identify a member.
                stage, progress, started = "user_fetch", [0], monotonic()
                result = await self._request(
                    client,
                    stage,
                    progress,
                    "GET",
                    "https://api.github.com/user",
                    headers={"Authorization": "Bearer " + token},
                )
                payload = self._payload(result)
                try:
                    return self._identity(payload)
                except (ValueError, TypeError):
                    raise _Failure("invalid_identity", result.status_code) from None
        except (_Failure, httpx.HTTPError, ValueError, TypeError, TimeoutError) as error:
            self._unavailable(stage, progress[0], started, error)

    async def resolve_identity(self, login):
        started, attempts, status = monotonic(), 0, None
        try:
            login = github_login(login)
            async with asyncio.timeout(self.total_timeout), self._client() as client:
                attempts = 1
                result = await client.get("https://api.github.com/users/" + login)
                status = result.status_code
                if not result.is_success:
                    raise _Failure("rate_limited" if status == 429 else "http_error", status)
                payload = self._payload(result)
                return self._identity(payload)
        except (ValueError, TypeError):
            self._unavailable(
                "admin_user_lookup", attempts, started, _Failure("invalid_identity", status)
            )
        except (_Failure, httpx.HTTPError, TimeoutError) as error:
            self._unavailable("admin_user_lookup", attempts, started, error)
