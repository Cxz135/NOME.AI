"""Behavioural tests for the legacy MemoryRetriever compatibility layer.

This bridge remains in use by the current orchestrator until
student_knowledge_states becomes the single mastery source. These are migration
guardrails, not a substitute for the future estimator tests.
"""

from datetime import datetime, timedelta, timezone

import pytest

from core.types import ErrorStatus, ErrorType
from memory.models import MemoryRecord
from memory.retriever import MemoryRetriever
from memory.store import MemoryStore


NOW = datetime(2026, 8, 31, tzinfo=timezone.utc)
NODE = "electric-field"


def record(
    record_id: str,
    *,
    age_days: float,
    is_correct: bool,
    record_type: str,
) -> MemoryRecord:
    return MemoryRecord(
        record_id=record_id,
        student_id="student-1",
        type=record_type,
        timestamp=NOW - timedelta(days=age_days),
        question_id=record_id,
        knowledge_node_id=NODE,
        error_type=None if is_correct else ErrorType.KNOWLEDGE,
        error_status=None if is_correct else ErrorStatus.PENDING_REVIEW,
        raw_data={"is_correct": is_correct},
    )


@pytest.mark.asyncio
async def test_decayed_mastery_reads_recent_positive_mastery_events():
    store = MemoryStore()
    await store.append(record("correct", age_days=0, is_correct=True, record_type="mastery_change"))

    mastery = await MemoryRetriever(store).query_decayed("student-1", NODE, now=NOW)

    assert mastery == 1.0


@pytest.mark.asyncio
async def test_recent_correct_evidence_outweighs_an_old_failure():
    store = MemoryStore()
    await store.append(record("old-wrong", age_days=42, is_correct=False, record_type="error"))
    await store.append(record("recent-correct", age_days=0, is_correct=True, record_type="mastery_change"))

    mastery = await MemoryRetriever(store, half_life_days=21).query_decayed(
        "student-1",
        NODE,
        now=NOW,
    )

    assert mastery == pytest.approx(0.8)


@pytest.mark.asyncio
async def test_error_only_evidence_remains_zero():
    store = MemoryStore()
    await store.append(record("wrong", age_days=0, is_correct=False, record_type="error"))

    assert await MemoryRetriever(store).query_decayed("student-1", NODE, now=NOW) == 0.0


@pytest.mark.asyncio
async def test_unrelated_record_types_do_not_affect_node_mastery():
    store = MemoryStore()
    await store.append(record("session", age_days=0, is_correct=True, record_type="session"))

    assert await MemoryRetriever(store).query_decayed("student-1", NODE, now=NOW) == 0.0


@pytest.mark.asyncio
async def test_empty_store_returns_zero():
    assert await MemoryRetriever(MemoryStore()).query_decayed("student-1", NODE, now=NOW) == 0.0


@pytest.mark.asyncio
async def test_node_query_preserves_newest_first_order():
    store = MemoryStore()
    await store.append(record("older", age_days=2, is_correct=False, record_type="error"))
    await store.append(record("newer", age_days=1, is_correct=True, record_type="mastery_change"))

    records = await store.query_by_node("student-1", NODE)

    assert [item.record_id for item in records] == ["newer", "older"]
