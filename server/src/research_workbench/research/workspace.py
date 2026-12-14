"""Projects reuse existing studies; conversations scope requests without changing execution."""

import json
from uuid import uuid4

from ..interactive_writes import fenced
from .catalog import next_cursor, page_cursor
from .common import _field, _iso
from .errors import ResearchError, missing
from .schema import JOB_SELECT


class WorkspaceStoreMixin:
    def _conversation(self, conn, owner, conversation_id):
        if conn.execute(
            "SELECT 1 FROM wb_research_tombstones WHERE kind='conversation' AND object_id=? AND owner_user_id=?",
            (conversation_id, owner),
        ).fetchone():
            raise missing()
        if isinstance(conversation_id, str) and conversation_id.startswith("legacy-"):
            study_id = conversation_id[7:]
            study = self._study(conn, owner, study_id)
            if conn.execute(
                "SELECT 1 FROM wb_research_independent_roots WHERE study_id=?", (study_id,)
            ).fetchone():
                raise missing()
            return dict(
                id=conversation_id,
                owner_user_id=owner,
                storage_study_id=study_id,
                project_id=study_id,
                name="历史报告",
                created_at=study["created_at"],
                updated_at=study["updated_at"],
                legacy=True,
            )
        row = conn.execute(
            "SELECT * FROM wb_research_conversations WHERE id=? AND owner_user_id=?",
            (conversation_id, owner),
        ).fetchone()
        if row is None:
            raise missing()
        self._study(conn, owner, row["storage_study_id"])
        return dict(row)

    @staticmethod
    def _conversation_scope(conversation):
        if conversation.get("legacy"):
            return (
                "j.study_id=? AND NOT EXISTS (SELECT 1 FROM wb_research_conversation_jobs x WHERE x.job_id=j.id)",
                (conversation["storage_study_id"],),
            )
        return (
            "j.id IN (SELECT x.job_id FROM wb_research_conversation_jobs x WHERE x.conversation_id=?)",
            (conversation["id"],),
        )

    def _conversation_payload(self, conn, row):
        where, args = self._conversation_scope(row)
        jobs = conn.execute(
            JOB_SELECT + "WHERE j.owner_user_id=? AND " + where + " ORDER BY j.number DESC LIMIT 1",
            (row["owner_user_id"], *args),
        ).fetchone()
        counts = conn.execute(
            "SELECT COUNT(*),COALESCE(SUM(j.status IN ('queued','running')),0),"
            "COALESCE(SUM(j.status='complete' AND r.content_state='ready' AND r.delete_requested_at IS NULL AND r.user_readable_until>?),0) "
            "FROM wb_research_jobs j LEFT JOIN wb_research_reports r ON r.report_id=j.report_id WHERE j.owner_user_id=? AND "
            + where,
            (self.clock(), row["owner_user_id"], *args),
        ).fetchone()
        study = self._study(conn, row["owner_user_id"], row["storage_study_id"])
        return dict(
            id=row["id"],
            projectId=row["project_id"],
            storageStudyId=row["storage_study_id"],
            name=row["name"],
            description="",
            createdAt=_iso(row["created_at"]),
            updatedAt=_iso(max(row["updated_at"], jobs["updated_at"] if jobs else 0)),
            expiresAt=self._study_payload(conn, study)["expiresAt"],
            reportCount=counts[2],
            activeJobCount=counts[1],
            requestCount=counts[0],
            latestJob=self._job_payload(jobs) if jobs else None,
            legacy=bool(row.get("legacy")),
        )

    def create_conversation(self, user, name, projectId=None, *, idempotency_key):
        name, _ = self._study_text(name, "")
        if projectId is not None and (not isinstance(projectId, str) or len(projectId) > 80):
            raise ResearchError("invalid_input", "项目编号无效。", 422)
        body = dict(name=name, projectId=projectId)
        with self._connection(write=True) as conn:
            owner = _field(self._member(conn, user), "user_id")
            prior = self._prior(conn, owner, "conversation", idempotency_key, body)
            if prior:
                try:
                    return self._conversation_payload(
                        conn, self._conversation(conn, owner, prior["target_id"])
                    ), True
                except ResearchError:
                    raise ResearchError(
                        "content_gone", "原对话已不可用，请明确新建另一个对话。", 410
                    ) from None
            now = self.clock()
            if projectId is not None:
                self._study(conn, owner, projectId)
                if conn.execute(
                    "SELECT 1 FROM wb_research_independent_roots WHERE study_id=?", (projectId,)
                ).fetchone():
                    raise missing()
                storage = projectId
            else:
                row = conn.execute(
                    "SELECT study_id FROM wb_research_independent_roots WHERE owner_user_id=?",
                    (owner,),
                ).fetchone()
                if row:
                    storage = row["study_id"]
                else:
                    # One internal ledger root per owner, never exposed as a project.
                    storage = str(uuid4())
                    conn.execute(
                        "INSERT INTO wb_research_studies(id,owner_user_id,name,description,created_at,updated_at) VALUES (?,?,?,'',?,?)",
                        (storage, owner, "独立对话", now, now),
                    )
                    conn.execute(
                        "INSERT INTO wb_research_independent_roots VALUES (?,?)", (owner, storage)
                    )
            conversation = str(uuid4())
            conn.execute("UPDATE wb_research_studies SET updated_at=? WHERE id=?", (now, storage))
            conn.execute(
                "INSERT INTO wb_research_conversations VALUES (?,?,?,?,?,?,?)",
                (conversation, owner, storage, projectId, name, now, now),
            )
            self._save_key(
                conn, owner, "conversation", idempotency_key, body, conversation, storage
            )
            self._audit(conn, owner, "conversation.create", projectId)
            return self._conversation_payload(
                conn, self._conversation(conn, owner, conversation)
            ), False

    def list_conversations(self, user, *, limit=20, offset=0, search=""):
        self._page(limit, offset)
        if not isinstance(search, str) or len(search) > 120:
            raise ResearchError("invalid_input", "搜索条件过长。", 422)
        with self._connection() as conn:
            owner = _field(self._member(conn, user), "user_id")
            rows = [
                dict(row)
                for row in conn.execute(
                    "SELECT * FROM wb_research_conversations WHERE owner_user_id=?", (owner,)
                )
            ]
            # Virtual compatibility conversations never rewrite old study/job/report identities.
            for study in conn.execute(
                "SELECT s.* FROM wb_research_studies s WHERE owner_user_id=? AND NOT EXISTS (SELECT 1 FROM wb_research_independent_roots r WHERE r.study_id=s.id) AND EXISTS (SELECT 1 FROM wb_research_jobs j WHERE j.study_id=s.id AND NOT EXISTS (SELECT 1 FROM wb_research_conversation_jobs x WHERE x.job_id=j.id))",
                (owner,),
            ):
                rows.append(
                    dict(
                        id="legacy-" + study["id"],
                        owner_user_id=owner,
                        storage_study_id=study["id"],
                        project_id=study["id"],
                        name="历史报告",
                        created_at=study["created_at"],
                        updated_at=study["updated_at"],
                        legacy=True,
                    )
                )
            result = []
            for row in rows:
                try:
                    study = self._study(conn, owner, row["storage_study_id"])
                    if (
                        search.casefold()
                        not in (
                            row["name"] + " " + (study["name"] if row["project_id"] else "")
                        ).casefold()
                    ):
                        continue
                    result.append(self._conversation_payload(conn, row))
                except ResearchError as exc:
                    if exc.status != 404:
                        raise
            result.sort(key=lambda row: (row["updatedAt"], row["id"]), reverse=True)
            return dict(
                conversations=result[offset : offset + limit],
                total=len(result),
                limit=limit,
                offset=offset,
            )

    def get_conversation(self, user, conversation_id):
        with self._connection() as conn:
            owner = _field(self._member(conn, user), "user_id")
            return self._conversation_payload(
                conn, self._conversation(conn, owner, conversation_id)
            )

    def update_conversation(self, user, conversation_id, name):
        name, _ = self._study_text(name, "")
        with self._connection(write=True) as conn:
            owner = _field(self._member(conn, user), "user_id")
            row = self._conversation(conn, owner, conversation_id)
            if row.get("legacy"):
                raise ResearchError(
                    "legacy_conversation", "历史报告分组保留原名称，可新建对话继续研究。", 409
                )
            conn.execute(
                "UPDATE wb_research_conversations SET name=?,updated_at=? WHERE id=? AND owner_user_id=?",
                (name, self.clock(), conversation_id, owner),
            )
            return self._conversation_payload(
                conn, self._conversation(conn, owner, conversation_id)
            )

    def list_conversation_jobs(self, user, conversation_id, *, limit=20, offset=0):
        self._page(limit, offset)
        with self._connection() as conn:
            owner = _field(self._member(conn, user), "user_id")
            row = self._conversation(conn, owner, conversation_id)
            where, args = self._conversation_scope(row)
            total = conn.execute(
                "SELECT COUNT(*) FROM wb_research_jobs j WHERE j.owner_user_id=? AND " + where,
                (owner, *args),
            ).fetchone()[0]
            rows = conn.execute(
                JOB_SELECT
                + "WHERE j.owner_user_id=? AND "
                + where
                + " ORDER BY j.number DESC LIMIT ? OFFSET ?",
                (owner, *args, limit, offset),
            ).fetchall()
            return dict(
                jobs=[self._job_payload(job) for job in rows],
                total=total,
                offset=offset,
                limit=limit,
            )

    def _conversation_job(self, conn, owner, conversation_id, job_id):
        row = self._conversation(conn, owner, conversation_id)
        where, args = self._conversation_scope(row)
        job = conn.execute(
            JOB_SELECT + "WHERE j.id=? AND j.owner_user_id=? AND " + where, (job_id, owner, *args)
        ).fetchone()
        if job is None:
            raise missing()
        return row, job

    def get_conversation_job(self, user, conversation_id, job_id):
        with self._connection() as conn:
            owner = _field(self._member(conn, user), "user_id")
            _, job = self._conversation_job(conn, owner, conversation_id, job_id)
            return self._job_payload(job)

    def enqueue_conversation(
        self,
        user,
        conversation_id,
        query=None,
        days=30,
        *,
        idempotency_key,
        retry_of=None,
        model=None,
        ready=True,
    ):
        with self._connection() as conn:
            owner = _field(self._member(conn, user), "user_id")
            row = self._conversation(conn, owner, conversation_id)
            if retry_of:
                _, job = self._conversation_job(conn, owner, conversation_id, retry_of)
                query, days = job["query"], job["days"]
            return_study = row["storage_study_id"]
        return self.enqueue(
            user,
            return_study,
            query,
            days,
            idempotency_key=idempotency_key,
            retry_of=retry_of,
            model=model,
            ready=ready,
            conversation_id=conversation_id,
        )

    @fenced(
        lambda store, user, *args, **kwargs: _field(user, "user_id")
        if not isinstance(user, str)
        else user
    )
    def delete_conversation_job(self, user, conversation_id, job_id):
        with self._connection(write=True) as conn:
            owner = _field(self._member(conn, user), "user_id")
            _, job = self._conversation_job(conn, owner, conversation_id, job_id)
            if job["status"] in ("queued", "running"):
                raise ResearchError("active_jobs", "生成尚未结束，请结束后再删除。")
            self._audit(conn, owner, "job.delete", job["study_id"], job_id)
            self._journal_fact(conn, "job", job_id, owner, job["study_id"], "deleted")

    def list_owner_reports(self, user, *, cursor=None, limit=20, report_id=None):
        with self._connection() as conn:
            owner = _field(self._member(conn, user), "user_id")
            filters = dict(kind="workspace-owner-reports", owner=owner, report=report_id)
            position = page_cursor(cursor, filters, limit)
            where = "r.owner_user_id=? AND r.user_readable_until>? AND r.content_state='ready' AND r.delete_requested_at IS NULL AND NOT EXISTS (SELECT 1 FROM wb_research_tombstones t WHERE (t.kind='study' AND t.object_id=r.study_id AND t.reason='deleted') OR (t.kind IN ('job','report') AND t.object_id=r.report_id AND t.reason='deleted'))"
            args = [owner, self.clock()]
            if report_id is not None:
                where += " AND r.report_id=?"
                args.append(report_id)
            if position:
                where += " AND (r.finished_at,r.report_id)<(?,?)"
                args.extend(position)
            rows = conn.execute(
                "SELECT r.*,j.created_at AS request_created_at,s.name AS project_name,c.id AS conversation_id,c.name AS conversation_name,c.project_id,"
                "(SELECT 1 FROM wb_research_independent_roots z WHERE z.study_id=r.study_id) AS independent "
                "FROM wb_research_reports r LEFT JOIN wb_research_jobs j ON j.id=r.report_id AND j.owner_user_id=r.owner_user_id LEFT JOIN wb_research_studies s ON s.id=r.study_id "
                "LEFT JOIN wb_research_conversation_jobs x ON x.job_id=r.report_id "
                "LEFT JOIN wb_research_conversations c ON c.id=x.conversation_id AND c.owner_user_id=r.owner_user_id WHERE "
                + where
                + " ORDER BY r.finished_at DESC,r.report_id DESC LIMIT ?",
                (*args, limit + 1),
            ).fetchall()
            result = []
            for row in rows[:limit]:
                formats = {
                    a["format"]: "/api/research/studies/"
                    + row["study_id"]
                    + "/jobs/"
                    + row["report_id"]
                    + "/report."
                    + a["format"]
                    for a in conn.execute(
                        "SELECT format FROM wb_research_artifacts WHERE report_id=? AND state='ready'",
                        (row["report_id"],),
                    )
                }
                legacy = (
                    not row["conversation_id"] and row["project_name"] and not row["independent"]
                )
                result.append(
                    dict(
                        id=row["report_id"],
                        studyId=row["study_id"],
                        number=row["job_number"],
                        query=row["query_snapshot"],
                        days=row["days"],
                        status="complete",
                        createdAt=_iso(row["request_created_at"]),
                        finishedAt=_iso(row["finished_at"]),
                        userReadableUntil=_iso(row["user_readable_until"]),
                        reportId=row["report_id"],
                        report=formats,
                        reportExpired=False,
                        quality=json.loads(row["quality_summary_json"]),
                        coverage=json.loads(row["coverage_json"]),
                        projectId=row["project_id"] or (row["study_id"] if legacy else None),
                        projectName=row["project_name"] if (row["project_id"] or legacy) else None,
                        conversationId=row["conversation_id"]
                        or ("legacy-" + row["study_id"] if legacy else None),
                        conversationName=row["conversation_name"]
                        or ("历史报告" if legacy else None),
                    )
                )
            return dict(
                reports=result,
                next_cursor=next_cursor(rows, limit, filters, "finished_at", "report_id"),
            )

    @fenced(
        lambda store, user, *args, **kwargs: _field(user, "user_id")
        if not isinstance(user, str)
        else user
    )
    def delete_conversation(self, user, conversation_id):
        with self._connection(write=True) as conn:
            owner = _field(self._member(conn, user), "user_id")
            row = self._conversation(conn, owner, conversation_id)
            where, args = self._conversation_scope(row)
            if conn.execute(
                "SELECT 1 FROM wb_research_jobs j WHERE j.owner_user_id=? AND j.status IN ('queued','running') AND "
                + where,
                (owner, *args),
            ).fetchone():
                raise ResearchError("active_jobs", "对话仍有生成未结束，请结束后再删除。")
            if row.get("legacy"):
                ids = [
                    r[0]
                    for r in conn.execute(
                        "SELECT id FROM wb_research_jobs j WHERE j.owner_user_id=? AND " + where,
                        (owner, *args),
                    )
                ]
                ids += [
                    r[0]
                    for r in conn.execute(
                        "SELECT report_id FROM wb_research_reports r WHERE owner_user_id=? AND study_id=? AND NOT EXISTS (SELECT 1 FROM wb_research_conversation_jobs x WHERE x.job_id=r.report_id)",
                        (owner, row["storage_study_id"]),
                    )
                ]
            else:
                ids = [
                    r[0]
                    for r in conn.execute(
                        "SELECT job_id FROM wb_research_conversation_jobs WHERE conversation_id=?",
                        (conversation_id,),
                    )
                ]
            for job in set(ids):
                self._journal_fact(conn, "job", job, owner, row["storage_study_id"], "deleted")
            self._journal_fact(
                conn, "conversation", conversation_id, owner, row["storage_study_id"], "deleted"
            )
            self._audit(conn, owner, "conversation.delete", row["project_id"])

    def get_owner_report(self, user, report_id):
        page = self.list_owner_reports(user, report_id=report_id, limit=1)
        if not page["reports"]:
            raise missing()
        return page["reports"][0]
