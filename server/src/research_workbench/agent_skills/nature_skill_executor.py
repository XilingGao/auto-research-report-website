"""Metered Nature stages over the existing OpenCode Go transport.

Each attempt reserves a content-free Track 2 turn, without adding fake chat
messages. Member/site reservations and authoritative Go receipts use the same
ledger primitives as ordinary answers. All database work stays in worker threads.
"""

import asyncio
import hashlib
import json
import os
import random
from dataclasses import replace
from time import monotonic

from ..agent_runtime.answer_llm import (
    ZDR_BASE_URLS,
    ZDR_MODELS,
    AnswerLLMError,
    OpenAICompatibleAnswerLLMClient,
)
from ..agent_runtime.sse import AgentRuntimeError
from .nature_skill_prompts import build_prompt, normalize_output
from .output_verification import LIMIT, verify
from .workflow_runner import BillingUnknownError, StageExecutionError, StageResult


class NatureSkillExecutor:
    billable = True
    manages_admission = True

    def __init__(self, store, config, *, client_factory=OpenAICompatibleAnswerLLMClient):
        self.verification = os.getenv("WORKBENCH_STAGE_VERIFICATION") == "1"
        self.store, self.config, self.client_factory = store, config, client_factory

    def _prepare(self, stage, encoded, config):
        store, ledger = self.store, self.store.ledger
        session = store.model_context(stage.identity, stage.lease, stage.stage, stage.attempt)
        key = store.model_call_key(
            stage.identity.owner,
            stage.runId,
            stage.workflowVersion,
            stage.stage.stageKey,
            stage.attempt,
        )
        turn = "nature-skill:" + key
        tokens = len(encoded) + 1024 + config.max_tokens
        cost = max(config.max_cost_nusd, tokens * 10_000)
        ledger.control_call(
            store.control.reserve_agent_turn,
            stage.identity.owner,
            session,
            turn_id=turn,
            idempotency_digest=key,
            request_digest=hashlib.sha256(encoded).hexdigest(),
            authz_version=stage.identity.epoch,
            reserved_tokens=tokens,
            reserved_cost_nusd=cost,
            price_version="opencode-go-list-cost-v1",
        )
        return self._physical(turn, 1, config, tokens, cost)

    def _physical(self, turn, index, config, tokens, cost):
        store, ledger = self.store, self.store.ledger
        try:
            call = ledger.prepare_call(
                turn,
                index,
                provider="opencode",
                model_id=config.model,
                canonical_id="moonshotai/kimi-k2.5"
                if config.model == "kimi-k2.5"
                else "opencode/" + config.model,
                site_tokens=tokens,
                site_cost_nusd=cost,
            )
        except Exception:
            # No HTTP is possible before this method returns. Release only this
            # attempt's still-unstarted reservation; never an earlier paid call.
            if index == 1:
                ledger.control_call(store.control.release_unstarted_turn, turn)
            raise
        if not call["created"]:
            raise BillingUnknownError()
        return call | {"verification": self.verification}

    def _settle(self, stage, call, receipt, *, not_sent, previous_receipts=()):
        ledger = self.store.ledger
        cost = None
        if call is not None:
            known = receipt is not None and all(
                getattr(receipt, name, None) is not None
                for name in ("input_tokens", "output_tokens", "cost_nusd")
            )
            if known:
                ledger.complete_call(
                    call["call_id"],
                    input_tokens=receipt.input_tokens,
                    output_tokens=receipt.output_tokens,
                    cached_tokens=receipt.cached_tokens,
                    cost_nusd=receipt.cost_nusd,
                )
                cost = receipt.cost_nusd
            elif not_sent:
                ledger.mark_call_provably_unsent(call["call_id"], finish_nature=True)
                cost = 0
            ledger.settle_turn_if_reconciled(call["turn_id"])
            # The HTTP producer is now closed. Release concurrency only; unknown
            # member/site financial reservations remain fully held for audit.
            with self.store.control.transaction() as db:
                db.execute(
                    "INSERT OR IGNORE INTO wb_runtime_meta(key,value) VALUES(?,'true')",
                    ("agent_execution_finished:" + call["turn_id"],),
                )
        elif not_sent:
            cost = 0
        try:
            self.store.record_model_billing(
                stage.identity,
                stage.lease,
                stage.stage,
                stage.attempt,
                cost=cost,
                not_sent=not_sent and cost == 0,
                previous_receipts=previous_receipts,
            )
        except Exception:
            # The control transaction committed. finish_stage rechecks its totals
            # under the fence and persists the output and private charge together.
            if not self.verification or not_sent or cost is None:
                raise
        return cost

    async def __call__(self, stage):
        start = monotonic()
        try:
            return await self._execute(stage, start)
        except (BillingUnknownError, StageExecutionError) as exc:
            if not self.verification or getattr(exc, "verification", None):
                raise
            unknown = isinstance(exc, BillingUnknownError) or exc.billing_unknown
            code = "billing_unknown" if unknown else exc.code
            _, diag = verify(stage, "", (), finish=code, elapsed=int((monotonic() - start) * 1000))
            raise StageExecutionError(
                code,
                billing_unknown=unknown,
                cost_units=getattr(exc, "cost_units", None),
                verification=diag,
            ) from None

    async def _execute(self, stage, start):
        call, receipt, sent, send_error = None, None, False, None
        previous_receipts = ()
        if self.config.base_url not in ZDR_BASE_URLS or self.config.model not in ZDR_MODELS:
            raise StageExecutionError("stage_admission_denied", cost_units=0)
        context = build_prompt(stage)
        remaining = (stage.deadline - monotonic()) if stage.deadline else stage.stage.timeoutSeconds
        if remaining <= 0:
            raise StageExecutionError("stage_timeout", partial=True, cost_units=0)
        # Keep all credential, endpoint and strict-ZDR choices unchanged. Allow
        # time for ledger/output persistence inside the runner's absolute budget.
        config = replace(
            self.config,
            timeout_s=remaining * 0.94,
            max_tokens=stage.stage.max_output_tokens,
            accept_json_completion=True,
        )
        client = self.client_factory(config)
        truncated = False
        pieces, chars = [], 0
        network = 1
        digest = None

        async def worker(operation, *args):
            task = asyncio.create_task(asyncio.to_thread(operation, *args))
            try:
                return await asyncio.shield(task)
            except asyncio.CancelledError:
                await task
                raise

        async def prepare():
            nonlocal call, send_error, sent, digest
            encoded = json.dumps(
                client.payload(context.messages), ensure_ascii=False, separators=(",", ":")
            ).encode()
            if len(encoded) + config.max_tokens + 1024 > config.context_window_tokens:
                raise AnswerLLMError("invalid_request", delivery_state="not_sent")
            # Shield the short, synchronous reservation: if cancelled while its
            # thread is running, obtain its identity before releasing it below.
            if network == 1:
                digest = hashlib.sha256(encoded).digest()
                prepare_call = asyncio.to_thread(self._prepare, stage, encoded, config)
            else:
                if digest != hashlib.sha256(encoded).digest():
                    raise AnswerLLMError("invalid_request", delivery_state="not_sent")
                tokens = len(encoded) + 1024 + config.max_tokens
                prepare_call = asyncio.to_thread(
                    self._physical,
                    call["turn_id"],
                    network,
                    config,
                    tokens,
                    max(config.max_cost_nusd, tokens * 10_000),
                )
            task = asyncio.create_task(prepare_call)
            try:
                call = await asyncio.shield(task)
            except asyncio.CancelledError:
                call = await task
                raise
            except Exception as error:
                send_error = error
                raise
            try:
                await worker(self.store.ledger.mark_call_sent_unknown, call["call_id"])

                def admit():
                    nonlocal previous_receipts
                    previous_receipts = self.store.admit_model_request(
                        stage.identity,
                        stage.lease,
                        stage.stage,
                        stage.attempt,
                        call,
                        context.materials,
                    )

                await worker(admit)
                if stage.deadline and monotonic() >= stage.deadline:
                    raise TimeoutError
                sent = True
            except Exception as error:
                send_error = error
                raise

        cost = None

        def settle(*, not_sent):
            try:
                return self._settle(
                    stage, call, receipt, not_sent=not_sent, previous_receipts=previous_receipts
                )
            except Exception:
                if not self.verification or not_sent or call is None:
                    raise
                # An interrupted control writer cannot establish payment.
                return None

        try:
            while True:
                try:
                    async with client:
                        async for chunk in client.stream(
                            context.messages, before_send=prepare, call_id=None, turn_id=None
                        ):
                            truncated |= getattr(chunk, "finish_reason", None) == "length"
                            if chunk.done:
                                receipt = chunk
                            if chunk.text and chars < LIMIT:
                                pieces.append(chunk.text[: LIMIT - chars])
                            chars += len(chunk.text)
                    break
                except AnswerLLMError as exc:
                    if not (
                        self.verification
                        and sent
                        and network == 1
                        and exc.provably_unsent
                        and not chars
                        and not receipt
                        and not any(
                            getattr(exc.usage, key, None) is not None
                            for key in ("input_tokens", "output_tokens", "cost_nusd")
                        )
                        and (not stage.deadline or stage.deadline - monotonic() > 0.5)
                    ):
                        raise
                    # Producer closed. Release the site intent, retain the same member
                    # reservation across backoff. Recheck all gates in prepare/admit.
                    sent = False
                    await worker(self.store.ledger.mark_call_provably_unsent, call["call_id"])
                    await worker(
                        lambda: self.store.record_model_billing(
                            stage.identity,
                            stage.lease,
                            stage.stage,
                            stage.attempt,
                            cost=0,
                            not_sent=True,
                            previous_receipts=previous_receipts,
                            interim=True,
                        )
                    )
                    await asyncio.sleep(0.3 + random.uniform(0, 0.05))
                    if stage.deadline and monotonic() >= stage.deadline:
                        raise
                    network = 2
                    client = self.client_factory(config)
        except asyncio.CancelledError:
            await client.aclose()
            await asyncio.to_thread(settle, not_sent=not sent)
            raise
        except AnswerLLMError as error:
            receipt = error.usage or receipt
            # Before the callback returns there cannot be an HTTP dispatch.
            # The shared transport's generic deadline category is conservative;
            # this adapter also knows whether its own admission ever finished.
            not_sent = (
                not sent
                or (
                    error.delivery_state == "not_sent"
                    and not chars
                    and not any(
                        getattr(receipt, key, None) is not None
                        for key in ("input_tokens", "output_tokens", "cost_nusd")
                    )
                )
            ) and not isinstance(send_error, BillingUnknownError)
            cost = await asyncio.to_thread(settle, not_sent=not_sent)
            if self.verification and not send_error:
                code = (
                    "billing_unknown"
                    if cost is None
                    else "output_length"
                    if truncated or getattr(receipt, "finish_reason", None) == "length"
                    else "transport_limit"
                    if error.code == "response_too_large"
                    else "provider_error"
                )
                draft, diag = verify(
                    stage,
                    "".join(pieces),
                    context.materials,
                    finish=code,
                    chars=chars,
                    elapsed=int((monotonic() - start) * 1000),
                )
                raise StageExecutionError(
                    code,
                    cost_units=cost,
                    billing_unknown=cost is None,
                    verification=diag,
                    draft=draft,
                ) from None
            if truncated or getattr(receipt, "finish_reason", None) == "length":
                raise StageExecutionError(
                    "stage_output_truncated", cost_units=cost, billing_unknown=cost is None
                ) from None
            if cost is None:
                if error.code == "timeout":
                    raise StageExecutionError(
                        "stage_timeout", partial=True, billing_unknown=True
                    ) from None
                raise BillingUnknownError() from None
            code = (
                "stage_timeout"
                if error.code == "timeout"
                else (
                    "quota_exceeded"
                    if isinstance(send_error, AgentRuntimeError)
                    and send_error.code in {"quota_exceeded", "site_budget_exhausted"}
                    else "stage_admission_denied"
                    if send_error
                    else "stage_execution_failed"
                )
            )
            raise StageExecutionError(
                code, partial=code == "stage_timeout", cost_units=cost
            ) from None
        except Exception:
            await client.aclose()
            await asyncio.to_thread(settle, not_sent=not sent)
            raise
        else:
            cost = await worker(lambda: settle(not_sent=False))
        if self.verification:
            raw = "".join(pieces)
            finish = (
                "billing_unknown"
                if cost is None
                else "transport_limit"
                if chars > LIMIT
                else "output_length"
                if truncated
                else "empty_output"
                if not raw.strip()
                else "provider_error"
                if getattr(receipt, "finish_reason", None) not in {None, "stop"}
                else "stop"
            )
            markdown, diag = verify(
                stage,
                raw if raw.strip() else "",
                context.materials,
                finish=finish,
                elapsed=int((monotonic() - start) * 1000),
                chars=chars,
            )
            if diag["finish"] != "stop":
                raise StageExecutionError(
                    diag["finish"],
                    cost_units=cost,
                    billing_unknown=cost is None,
                    verification=diag,
                    draft=markdown,
                )
            return StageResult(stage.stage.requiredOutputKind, markdown, cost, diag)
        if truncated:
            raise StageExecutionError(
                "stage_output_truncated", cost_units=cost, billing_unknown=cost is None
            )
        if cost is None:
            raise BillingUnknownError()
        markdown = (
            None
            if chars > LIMIT
            else normalize_output(stage, "".join(pieces), materials=context.materials)
        )
        if markdown is None:
            raise StageExecutionError("stage_output_invalid", cost_units=cost)
        return StageResult(stage.stage.requiredOutputKind, markdown, cost)
