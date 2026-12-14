"""Private projections written under the same lease as the stage transition."""

import json

from ..project_evidence.resolver import fail
from .output_verification import CAPACITY


def cutoff(db, manifest, now, run=None):
    dates = [now + 30 * 86400]
    for material in manifest.materials:
        dates.extend(
            row[0]
            for row in db.execute(
                "SELECT readable_until FROM kb_sources WHERE source_key=? AND readable_until IS NOT NULL",
                (material.sourceKey,),
            )
        )
    if run:
        dates.extend(
            row[0]
            for row in db.execute(
                "SELECT readable_until FROM agent_skill_artifacts WHERE run_id=? AND readable_until IS NOT NULL",
                (run,),
            )
        )
    return min(dates)


def save(db, run, diagnostic, text, until, artifact=None):
    key = (run, diagnostic["stage"], diagnostic["attempt"])

    def insert(part, kind, value):
        db.execute(
            "INSERT INTO research_stage_record VALUES(?,?,?,?,?,?,?,?)",
            (*key, part, artifact, kind, json.dumps(value, ensure_ascii=False), until),
        )

    insert(0, "verification", diagnostic)
    for i in range(CAPACITY if artifact else 0, len(text), CAPACITY):
        insert(
            1 + i // CAPACITY,
            "content_part" if artifact or i else "partial_draft",
            text[i : i + CAPACITY],
        )


def read(db, row, now, artifact, attempt, stage, content):
    if row["state"] == "revoked":
        raise fail(409, "source_revoked")
    query = "SELECT * FROM research_stage_record WHERE run_id=? AND record_kind='verification' AND readable_until>?"
    args = [row["run_id"], now]
    if artifact:
        query += " AND artifact_id=?"
        args.append(artifact)
    else:
        query += " AND artifact_id IS NULL AND stage=?"
        args.append(stage or row["phase"])
        if attempt is not None:
            query += " AND attempt=?"
            args.append(attempt)
    record = db.execute(query + " ORDER BY attempt DESC LIMIT 1", args).fetchone()
    if not record:
        return None
    if not content:
        return json.loads(record["body_json"])
    parts = db.execute(
        "SELECT body_json FROM research_stage_record WHERE run_id=? AND stage=? AND attempt=? "
        "AND record_kind IN ('content_part','partial_draft') AND readable_until>? ORDER BY part",
        (row["run_id"], record["stage"], record["attempt"], now),
    )
    return dict(
        markdown="".join(json.loads(part[0]) for part in parts),
        readableUntil=record["readable_until"],
    )


def remember(db, run, spec, attempt, prior, until):
    # Exact receipt snapshot is private, never returned by either projection.
    db.execute(
        "INSERT OR IGNORE INTO research_stage_record VALUES(?,?,?,-1,NULL,'call_cursor',?,?)",
        (run, spec.stageKey, attempt, json.dumps(prior), until),
    )


def forget(db, run, stage, attempt):
    db.execute(
        "DELETE FROM research_stage_record WHERE run_id=? AND stage=? AND attempt=? AND record_kind='call_cursor'",
        (run, stage, attempt),
    )


def settlement(store, control, row, owner, stage, attempt):
    """Only trust a closed Nature turn whose entire physical ledger balances."""
    key = store.model_call_key(owner, row["run_id"], row["workflow_version"], stage, attempt)
    turn = "nature-skill:" + key
    calls = control.execute(
        "SELECT c.*,m.key AS proof FROM wb_agent_calls c LEFT JOIN wb_runtime_meta m "
        "ON m.key='nature_unsent:'||c.call_id WHERE c.turn_id=? ORDER BY c.call_id",
        (turn,),
    ).fetchall()
    if not 1 <= len(calls) <= 2:
        return None
    paid = tokens = cost = 0
    for index, call in enumerate(calls, 1):
        if call["call_id"] != store.ledger.call_identity(turn, index):
            return None
        usage = call["input_tokens"] + call["output_tokens"]
        if call["state"] == "completed" and not call["proof"]:
            paid += 1
            tokens += usage
            cost += call["cost_nusd"]
        elif not (
            call["state"] == "not_started"
            and call["proof"]
            and not (usage or call["cached_tokens"] or call["cost_nusd"])
        ):
            return None
    if not paid:
        store.control.release_unsent_nature(control, calls[0]["call_id"])
    total = control.execute(
        "SELECT state,charged_turn,actual_tokens,actual_cost_nusd FROM wb_agent_usage_ledger "
        "WHERE turn_id=? AND owner_user_id=? AND session_id=? AND idempotency_digest=?",
        (turn, owner, row["session_id"], key),
    ).fetchone()
    if total and tuple(total) == ("settled" if paid else "released", int(bool(paid)), tokens, cost):
        return "settled" if paid else "none", cost
    return None


def project_failure(db, row, stage, attempt, until, code):
    key = (row["run_id"], stage, attempt)
    record = db.execute(
        "SELECT body_json FROM research_stage_record WHERE run_id=? AND stage=? AND attempt=? AND part=0",
        key,
    ).fetchone()
    diagnostic = (
        json.loads(record[0])
        if record
        else dict(
            stage=stage,
            attempt=attempt,
            charsInBody=0,
            charsStored=0,
            elapsedMs=0,
            groups=0,
            atoms=0,
            located=0,
            supported=0,
            codes=[],
            issues=[],
        )
    )
    checkpoint = json.loads(row["checkpoint_json"])
    if checkpoint.get("errorCode") == code and diagnostic.get("finish") == code:
        return
    obsolete = {"billing_unknown", "stage_execution_failed", "store_failed"}
    codes = [c for c in diagnostic["codes"] if c["code"] not in obsolete]
    codes.append(dict(code=code, count=1))
    diagnostic.update(
        finish=code,
        nextAction="persist" if code == "store_failed" else "reconcile",
        codes=codes,
        flagged=sum(c["count"] for c in codes),
        issues=[i for i in diagnostic["issues"] if i["code"] not in obsolete],
    )
    if record:
        db.execute(
            "UPDATE research_stage_record SET body_json=? WHERE run_id=? AND stage=? AND attempt=? AND part=0",
            (json.dumps(diagnostic), *key),
        )
    else:
        save(db, key[0], diagnostic, "", until)
    checkpoint["errorCode"] = code
    if code == "store_failed":
        checkpoint["nextStage"] = None
    db.execute(
        "UPDATE agent_skill_runs SET checkpoint_json=?,state='failed',revision=revision+1,"
        "lease_token=NULL,lease_until=NULL WHERE run_id=?",
        (json.dumps(checkpoint), key[0]),
    )


def reconcile(store, db, control, row, owner):
    """Repair an interrupted cross-database commit on authorized reopen."""
    run = row["run_id"]
    if row["state"] == "revoked" or (row["lease_until"] or 0) > store.clock():
        return
    repaired = False
    for stage, attempt, prior, until in db.execute(
        "SELECT stage,attempt,body_json,readable_until FROM research_stage_record WHERE run_id=? AND record_kind='call_cursor' AND readable_until>?",
        (run, store.clock()),
    ).fetchall():
        result = settlement(store, control, row, owner, stage, attempt)
        current = (
            row["phase"] == stage
            and row["state"] != "cancelled"
            and not db.execute(
                "SELECT 1 FROM agent_skill_stage_attempts WHERE run_id=? AND stage=? AND attempt>?",
                (run, stage, attempt),
            ).fetchone()
        )
        if result is None:
            if current:
                project_failure(db, row, stage, attempt, until, "billing_unknown")
            continue
        db.execute(
            "UPDATE agent_skill_stage_attempts SET billing_state=?,cost_units=? WHERE run_id=? AND stage=? AND attempt=?",
            (*result, run, stage, attempt),
        )
        if result[0] == "none" and current:
            db.execute(
                "UPDATE agent_material_manifests SET body_json=json_set(body_json,'$.receipts',json(?)) WHERE manifest_id=? AND state='confirmed'",
                (prior, row["manifest_id"]),
            )
        elif current and stage not in json.loads(row["checkpoint_json"])["completedStages"]:
            # No committed output. Preserve the draft, never queue another paid call.
            project_failure(db, row, stage, attempt, until, "store_failed")
            db.execute(
                "UPDATE agent_skill_stage_attempts SET state='failed',finished_at=? WHERE run_id=? AND stage=? AND attempt=? AND state='running'",
                (store.clock(), run, stage, attempt),
            )
        forget(db, run, stage, attempt)
        repaired = True
    return repaired
