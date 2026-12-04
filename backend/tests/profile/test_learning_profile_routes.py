from app.models.domain import LearnerStateReportRequest, TutorChatRequest
from app.routers.student.agent import (
    ingest_learning_fact,
    record_learner_state,
    record_learning_session,
    tutor_chat,
)
from pydantic import ValidationError

from profile.contracts import FactIngestion, SessionCompletedIngestion


class FakeStore:
    def __init__(self):
        self.events = []
        self.inferences = []

    async def append_fact_event(self, **event):
        self.events.append(event)

    async def append_inference(self, inference):
        self.inferences.append(inference)

    async def append_chat_message_fact(self, **event):
        self.events.append(event)


class FakeProfileAgent:
    def __init__(self):
        self.students = []

    async def on_event(self, student_id):
        self.students.append(student_id)


class FakeOrchestrator:
    class Client:
        async def chat(self, *_args, **_kwargs):
            return "先写出已知条件。", None

    client = Client()
    provider = "test"


async def test_session_ingestion_keeps_facts_and_diagnosis_candidates_separate():
    store = FakeStore()
    agent = FakeProfileAgent()
    body = SessionCompletedIngestion.model_validate({
        "event": {
            "schemaVersion": 1,
            "eventId": "session:stu-001:s-1",
            "eventType": "session.completed",
            "occurredAt": "2026-08-24T10:00:00.000Z",
            "actor": "student",
            "source": "student_backend",
            "studentId": "stu-001",
            "correlationId": "s-1",
            "payload": {
                "sessionId": "s-1",
                "subject": "AS Physics",
                "timeSpentSeconds": 120,
                "questions": [{
                    "questionId": "q-1",
                    "questionFamilyId": "qf-exact-v1-family-1",
                    "topic": "Kinematics",
                    "knowledgeNodeId": "projectile-motion",
                    "status": "correct",
                    "hintsUsed": 2,
                    "attemptCount": 2,
                    "firstAttemptCorrect": False,
                }],
            },
        },
        "inferences": [{
            "schemaVersion": 1,
            "inferenceId": "diagnosis:stu-001:s-1:q-1",
            "inferenceType": "question.diagnosis",
            "status": "candidate",
            "studentId": "stu-001",
            "sourceEventIds": ["session:stu-001:s-1"],
            "confidence": 0.7,
            "producer": {"producerId": "student-agent.diagnosis", "producerVersion": "v1"},
            "payload": {"questionId": "q-1", "errorType": "method"},
        }],
    })

    response = await record_learning_session(body, profile=(agent, store))

    assert response.data == {"accepted": True}
    assert agent.students == ["stu-001"]
    assert store.events[0]["event"].event_id == "session:stu-001:s-1"
    assert store.events[0]["event"].payload.questions[0].question_id == "q-1"
    assert store.events[0]["event"].payload.questions[0].question_family_id == "qf-exact-v1-family-1"
    assert not hasattr(store.events[0]["event"].payload.questions[0], "error_type")
    assert store.inferences[0].inference_id == "diagnosis:stu-001:s-1:q-1"
    assert store.inferences[0].source_event_ids == ["session:stu-001:s-1"]
    assert store.inferences[0].payload.error_type == "method"


def test_diagnosis_candidate_cannot_claim_an_unrelated_fact_event():
    payload = {
        "event": {
            "schemaVersion": 1, "eventId": "session:stu-001:s-1",
            "eventType": "session.completed", "occurredAt": "2026-08-24T10:00:00Z",
            "actor": "student", "source": "student_backend", "studentId": "stu-001",
            "payload": {"sessionId": "s-1", "subject": "AS Physics", "timeSpentSeconds": 1,
                        "questions": [{"questionId": "q-1", "topic": "Kinematics", "status": "wrong",
                                       "hintsUsed": 1, "attemptCount": 1}]},
        },
        "inferences": [{
            "schemaVersion": 1, "inferenceId": "diagnosis:bad", "inferenceType": "question.diagnosis",
            "status": "candidate", "studentId": "stu-001", "sourceEventIds": ["other-event"],
            "confidence": 0.5,
            "producer": {"producerId": "student-agent.diagnosis", "producerVersion": "v1"},
            "payload": {"questionId": "q-1", "errorType": "method"},
        }],
    }

    try:
        SessionCompletedIngestion.model_validate(payload)
    except ValidationError as exc:
        assert "must cite the ingested fact event" in str(exc)
    else:
        raise AssertionError("Expected an unlinked inference to be rejected")


async def test_explicit_student_checkin_is_a_short_lived_fact_not_an_inference():
    store = FakeStore()
    agent = FakeProfileAgent()
    body = LearnerStateReportRequest.model_validate({
        "studentId": "stu-001",
        "reportId": "checkin-1",
        "studyLoad": "heavy",
        "availableMinutes": 30,
        "confidence": "low",
        "wantsHelp": True,
    })

    response = await record_learner_state(body, profile=(agent, store))

    assert response.data["accepted"] is True
    event = store.events[0]["event"]
    assert event.event_type == "learner.state_reported"
    assert event.payload.study_load == "heavy"
    assert event.payload.expires_at > event.occurred_at
    assert event.payload.visibility == "student_only"
    assert agent.students == []


async def test_generic_student_checkin_keeps_student_only_visibility():
    store = FakeStore()
    agent = FakeProfileAgent()
    body = FactIngestion.model_validate({
        "event": {
            "schemaVersion": 1,
            "eventId": "learner-state:stu-001:checkin-generic",
            "eventType": "learner.state_reported",
            "occurredAt": "2026-09-01T10:00:00Z",
            "actor": "student",
            "source": "student_app",
            "studentId": "stu-001",
            "payload": {
                "reportId": "checkin-generic",
                "studyLoad": "heavy",
                "availableMinutes": 30,
                "confidence": "low",
                "wantsHelp": True,
                "expiresAt": "2026-09-08T10:00:00Z",
                "visibility": "student_only",
            },
        },
    })

    response = await ingest_learning_fact(body, profile=(agent, store))

    assert response.data["accepted"] is True
    assert store.events[0]["event"].payload.visibility == "student_only"
    assert agent.students == []


async def test_tutor_chat_stores_message_outside_the_fact_payload():
    store = FakeStore()
    agent = FakeProfileAgent()
    body = TutorChatRequest.model_validate({
        "studentId": "stu-001",
        "messageId": "message-1",
        "conversationId": "conversation-1",
        "message": "为什么我总是想不到用换元法？",
        "question": {"id": "q-1", "topic": "Integration"},
    })

    response = await tutor_chat(
        body,
        orch=FakeOrchestrator(),
        memory=None,
        profile=(agent, store),
    )

    assert response.data == {"reply": "先写出已知条件。"}
    stored = store.events[0]
    assert stored["content"] == "为什么我总是想不到用换元法？"
    event = stored["event"]
    assert event.event_type == "chat.message_sent"
    assert event.payload.message_id == "message-1"
    assert "message" not in event.payload.model_dump()
    assert agent.students == ["stu-001"]


async def test_teacher_feedback_fact_requires_attribution_and_keeps_visibility():
    store = FakeStore()
    agent = FakeProfileAgent()
    body = FactIngestion.model_validate({
        "event": {
            "schemaVersion": 1,
            "eventId": "teacher-feedback:feedback-1",
            "eventType": "teacher.feedback_recorded",
            "occurredAt": "2026-08-27T10:00:00Z",
            "actor": "teacher",
            "source": "teacher_backend",
            "studentId": "stu-001",
            "payload": {
                "feedbackId": "feedback-1",
                "authorId": "teacher-001",
                "targetType": "knowledge_node",
                "targetId": "integration-substitution",
                "observation": "能解释第一步，但仍需提示才能选择替换对象。",
                "visibility": "student_visible",
            },
        },
    })

    response = await ingest_learning_fact(body, profile=(agent, store))

    assert response.data == {"accepted": True, "eventId": "teacher-feedback:feedback-1"}
    event = store.events[0]["event"]
    assert event.payload.author_id == "teacher-001"
    assert event.payload.visibility == "student_visible"
