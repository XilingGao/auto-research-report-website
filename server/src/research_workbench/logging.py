"""Production logs contain event metadata, never interpolated application text."""

import json
import logging
import re
from datetime import datetime, timezone

GITHUB_STAGES = {"token_exchange", "user_fetch", "admin_user_lookup"}
GITHUB_ERROR_KINDS = {
    "proxy_connect_error",
    "tls_error",
    "timeout",
    "connect_error",
    "read_error",
    "protocol_error",
    "http_error",
    "oauth_error",
    "rate_limited",
    "invalid_json",
    "invalid_token_payload",
    "invalid_identity",
    "unknown",
}
GITHUB_OAUTH_ERRORS = {
    "bad_verification_code",
    "incorrect_client_credentials",
    "redirect_uri_mismatch",
    "access_denied",
    "application_suspended",
    "unsupported_grant_type",
    "temporarily_unavailable",
    "slow_down",
    "other",
}


class MetadataOnlyFormatter(logging.Formatter):
    # Unrecognized third-party messages become a generic event. In particular,
    # httpx request URLs, Uvicorn tracebacks and OAuth callback queries are dropped.
    EVENTS = {
        "Agent outbox failed (%s)": "agent_outbox_failed",
        "agent_worker_failed": "agent_worker_failed",
        "cold_retention_failed": "cold_retention_failed",
        "notes_pull_failed": "notes_pull_failed",
        "answer_llm_request": "answer_llm_request",
        "answer_context_assembled": "answer_context_assembled",
        "answer_llm_fallback": "answer_llm_fallback",
        "answer_llm_failure": "answer_llm_failure",
        "systemone_request": "systemone_request",
        "http_transport_event": "http_transport_event",
        "github_unavailable": "github_unavailable",
        "Workbench request failed (%s)": "request_failed",
        "Workbench maintenance failed (%s)": "maintenance_failed",
        "Research worker stopped (%s)": "worker_stopped",
        "Research job %s failed (%s)": "generation_failed",
        "Research PDF unavailable (%s); HTML is available": "pdf_unavailable",
    }
    # Names alone are insufficient: reject arbitrary text even in approved fields.
    SCALAR_VALUES = {
        "stage": {"answer", "answer_context"},
        "selection_mode": {"full", "relevance", "representative"},
        "model": {"deepseek-v4.1-flash", "glm-5.3", "kimi-k2.5", "jev-1.14"},
        "finish_reason": {
            "stop",
            "length",
            "content_filter",
            "tool_calls",
            "function_call",
            "other",
        },
        "error_code": {
            "inotify_emfile",
            "inotify_enfile",
            "control_path_unsafe",
            "control_integrity_failed",
            "invalid_configuration",
            "invalid_request",
            "invalid_response",
            "response_too_large",
            "provider_unavailable",
            "rate_limited",
            "auth_failed",
            "zdr_policy_violation",
            "endpoint_blocked",
            "timeout",
            "missing_api_key",
            "usage_unreconciled",
            "non_go_billing_source",
            "empty_answer",
            "truncated_empty_answer",
        },
    }
    SCALAR_VALUES["error_kind"] = SCALAR_VALUES["error_code"] | {
        "upstream_http_error",
        "connection_error",
        "stream_error",
    }
    COUNTS = {
        "elapsed_ms",
        "input_tokens",
        "output_tokens",
        "reasoning_tokens",
        "input_bytes",
        "selected_segments",
        "total_segments",
        "selection_ms",
        "validation_ms",
    }
    # Ledger call IDs append a numeric call index to the opaque turn UUID.
    IDENTIFIER = re.compile(
        r"(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?::[0-9]{1,19})?\Z"
    )

    def format(self, record):
        event = (
            self.EVENTS.get(record.msg, "runtime_event")
            if isinstance(record.msg, str)
            else "runtime_event"
        )
        stamp = datetime.fromtimestamp(record.created, timezone.utc).isoformat()
        if event == "github_unavailable":
            # This event has its own narrow schema. Never format exception text,
            # record.args, arbitrary extras, URLs or upstream payloads.
            metadata = {
                "diag_id": None,
                "stage": None,
                "error_kind": "unknown",
                "http_status": None,
                "oauth_error": None,
                "attempts": 0,
                "duration_ms": 0,
            }
            diag = getattr(record, "diag_id", None)
            if type(diag) is str and re.fullmatch(r"gh-[0-9a-f]{8}", diag):
                metadata["diag_id"] = diag
            for key, allowed in (("stage", GITHUB_STAGES), ("error_kind", GITHUB_ERROR_KINDS)):
                value = getattr(record, key, None)
                if type(value) is str and value in allowed:
                    metadata[key] = value
            oauth = getattr(record, "oauth_error", None)
            if metadata["stage"] == "token_exchange" and type(oauth) is str:
                metadata["oauth_error"] = oauth if oauth in GITHUB_OAUTH_ERRORS else "other"
            status = getattr(record, "http_status", None)
            if type(status) is int and 100 <= status <= 599:
                metadata["http_status"] = status
            for key, maximum in (("attempts", 2), ("duration_ms", 2**63 - 1)):
                value = getattr(record, key, None)
                if type(value) is int and 0 <= value <= maximum:
                    metadata[key] = value
            return f"{stamp} {record.levelname} {event} {json.dumps(metadata, sort_keys=True)}"
        metadata = {}
        for name, allowed in self.SCALAR_VALUES.items():
            value = getattr(record, name, None)
            if type(value) is str and value in allowed:
                metadata[name] = value
        for name in self.COUNTS:
            value = getattr(record, name, None)
            if type(value) is int and 0 <= value < 2**63:
                metadata[name] = value
        status = getattr(record, "http_status", None)
        if type(status) is int and 100 <= status <= 599:
            metadata["http_status"] = status
        for name in ("turn_id", "call_id"):
            value = getattr(record, name, None)
            if type(value) is str and self.IDENTIFIER.fullmatch(value):
                metadata[name] = value
        suffix = " " + json.dumps(metadata, sort_keys=True) if metadata else ""
        return f"{stamp} {record.levelname} {event}{suffix}"


def log_configuration():
    return {
        "version": 1,
        "disable_existing_loggers": False,
        "formatters": {"metadata": {"()": MetadataOnlyFormatter}},
        "handlers": {
            "metadata": {
                "class": "logging.StreamHandler",
                "formatter": "metadata",
                "stream": "ext://sys.stderr",
            }
        },
        "root": {"handlers": ["metadata"], "level": "INFO"},
        "loggers": {
            name: {"handlers": [], "propagate": True, "level": "INFO"}
            for name in (
                "uvicorn",
                "uvicorn.error",
                "uvicorn.access",
                "httpx",
                "httpcore",
                "py.warnings",
            )
        },
    }
