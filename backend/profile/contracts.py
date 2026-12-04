"""Versioned contracts for the learning evidence boundary.

Facts are immutable observations emitted by an authoritative product service.
Inferences are fallible interpretations of one or more facts.  They are stored
separately so an LLM explanation can never silently become student truth.
"""

from __future__ import annotations

from enum import StrEnum
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator


class EventActor(StrEnum):
    STUDENT = "student"
    TEACHER = "teacher"
    SYSTEM = "system"


class EventSource(StrEnum):
    STUDENT_BACKEND = "student_backend"
    TEACHER_BACKEND = "teacher_backend"
    STUDENT_APP = "student_app"
    SYSTEM = "system"


class LearningEventType(StrEnum):
    SESSION_COMPLETED = "session.completed"
    CHAT_MESSAGE_SENT = "chat.message_sent"
    TASK_STATUS_CHANGED = "task.status_changed"
    TEACHER_FEEDBACK_RECORDED = "teacher.feedback_recorded"
    LEARNER_STATE_REPORTED = "learner.state_reported"


class InferenceStatus(StrEnum):
    CANDIDATE = "candidate"
    CONFIRMED = "confirmed"
    REJECTED = "rejected"
    SUPERSEDED = "superseded"


class InferenceType(StrEnum):
    QUESTION_DIAGNOSIS = "question.diagnosis"
    QUESTION_LEARNING_EVIDENCE = "question.learning_evidence"


class SessionAttemptFact(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="forbid")

    answer: str
    normalized_answer: str | None = Field(default=None, alias="normalizedAnswer")
    submitted_at: str = Field(..., min_length=1, alias="submittedAt")
    is_correct: bool = Field(..., alias="isCorrect")


class SessionQuestionFact(BaseModel):
    """Observed question outcome; intentionally excludes Agent diagnosis."""

    model_config = ConfigDict(populate_by_name=True, extra="forbid")

    question_id: str = Field(..., min_length=1, alias="questionId")
    question_family_id: str | None = Field(default=None, min_length=1, alias="questionFamilyId")
    topic: str = Field(..., min_length=1)
    knowledge_node_id: str | None = Field(default=None, alias="knowledgeNodeId")
    status: Literal["correct", "wrong", "unanswered"]
    hints_used: int = Field(..., ge=0, le=5, alias="hintsUsed")
    attempt_count: int = Field(..., ge=0, alias="attemptCount")
    first_attempt_correct: bool | None = Field(default=None, alias="firstAttemptCorrect")
    attempts: list[SessionAttemptFact] = Field(default_factory=list)


class SessionCompletedFactPayload(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="forbid")

    session_id: str = Field(..., min_length=1, alias="sessionId")
    subject: str = Field(..., min_length=1)
    time_spent_seconds: float = Field(..., ge=0, alias="timeSpentSeconds")
    questions: list[SessionQuestionFact] = Field(..., min_length=1)


class LearningFactEvent(BaseModel):
    """Common envelope for all immutable product observations."""

    model_config = ConfigDict(populate_by_name=True, extra="forbid")

    schema_version: Literal[1] = Field(..., alias="schemaVersion")
    event_id: str = Field(..., min_length=1, max_length=200, alias="eventId")
    event_type: LearningEventType = Field(..., alias="eventType")
    occurred_at: str = Field(..., min_length=1, alias="occurredAt")
    actor: EventActor
    source: EventSource
    student_id: str = Field(..., min_length=1, alias="studentId")
    correlation_id: str | None = Field(default=None, min_length=1, alias="correlationId")
    causation_id: str | None = Field(default=None, min_length=1, alias="causationId")


class SessionCompletedFactEvent(LearningFactEvent):
    event_type: Literal[LearningEventType.SESSION_COMPLETED] = Field(..., alias="eventType")
    actor: Literal[EventActor.STUDENT]
    source: Literal[EventSource.STUDENT_BACKEND] = Field(...)
    payload: SessionCompletedFactPayload


class ChatMessageSentFactPayload(BaseModel):
    """Reference to a student message stored in the conversation vault.

    The message text deliberately does not enter the event stream.  It has a
    shorter retention period and a narrower access path than learning facts.
    """

    model_config = ConfigDict(populate_by_name=True, extra="forbid")

    message_id: str = Field(..., min_length=1, alias="messageId")
    conversation_id: str = Field(..., min_length=1, alias="conversationId")
    question_id: str | None = Field(default=None, min_length=1, alias="questionId")
    channel: Literal["exercise_tutor"]
    retention_days: int = Field(default=30, ge=1, le=365, alias="retentionDays")


class ChatMessageSentFactEvent(LearningFactEvent):
    event_type: Literal[LearningEventType.CHAT_MESSAGE_SENT] = Field(..., alias="eventType")
    actor: Literal[EventActor.STUDENT]
    source: Literal[EventSource.STUDENT_APP]
    payload: ChatMessageSentFactPayload


class LearnerStateReportedFactPayload(BaseModel):
    """A voluntary, short-lived student check-in; never an inferred trait."""

    model_config = ConfigDict(populate_by_name=True, extra="forbid")

    report_id: str = Field(..., min_length=1, alias="reportId")
    study_load: Literal["light", "normal", "heavy"] = Field(alias="studyLoad")
    available_minutes: int = Field(..., ge=0, le=720, alias="availableMinutes")
    confidence: Literal["low", "medium", "high"]
    wants_help: bool = Field(alias="wantsHelp")
    expires_at: str = Field(..., min_length=1, alias="expiresAt")
    visibility: Literal["student_only"] = "student_only"


class LearnerStateReportedFactEvent(LearningFactEvent):
    event_type: Literal[LearningEventType.LEARNER_STATE_REPORTED] = Field(..., alias="eventType")
    actor: Literal[EventActor.STUDENT]
    source: Literal[EventSource.STUDENT_APP]
    payload: LearnerStateReportedFactPayload


class TeacherFeedbackRecordedFactPayload(BaseModel):
    """A teacher's attributable observation, not a global student truth."""

    model_config = ConfigDict(populate_by_name=True, extra="forbid")

    feedback_id: str = Field(..., min_length=1, alias="feedbackId")
    author_id: str = Field(..., min_length=1, alias="authorId")
    target_type: Literal["student", "knowledge_node", "task", "session"] = Field(alias="targetType")
    target_id: str | None = Field(default=None, min_length=1, alias="targetId")
    subject: str | None = Field(default=None, min_length=1)
    observation: str = Field(..., min_length=1, max_length=2_000)
    recommendation: str | None = Field(default=None, max_length=2_000)
    visibility: Literal["teacher_only", "student_visible"]


class TeacherFeedbackRecordedFactEvent(LearningFactEvent):
    event_type: Literal[LearningEventType.TEACHER_FEEDBACK_RECORDED] = Field(..., alias="eventType")
    actor: Literal[EventActor.TEACHER]
    source: Literal[EventSource.TEACHER_BACKEND]
    payload: TeacherFeedbackRecordedFactPayload


LearningFact = Annotated[
    SessionCompletedFactEvent
    | ChatMessageSentFactEvent
    | LearnerStateReportedFactEvent
    | TeacherFeedbackRecordedFactEvent,
    Field(discriminator="event_type"),
]


class FactIngestion(BaseModel):
    """Generic ingress for authoritative product facts from trusted services."""

    model_config = ConfigDict(populate_by_name=True, extra="forbid")

    event: LearningFact


class InferenceProducer(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="forbid")

    producer_id: str = Field(..., min_length=1, alias="producerId")
    producer_version: str = Field(..., min_length=1, alias="producerVersion")


class QuestionDiagnosisPayload(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="forbid")

    question_id: str = Field(..., min_length=1, alias="questionId")
    error_type: str = Field(..., min_length=1, alias="errorType")
    where_wrong: str | None = Field(default=None, alias="whereWrong")
    why_wrong: str | None = Field(default=None, alias="whyWrong")


class LearningInferenceBase(BaseModel):
    """A reviewable, non-authoritative interpretation linked to fact event IDs."""

    model_config = ConfigDict(populate_by_name=True, extra="forbid")

    schema_version: Literal[1] = Field(..., alias="schemaVersion")
    inference_id: str = Field(..., min_length=1, max_length=200, alias="inferenceId")
    status: Literal[InferenceStatus.CANDIDATE] = InferenceStatus.CANDIDATE
    student_id: str = Field(..., min_length=1, alias="studentId")
    source_event_ids: list[str] = Field(..., min_length=1, alias="sourceEventIds")
    confidence: float = Field(..., ge=0, le=1)
    producer: InferenceProducer


class QuestionDiagnosisInference(LearningInferenceBase):
    inference_type: Literal[InferenceType.QUESTION_DIAGNOSIS] = Field(..., alias="inferenceType")
    payload: QuestionDiagnosisPayload


class NodeLearningEvidence(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="forbid")

    node_id: str = Field(..., min_length=1, alias="nodeId")
    local_mastery: float = Field(..., ge=0.0, le=1.0, alias="localMastery")
    confidence: float = Field(..., ge=0.0, le=0.85)
    role: Literal["primary", "alternative"]
    basis: list[str] = Field(..., min_length=1, max_length=3)


class QuestionLearningEvidencePayload(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="forbid")

    question_id: str = Field(..., min_length=1, alias="questionId")
    question_family_id: str | None = Field(default=None, min_length=1, alias="questionFamilyId")
    summary: str = Field(..., min_length=1)
    node_evidences: list[NodeLearningEvidence] = Field(..., min_length=1, max_length=3, alias="nodeEvidences")
    unmapped_capabilities: list[str] = Field(default_factory=list, max_length=3, alias="unmappedCapabilities")

    @model_validator(mode="after")
    def validate_node_evidence_set(self) -> "QuestionLearningEvidencePayload":
        if sum(item.role == "primary" for item in self.node_evidences) != 1:
            raise ValueError("Knowledge evidence requires exactly one primary node")
        node_ids = [item.node_id for item in self.node_evidences]
        if len(set(node_ids)) != len(node_ids):
            raise ValueError("Knowledge evidence node ids must be unique")
        return self


class QuestionLearningEvidenceInference(LearningInferenceBase):
    inference_type: Literal[InferenceType.QUESTION_LEARNING_EVIDENCE] = Field(..., alias="inferenceType")
    payload: QuestionLearningEvidencePayload


LearningInference = Annotated[
    QuestionDiagnosisInference | QuestionLearningEvidenceInference,
    Field(discriminator="inference_type"),
]


class SessionCompletedIngestion(BaseModel):
    """The only first-stage ingestion bundle: one fact plus its candidates."""

    model_config = ConfigDict(populate_by_name=True, extra="forbid")

    event: SessionCompletedFactEvent
    inferences: list[LearningInference] = Field(default_factory=list)

    @model_validator(mode="after")
    def bind_inferences_to_this_fact(self) -> "SessionCompletedIngestion":
        question_ids = {question.question_id for question in self.event.payload.questions}
        for inference in self.inferences:
            if inference.student_id != self.event.student_id:
                raise ValueError("Inference studentId must match the fact event")
            if self.event.event_id not in inference.source_event_ids:
                raise ValueError("Inference must cite the ingested fact event")
            if inference.payload.question_id not in question_ids:
                raise ValueError("Diagnosis inference must cite a question in the fact event")
        return self
