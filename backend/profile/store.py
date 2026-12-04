"""InsightStore — PostgreSQL persistence for the long-term memory layer.

Owns the evidence, projection, profile and report tables in the shared `nome`
database (the same server as memory_records):

    student_events    — append-only immutable fact stream
    student_inferences — reviewable, source-linked Agent interpretations
    student_profiles  — one row per student: deterministic metrics + LLM narrative
    student_tags      — dynamic tags with evidence + confidence + status
    teacher_reports   — periodic (weekly/monthly) report snapshots

Deterministic aggregation reads fact events; diagnostic distributions read
candidate/confirmed inferences separately. The LLM never touches raw numbers —
it only writes the `narrative_*` / tag label text.
"""

from __future__ import annotations

import json
import logging
from datetime import datetime, timedelta, timezone
from typing import Any

import asyncpg
from learning_evidence.inbox import SCHEMA_SQL as LEARNING_INBOX_SQL, accept as accept_learning_fact
from learner_state.store import SCHEMA_SQL as LEARNER_STATE_SQL, LearnerStateStore

from profile.contracts import (
    ChatMessageSentFactEvent,
    LearningFact,
    LearningInference,
    SessionCompletedFactEvent,
    InferenceType,
)
from profile.knowledge_state import (
    ESTIMATOR_VERSION,
    WeightedState,
    apply_evidence,
    evidence_delta,
)

logger = logging.getLogger(__name__)

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS student_events (
    event_id     TEXT PRIMARY KEY,
    student_id   TEXT NOT NULL,
    event_type   TEXT NOT NULL,
    occurred_at  TIMESTAMPTZ NOT NULL,
    question_id  TEXT,
    knowledge_node_id TEXT,
    error_type   TEXT,
    subject      TEXT,
    payload      JSONB NOT NULL DEFAULT '{}'::jsonb
);

-- The original event table predates the versioned evidence contract. Defaults
-- retain legacy rows, while every new event uses append_fact_event() below.
ALTER TABLE student_events ADD COLUMN IF NOT EXISTS schema_version INT NOT NULL DEFAULT 0;
ALTER TABLE student_events ADD COLUMN IF NOT EXISTS record_class TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE student_events ADD COLUMN IF NOT EXISTS actor TEXT NOT NULL DEFAULT 'system';
ALTER TABLE student_events ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE student_events ADD COLUMN IF NOT EXISTS correlation_id TEXT;
ALTER TABLE student_events ADD COLUMN IF NOT EXISTS causation_id TEXT;

CREATE TABLE IF NOT EXISTS student_inferences (
    inference_id       TEXT PRIMARY KEY,
    schema_version     INT NOT NULL,
    student_id         TEXT NOT NULL,
    inference_type     TEXT NOT NULL,
    status             TEXT NOT NULL,
    confidence         REAL NOT NULL,
    source_event_ids   JSONB NOT NULL,
    producer           JSONB NOT NULL,
    payload            JSONB NOT NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    confirmed_at       TIMESTAMPTZ,
    rejected_at        TIMESTAMPTZ,
    superseded_by      TEXT
);
CREATE INDEX IF NOT EXISTS student_inferences_student_idx
    ON student_inferences (student_id, inference_type, status, created_at DESC);

CREATE TABLE IF NOT EXISTS student_knowledge_evidence (
    evidence_id        TEXT PRIMARY KEY,
    inference_id       TEXT NOT NULL,
    source_event_id    TEXT NOT NULL,
    student_id         TEXT NOT NULL,
    question_id        TEXT NOT NULL,
    question_family_id TEXT NOT NULL,
    node_id            TEXT NOT NULL,
    role               TEXT NOT NULL,
    local_mastery      REAL NOT NULL,
    llm_confidence     REAL NOT NULL,
    effective_weight  REAL NOT NULL,
    basis              JSONB NOT NULL DEFAULT '[]'::jsonb,
    estimator_version  TEXT NOT NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (inference_id, node_id)
);
CREATE INDEX IF NOT EXISTS student_knowledge_evidence_node_idx
    ON student_knowledge_evidence (student_id, node_id, created_at DESC);
CREATE INDEX IF NOT EXISTS student_knowledge_evidence_family_idx
    ON student_knowledge_evidence (student_id, node_id, question_family_id);

CREATE TABLE IF NOT EXISTS student_knowledge_states (
    student_id             TEXT NOT NULL,
    node_id                TEXT NOT NULL,
    alpha                  REAL NOT NULL DEFAULT 1,
    beta                   REAL NOT NULL DEFAULT 1,
    proficiency_estimate   REAL NOT NULL DEFAULT 0.5,
    confidence             REAL NOT NULL DEFAULT 0,
    direct_evidence_count  INT NOT NULL DEFAULT 0,
    distinct_family_count  INT NOT NULL DEFAULT 0,
    estimator_version      TEXT NOT NULL,
    last_evidence_id       TEXT NOT NULL,
    updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (student_id, node_id)
);
CREATE INDEX IF NOT EXISTS student_knowledge_states_student_idx
    ON student_knowledge_states (student_id, confidence DESC, proficiency_estimate ASC);

CREATE INDEX IF NOT EXISTS student_events_student_idx
    ON student_events (student_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS student_events_type_idx
    ON student_events (student_id, event_type, occurred_at DESC);

-- Conversation content is intentionally separate from the evidence stream:
-- it has a retention deadline and is not returned by generic event queries.
CREATE TABLE IF NOT EXISTS student_conversation_messages (
    message_id      TEXT PRIMARY KEY,
    student_id      TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    question_id     TEXT,
    channel         TEXT NOT NULL,
    content         TEXT NOT NULL,
    occurred_at     TIMESTAMPTZ NOT NULL,
    retain_until    TIMESTAMPTZ NOT NULL,
    source_event_id TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS student_conversation_messages_student_idx
    ON student_conversation_messages (student_id, conversation_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS student_conversation_messages_retention_idx
    ON student_conversation_messages (retain_until);

CREATE TABLE IF NOT EXISTS student_profiles (
    student_id       TEXT PRIMARY KEY,
    updated_at       TIMESTAMPTZ NOT NULL,
    -- deterministic metrics (rule/SQL computed, no LLM)
    accuracy         REAL,
    total_answered   INT NOT NULL DEFAULT 0,
    total_correct    INT NOT NULL DEFAULT 0,
    -- Legacy column name; stores diagnostic inference distribution, not facts.
    error_distribution JSONB NOT NULL DEFAULT '{}'::jsonb,
    avg_time_seconds REAL,
    hints_per_question REAL,
    pressure_index   INT,               -- 0-100, rule engine
    active_days      INT NOT NULL DEFAULT 0,
    -- LLM-synthesized narrative (teacher-facing)
    recent_narrative TEXT,              -- "最近发生了什么"
    next_focus       TEXT,              -- "下节课重点"
    intervention     TEXT,              -- "谁需要人工介入" (per-student flag text)
    profile_json     JSONB NOT NULL DEFAULT '{}'::jsonb  -- overflow / raw
);

CREATE INDEX IF NOT EXISTS student_profiles_updated_idx
    ON student_profiles (updated_at DESC);

CREATE TABLE IF NOT EXISTS student_tags (
    tag_id      TEXT PRIMARY KEY,
    student_id  TEXT NOT NULL,
    label       TEXT NOT NULL,
    category    TEXT NOT NULL,          -- learning_issue | learning_style |
                                        -- psychological | positive
    confidence  REAL NOT NULL DEFAULT 0,
    evidence    TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL DEFAULT 'pending',  -- pending | confirmed |
                                                  -- rejected | modified
    updated_at  TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS student_tags_student_idx
    ON student_tags (student_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS teacher_reports (
    report_id    TEXT PRIMARY KEY,
    student_id   TEXT NOT NULL,
    period       TEXT NOT NULL,         -- 'weekly' | 'monthly'
    period_start TIMESTAMPTZ NOT NULL,
    period_end   TIMESTAMPTZ NOT NULL,
    metrics      JSONB NOT NULL DEFAULT '{}'::jsonb,
    summary      TEXT NOT NULL DEFAULT '',
    created_at   TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS teacher_reports_student_idx
    ON teacher_reports (student_id, period, period_end DESC);
"""


def _dump_json(value: Any) -> str:
    return json.dumps(value, default=str, ensure_ascii=False)


def _loads_json(value: Any) -> Any:
    if value is None:
        return None
    if isinstance(value, str):
        try:
            return json.loads(value)
        except json.JSONDecodeError:
            return value
    return value


class InsightStore:
    """Postgres store for the student-insight layer."""

    def __init__(self, database_url: str) -> None:
        self._database_url = database_url
        self._pool: asyncpg.Pool | None = None

    # -- lifecycle ---------------------------------------------------------

    async def connect(self) -> None:
        self._pool = await asyncpg.create_pool(
            self._database_url, min_size=1, max_size=5
        )
        async with self._pool.acquire() as conn:
            await conn.execute(SCHEMA_SQL)
            await conn.execute(LEARNING_INBOX_SQL)
            await conn.execute(LEARNER_STATE_SQL)
        logger.info("InsightStore connected")

    async def close(self) -> None:
        if self._pool is not None:
            await self._pool.close()
            self._pool = None

    async def append_learning_fact_v2(self, event):
        return await accept_learning_fact(self._require_pool(), event)

    def learner_states(self):
        return LearnerStateStore(self._require_pool())

    def _require_pool(self) -> asyncpg.Pool:
        if self._pool is None:
            raise RuntimeError("InsightStore is not connected")
        return self._pool

    # -- events ------------------------------------------------------------

    async def append_event(
        self,
        *,
        event_id: str,
        student_id: str,
        event_type: str,
        occurred_at: datetime,
        question_id: str | None = None,
        knowledge_node_id: str | None = None,
        error_type: str | None = None,
        subject: str | None = None,
        payload: dict | None = None,
    ) -> None:
        pool = self._require_pool()
        async with pool.acquire() as conn:
            await conn.execute(
                """
                INSERT INTO student_events (
                    event_id, student_id, event_type, occurred_at, question_id,
                    knowledge_node_id, error_type, subject, payload
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                ON CONFLICT (event_id) DO NOTHING
                """,
                event_id,
                student_id,
                event_type,
                occurred_at,
                question_id,
                knowledge_node_id,
                error_type,
                subject,
                _dump_json(payload or {}),
            )

    async def append_fact_event(
        self,
        *,
        event: LearningFact,
        occurred_at: datetime,
    ) -> None:
        """Append a versioned immutable product fact.

        The database uniqueness constraint makes retries safe. This method is
        deliberately separate from append_event(), which remains only for
        compatibility with pre-contract seed and Agent code.
        """
        pool = self._require_pool()
        async with pool.acquire() as conn:
            await conn.execute(
                """
                INSERT INTO student_events (
                    event_id, student_id, event_type, occurred_at, subject,
                    payload, schema_version, record_class, actor, source,
                    correlation_id, causation_id
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'fact', $8, $9, $10, $11)
                ON CONFLICT (event_id) DO NOTHING
                """,
                event.event_id,
                event.student_id,
                event.event_type.value,
                occurred_at,
                getattr(event.payload, "subject", None),
                _dump_json(event.payload.model_dump(mode="json", by_alias=False)),
                event.schema_version,
                event.actor.value,
                event.source.value,
                event.correlation_id,
                event.causation_id,
            )

    async def append_chat_message_fact(
        self,
        *,
        event: ChatMessageSentFactEvent,
        content: str,
        occurred_at: datetime,
    ) -> None:
        """Atomically retain one student message and its content-free fact.

        A retry reuses the client message id and therefore cannot duplicate
        either the raw message or the event-stream record.
        """
        pool = self._require_pool()
        retain_until = occurred_at + timedelta(days=event.payload.retention_days)
        async with pool.acquire() as conn:
            async with conn.transaction():
                await conn.execute(
                    """
                    INSERT INTO student_conversation_messages (
                        message_id, student_id, conversation_id, question_id,
                        channel, content, occurred_at, retain_until, source_event_id
                    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                    ON CONFLICT (message_id) DO NOTHING
                    """,
                    event.payload.message_id,
                    event.student_id,
                    event.payload.conversation_id,
                    event.payload.question_id,
                    event.payload.channel,
                    content,
                    occurred_at,
                    retain_until,
                    event.event_id,
                )
                await conn.execute(
                    """
                    INSERT INTO student_events (
                        event_id, student_id, event_type, occurred_at, subject,
                        payload, schema_version, record_class, actor, source,
                        correlation_id, causation_id
                    ) VALUES ($1, $2, $3, $4, NULL, $5, $6, 'fact', $7, $8, $9, $10)
                    ON CONFLICT (event_id) DO NOTHING
                    """,
                    event.event_id,
                    event.student_id,
                    event.event_type.value,
                    occurred_at,
                    _dump_json(event.payload.model_dump(mode="json", by_alias=False)),
                    event.schema_version,
                    event.actor.value,
                    event.source.value,
                    event.correlation_id,
                    event.causation_id,
                )

    async def append_inference(self, inference: LearningInference) -> None:
        """Persist a candidate interpretation without mutating learning facts."""
        pool = self._require_pool()
        async with pool.acquire() as conn:
            async with conn.transaction():
                inserted = await conn.fetchval(
                    """
                    INSERT INTO student_inferences (
                        inference_id, schema_version, student_id, inference_type,
                        status, confidence, source_event_ids, producer, payload
                    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
                    ON CONFLICT (inference_id) DO NOTHING
                    RETURNING inference_id
                    """,
                    inference.inference_id,
                    inference.schema_version,
                    inference.student_id,
                    inference.inference_type.value,
                    inference.status.value,
                    inference.confidence,
                    _dump_json(inference.source_event_ids),
                    _dump_json(inference.producer.model_dump(mode="json", by_alias=False)),
                    _dump_json(inference.payload.model_dump(mode="json", by_alias=False, exclude_none=True)),
                )
                if (
                    inserted is not None
                    and inference.inference_type == InferenceType.QUESTION_LEARNING_EVIDENCE
                ):
                    await self._project_learning_evidence(conn, inference)

    async def _project_learning_evidence(self, conn, inference) -> None:
        """Project one accepted interpretation into replayable soft evidence."""
        payload = inference.payload
        source_event_id = inference.source_event_ids[0]
        family_id = payload.question_family_id or payload.question_id
        for index, item in enumerate(payload.node_evidences):
            evidence_id = f"{inference.inference_id}:{index}:{item.node_id}"

            # Materialize then lock the node row before checking family novelty.
            # This makes concurrent sessions update one node serially instead of
            # losing increments or counting the same family as novel twice.
            await conn.execute(
                """
                INSERT INTO student_knowledge_states (
                    student_id, node_id, alpha, beta, proficiency_estimate,
                    confidence, direct_evidence_count, distinct_family_count,
                    estimator_version, last_evidence_id
                ) VALUES ($1,$2,1,1,0.5,0,0,0,$3,$4)
                ON CONFLICT (student_id, node_id) DO NOTHING
                """,
                inference.student_id,
                item.node_id,
                ESTIMATOR_VERSION,
                evidence_id,
            )
            row = await conn.fetchrow(
                """
                SELECT alpha, beta, direct_evidence_count, distinct_family_count
                FROM student_knowledge_states
                WHERE student_id=$1 AND node_id=$2
                FOR UPDATE
                """,
                inference.student_id,
                item.node_id,
            )
            seen_family = await conn.fetchval(
                """
                SELECT EXISTS (
                    SELECT 1 FROM student_knowledge_evidence
                    WHERE student_id=$1 AND node_id=$2 AND question_family_id=$3
                )
                """,
                inference.student_id,
                item.node_id,
                family_id,
            )
            delta = evidence_delta(
                local_mastery=item.local_mastery,
                llm_confidence=item.confidence,
                is_new_family=not bool(seen_family),
                role=item.role,
            )
            inserted = await conn.fetchval(
                """
                INSERT INTO student_knowledge_evidence (
                    evidence_id, inference_id, source_event_id, student_id,
                    question_id, question_family_id, node_id, role,
                    local_mastery, llm_confidence, effective_weight, basis,
                    estimator_version
                ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
                ON CONFLICT DO NOTHING
                RETURNING evidence_id
                """,
                evidence_id,
                inference.inference_id,
                source_event_id,
                inference.student_id,
                payload.question_id,
                family_id,
                item.node_id,
                item.role,
                item.local_mastery,
                item.confidence,
                delta.weight,
                _dump_json(item.basis),
                ESTIMATOR_VERSION,
            )
            if inserted is None:
                continue

            state = apply_evidence(
                WeightedState(
                    alpha=float(row["alpha"]),
                    beta=float(row["beta"]),
                    direct_evidence_count=int(row["direct_evidence_count"]),
                    distinct_family_count=int(row["distinct_family_count"]),
                ),
                delta,
            )

            await conn.execute(
                """
                UPDATE student_knowledge_states SET
                    alpha=$3, beta=$4, proficiency_estimate=$5,
                    confidence=$6, direct_evidence_count=$7,
                    distinct_family_count=$8, estimator_version=$9,
                    last_evidence_id=$10, updated_at=NOW()
                WHERE student_id=$1 AND node_id=$2
                """,
                inference.student_id,
                item.node_id,
                state.alpha,
                state.beta,
                state.proficiency,
                state.confidence,
                state.direct_evidence_count,
                state.distinct_family_count,
                ESTIMATOR_VERSION,
                evidence_id,
            )

    # -- deterministic aggregation (NO LLM) --------------------------------

    async def aggregate(self, student_id: str, since: datetime | None = None) -> dict:
        """Compute deterministic metrics for one student from the event stream.

        Returns a dict of metrics; every field is derived from SQL/rule logic.
        The caller (ProfileAgent) decides whether the change warrants an LLM call.
        """
        pool = self._require_pool()
        since = since or datetime.min.replace(tzinfo=timezone.utc)

        async with pool.acquire() as conn:
            # Session snapshots are the authoritative source for learning
            # outcomes. Diagnosis events are intentionally not counted here:
            # assisted solves also emit an error event and would otherwise make
            # the denominator and error rate drift.
            answered = await conn.fetchrow(
                """
                SELECT COUNT(*) FILTER (WHERE q->>'status' <> 'unanswered') AS total,
                       COUNT(*) FILTER (WHERE q->>'status' = 'correct') AS correct
                FROM student_events e
                CROSS JOIN LATERAL jsonb_array_elements(
                    COALESCE(e.payload->'questions', '[]'::jsonb)
                ) q
                WHERE e.student_id = $1
                  AND e.event_type IN ('session.completed', 'session_completed')
                  AND e.occurred_at >= $2
                """,
                student_id,
                since,
            )

            # Error type is an Agent interpretation, not a raw learning fact.
            # It is aggregated from candidate/confirmed inferences separately.
            diagnosis_dist = await conn.fetch(
                """
                SELECT payload->>'error_type' AS error_type, COUNT(*) AS cnt
                FROM student_inferences
                WHERE student_id = $1
                  AND inference_type = 'question.diagnosis'
                  AND status IN ('candidate', 'confirmed')
                  AND payload->>'error_type' IS NOT NULL
                  AND created_at >= $2
                GROUP BY payload->>'error_type'
                """,
                student_id,
                since,
            )

            timing = await conn.fetchrow(
                """
                WITH sessions AS (
                    SELECT payload
                    FROM student_events
                    WHERE student_id = $1
                      AND event_type IN ('session.completed', 'session_completed')
                      AND payload->>'time_spent_seconds' IS NOT NULL
                      AND occurred_at >= $2
                )
                SELECT
                    (SELECT SUM((payload->>'time_spent_seconds')::real)
                       / NULLIF(SUM(jsonb_array_length(payload->'questions')), 0)
                     FROM sessions) AS avg_time,
                    (SELECT AVG((q->>'hints_used')::real)
                     FROM sessions
                     CROSS JOIN LATERAL jsonb_array_elements(
                         COALESCE(payload->'questions', '[]'::jsonb)
                     ) q) AS avg_hints
                """,
                student_id,
                since,
            )

            knowledge_nodes = await conn.fetch(
                """
                SELECT q->>'knowledge_node_id' AS node_id,
                       MAX(q->>'topic') AS topic,
                       COUNT(*) FILTER (WHERE q->>'status' <> 'unanswered') AS answered,
                       AVG(CASE
                           WHEN q->>'status' = 'wrong' THEN 0.0
                           WHEN q->>'status' = 'correct' THEN
                               GREATEST(0.4, 1.0 - 0.12 * (q->>'hints_used')::real)
                           ELSE NULL
                       END) AS mastery
                FROM student_events e
                CROSS JOIN LATERAL jsonb_array_elements(
                    COALESCE(e.payload->'questions', '[]'::jsonb)
                ) q
                WHERE e.student_id = $1
                  AND e.event_type IN ('session.completed', 'session_completed')
                  AND q->>'knowledge_node_id' IS NOT NULL
                  AND e.occurred_at >= $2
                GROUP BY q->>'knowledge_node_id'
                """,
                student_id,
                since,
            )

            active_days = await conn.fetchval(
                """
                SELECT COUNT(DISTINCT occurred_at::date)
                FROM student_events
                WHERE student_id = $1 AND occurred_at >= $2
                """,
                student_id,
                since,
            )

        total = answered["total"] if answered else 0
        correct = answered["correct"] if answered else 0
        accuracy = round(correct / total, 4) if total else None

        diagnosis_distribution = {r["error_type"]: r["cnt"] for r in diagnosis_dist}

        return {
            "total_answered": total,
            "total_correct": correct,
            "accuracy": accuracy,
            "diagnosis_distribution": diagnosis_distribution,
            "avg_time_seconds": (timing["avg_time"] if timing and timing["avg_time"] is not None else None),
            "hints_per_question": (timing["avg_hints"] if timing and timing["avg_hints"] is not None else None),
            "active_days": active_days,
            "knowledge_nodes": {
                row["node_id"]: {
                    "topic": row["topic"],
                    "answered": row["answered"],
                    "mastery": round(float(row["mastery"]), 4) if row["mastery"] is not None else None,
                }
                for row in knowledge_nodes
            },
        }

    async def recent_events(self, student_id: str, limit: int = 100) -> list[dict]:
        """Return the most recent events (for LLM context assembly)."""
        pool = self._require_pool()
        async with pool.acquire() as conn:
            rows = await conn.fetch(
                """
                SELECT event_type, occurred_at, question_id, knowledge_node_id,
                       error_type, subject, payload
                FROM student_events
                WHERE student_id = $1
                ORDER BY occurred_at DESC
                LIMIT $2
                """,
                student_id,
                limit,
            )
        return [
            {
                "event_type": r["event_type"],
                "occurred_at": r["occurred_at"].isoformat(),
                "question_id": r["question_id"],
                "knowledge_node_id": r["knowledge_node_id"],
                "error_type": r["error_type"],
                "subject": r["subject"],
                "payload": _loads_json(r["payload"]),
            }
            for r in rows
        ]

    # -- pressure index (rule engine) -------------------------------------

    async def compute_pressure(self, student_id: str, now: datetime | None = None) -> int:
        """Rule-engine pressure index 0-100, from the signals in §4.3.2 of the
        product doc. Deterministic — no LLM. Higher = more likely needs a teacher.

        Signals (each +points):
            - error-rate spike in last 3 days vs prior 7 days (+30)
            - avg time-per-question up >40% (+20)
            - skipped/abandoned sessions in last 3 days (+20)
            - repeated same-error-type in last 3 days (+15)
            - legacy teacher-visible negative state signal in last 3 days (+15)
        Clamped to 0-100.
        """
        now = now or datetime.now()
        pool = self._require_pool()

        def at(days_ago: int) -> datetime:
            return now.replace(microsecond=0) - timedelta(days=days_ago)

        async with pool.acquire() as conn:
            last3_error = await conn.fetchval(
                "SELECT COUNT(*) FROM student_events WHERE student_id=$1 "
                "AND event_type='error' AND occurred_at >= $2",
                student_id, at(3),
            )
            last3_answered = await conn.fetchval(
                "SELECT COUNT(*) FROM student_events WHERE student_id=$1 "
                "AND event_type IN ('error','mastery') AND occurred_at >= $2",
                student_id, at(3),
            )
            prior7_error = await conn.fetchval(
                "SELECT COUNT(*) FROM student_events WHERE student_id=$1 "
                "AND event_type='error' AND occurred_at < $2 AND occurred_at >= $3",
                student_id, at(3), at(10),
            )
            prior7_answered = await conn.fetchval(
                "SELECT COUNT(*) FROM student_events WHERE student_id=$1 "
                "AND event_type IN ('error','mastery') AND occurred_at < $2 AND occurred_at >= $3",
                student_id, at(3), at(10),
            )

            last3_time = await conn.fetchval(
                "SELECT AVG((payload->>'time_spent_seconds')::real) FROM student_events "
                "WHERE student_id=$1 AND event_type IN ('session.completed','session_completed') "
                "AND payload->>'time_spent_seconds' IS NOT NULL AND occurred_at >= $2",
                student_id, at(3),
            )
            prior7_time = await conn.fetchval(
                "SELECT AVG((payload->>'time_spent_seconds')::real) FROM student_events "
                "WHERE student_id=$1 AND event_type IN ('session.completed','session_completed') "
                "AND payload->>'time_spent_seconds' IS NOT NULL AND occurred_at < $2",
                student_id, at(3),
            )

            skip_count = await conn.fetchval(
                "SELECT COUNT(*) FROM student_events WHERE student_id=$1 "
                "AND event_type='habit_signal' AND occurred_at >= $2 "
                "AND payload->>'signal' IN ('skip','abandon','exit_midway')",
                student_id, at(3),
            )

            repeat_count = await conn.fetchval(
                "SELECT COUNT(*) FROM student_events e WHERE student_id=$1 "
                "AND event_type='error' AND occurred_at >= $2 "
                "AND EXISTS (SELECT 1 FROM student_events e2 WHERE e2.student_id=$1 "
                "AND e2.event_type='error' AND e2.error_type=e.error_type "
                "AND e2.occurred_at < e.occurred_at)",
                student_id, at(3),
            )

            # Voluntary learner.state_reported facts are student-only planning
            # inputs. They must not silently become a teacher-facing risk score.
            negative_report = await conn.fetchval(
                "SELECT COUNT(*) FROM student_events WHERE student_id=$1 "
                "AND occurred_at >= $2 AND event_type='state_report' "
                "AND payload->>'mood' IN ('stressed','frustrated','anxious','overwhelmed')",
                student_id, at(3),
            )

        score = 0
        # error-rate spike
        last3_rate = last3_error / last3_answered if last3_answered else 0
        prior7_rate = prior7_error / prior7_answered if prior7_answered else 0
        if last3_rate > prior7_rate + 0.2 and last3_answered >= 3:
            score += 30
        # time per question up
        if last3_time and prior7_time and prior7_time > 0 and last3_time > prior7_time * 1.4:
            score += 20
        # skips/abandons
        if skip_count and skip_count >= 1:
            score += min(20, 10 * skip_count)
        # repeated same error
        if repeat_count and repeat_count >= 1:
            score += min(15, 5 * repeat_count)
        # negative self-report
        if negative_report and negative_report >= 1:
            score += 15

        return min(100, score)

    # -- profiles / tags / reports (write side) ---------------------------

    async def upsert_profile(self, student_id: str, updated_at: datetime, profile: dict) -> None:
        pool = self._require_pool()
        async with pool.acquire() as conn:
            await conn.execute(
                """
                INSERT INTO student_profiles (
                    student_id, updated_at, accuracy, total_answered, total_correct,
                    error_distribution, avg_time_seconds, hints_per_question,
                    pressure_index, active_days, recent_narrative, next_focus,
                    intervention, profile_json
                ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
                ON CONFLICT (student_id) DO UPDATE SET
                    updated_at = EXCLUDED.updated_at,
                    accuracy = EXCLUDED.accuracy,
                    total_answered = EXCLUDED.total_answered,
                    total_correct = EXCLUDED.total_correct,
                    error_distribution = EXCLUDED.error_distribution,
                    avg_time_seconds = EXCLUDED.avg_time_seconds,
                    hints_per_question = EXCLUDED.hints_per_question,
                    pressure_index = EXCLUDED.pressure_index,
                    active_days = EXCLUDED.active_days,
                    recent_narrative = EXCLUDED.recent_narrative,
                    next_focus = EXCLUDED.next_focus,
                    intervention = EXCLUDED.intervention,
                    profile_json = EXCLUDED.profile_json
                """,
                student_id,
                updated_at,
                profile.get("accuracy"),
                profile.get("total_answered", 0),
                profile.get("total_correct", 0),
                _dump_json(profile.get("diagnosis_distribution", {})),
                profile.get("avg_time_seconds"),
                profile.get("hints_per_question"),
                profile.get("pressure_index"),
                profile.get("active_days", 0),
                profile.get("recent_narrative"),
                profile.get("next_focus"),
                profile.get("intervention"),
                _dump_json(profile.get("profile_json", {})),
            )

    async def get_profile(self, student_id: str) -> dict | None:
        """Return the current evidence-backed profile for Coach/teacher readers."""
        pool = self._require_pool()
        async with pool.acquire() as conn:
            row = await conn.fetchrow(
                "SELECT * FROM student_profiles WHERE student_id = $1",
                student_id,
            )
            if row is None:
                return None
            tags = await conn.fetch(
                """
                SELECT tag_id, label, category, confidence, evidence, status, updated_at
                FROM student_tags
                WHERE student_id = $1
                ORDER BY confidence DESC, updated_at DESC
                """,
                student_id,
            )
            knowledge_states = await conn.fetch(
                """
                SELECT node_id, proficiency_estimate, confidence,
                       direct_evidence_count, distinct_family_count,
                       estimator_version, updated_at
                FROM student_knowledge_states
                WHERE student_id = $1
                ORDER BY confidence DESC, proficiency_estimate ASC, node_id
                """,
                student_id,
            )
        return {
            "student_id": row["student_id"],
            "updated_at": row["updated_at"].isoformat(),
            "accuracy": row["accuracy"],
            "total_answered": row["total_answered"],
            "total_correct": row["total_correct"],
            "diagnosis_distribution": _loads_json(row["error_distribution"]) or {},
            "avg_time_seconds": row["avg_time_seconds"],
            "hints_per_question": row["hints_per_question"],
            "pressure_index": row["pressure_index"],
            "active_days": row["active_days"],
            "recent_narrative": row["recent_narrative"],
            "next_focus": row["next_focus"],
            "intervention": row["intervention"],
            "profile": _loads_json(row["profile_json"]) or {},
            "knowledge_states": [
                {
                    "node_id": state["node_id"],
                    "proficiency_estimate": state["proficiency_estimate"],
                    "confidence": state["confidence"],
                    "direct_evidence_count": state["direct_evidence_count"],
                    "distinct_family_count": state["distinct_family_count"],
                    "estimator_version": state["estimator_version"],
                    "updated_at": state["updated_at"].isoformat(),
                }
                for state in knowledge_states
            ],
            "tags": [
                {
                    "tag_id": tag["tag_id"],
                    "label": tag["label"],
                    "category": tag["category"],
                    "confidence": tag["confidence"],
                    "evidence": tag["evidence"],
                    "status": tag["status"],
                    "updated_at": tag["updated_at"].isoformat(),
                }
                for tag in tags
            ],
        }

    async def upsert_tag(self, tag: dict) -> None:
        pool = self._require_pool()
        async with pool.acquire() as conn:
            await conn.execute(
                """
                INSERT INTO student_tags (
                    tag_id, student_id, label, category, confidence, evidence, status, updated_at
                ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
                ON CONFLICT (tag_id) DO UPDATE SET
                    label = EXCLUDED.label,
                    category = EXCLUDED.category,
                    confidence = EXCLUDED.confidence,
                    evidence = EXCLUDED.evidence,
                    status = EXCLUDED.status,
                    updated_at = EXCLUDED.updated_at
                """,
                tag["tag_id"],
                tag["student_id"],
                tag["label"],
                tag["category"],
                tag["confidence"],
                tag["evidence"],
                tag["status"],
                tag["updated_at"],
            )

    async def upsert_report(self, report: dict) -> None:
        pool = self._require_pool()
        async with pool.acquire() as conn:
            await conn.execute(
                """
                INSERT INTO teacher_reports (
                    report_id, student_id, period, period_start, period_end,
                    metrics, summary, created_at
                ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
                ON CONFLICT (report_id) DO UPDATE SET
                    metrics = EXCLUDED.metrics,
                    summary = EXCLUDED.summary,
                    created_at = EXCLUDED.created_at
                """,
                report["report_id"],
                report["student_id"],
                report["period"],
                report["period_start"],
                report["period_end"],
                _dump_json(report.get("metrics", {})),
                report.get("summary", ""),
                report["created_at"],
            )

    async def list_students(self) -> list[str]:
        pool = self._require_pool()
        async with pool.acquire() as conn:
            rows = await conn.fetch(
                "SELECT DISTINCT student_id FROM student_events ORDER BY student_id"
            )
        return [r["student_id"] for r in rows]
