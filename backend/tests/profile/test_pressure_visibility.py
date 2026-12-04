from datetime import datetime, timezone

from profile.store import InsightStore
from profile.agent import ProfileAgent


class FakeConnection:
    def __init__(self):
        self.queries = []

    async def fetchval(self, query, *_args):
        self.queries.append(query)
        return 0


class AcquireContext:
    def __init__(self, connection):
        self.connection = connection

    async def __aenter__(self):
        return self.connection

    async def __aexit__(self, *_args):
        return None


class FakePool:
    def __init__(self, connection):
        self.connection = connection

    def acquire(self):
        return AcquireContext(self.connection)


async def test_student_only_checkin_is_not_a_pressure_signal():
    connection = FakeConnection()
    store = InsightStore("postgresql://unused")
    store._pool = FakePool(connection)

    score = await store.compute_pressure(
        "student-1",
        now=datetime(2026, 9, 1, tzinfo=timezone.utc),
    )

    assert score == 0
    pressure_queries = "\n".join(connection.queries)
    assert "learner.state_reported" not in pressure_queries


def test_student_only_event_is_not_sent_to_teacher_narrative_llm():
    events = [
        {
            "event_type": "learner.state_reported",
            "payload": {"study_load": "heavy", "visibility": "student_only"},
        },
        {
            "event_type": "session.completed",
            "payload": {"questions": []},
        },
    ]

    assert ProfileAgent._teacher_visible_events(events) == [events[1]]
