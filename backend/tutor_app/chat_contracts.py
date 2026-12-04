"""Trusted application envelope and strict Chat tool schemas."""
from typing import Literal

from pydantic import Field, model_validator

from agent_runtime.interrupt_contracts import InterruptReply
from agent_runtime.content_contracts import ContentRelease
from learning_evidence.contracts import Hash, Id, Wire
from learner_state.contracts import Hypothesis, MasteryState, MemoryDraft, TeachingPreferences
from tutor_app.tone import TonePreset


class PracticeQuestion(Wire):
    number: int = Field(ge=1, le=100)
    episodeId: Id
    contentVersion: Hash
    title: str = Field(min_length=1, max_length=4000)
    options: list[str] = Field(min_length=2, max_length=10)
    imageDescription: str | None = Field(default=None, max_length=2000)
    selectedIndex: int = Field(ge=0)
    correctIndex: int | None = Field(default=None, ge=0)
    verdict: Literal['correct', 'incorrect']
    assistance: Literal['none_recorded', 'help_available', 'unknown']
    attemptCount: int = Field(ge=1)
    helpCount: int = Field(ge=0)
    throughSeq: int = Field(ge=2)

    @model_validator(mode='after')
    def validate_result(self):
        if self.selectedIndex >= len(self.options):
            raise ValueError('Selected option outside snapshot')
        if self.correctIndex is not None and (self.correctIndex >= len(self.options)
                or (self.selectedIndex == self.correctIndex) != (self.verdict == 'correct')):
            raise ValueError('Correct option inconsistent with submitted verdict')
        if self.throughSeq != self.attemptCount + self.helpCount + 1:
            raise ValueError('Invalid settlement range')
        if self.assistance == 'help_available' and not self.helpCount:
            raise ValueError('Assistance requires a released help event')
        return self


class PracticeAttachment(Wire):
    practiceId: Id
    submissionVersion: Hash
    title: str = Field(min_length=1, max_length=300)
    questions: list[PracticeQuestion] = Field(min_length=1, max_length=60)

    @model_validator(mode='after')
    def ordered_questions(self):
        if [q.number for q in self.questions] != list(range(1, len(self.questions) + 1)):
            raise ValueError('Attachment question numbers must be contiguous')
        if len({q.episodeId for q in self.questions}) != len(self.questions):
            raise ValueError('Attachment contains duplicate episodes')
        return self


class LearningPathInputs(Wire):
    through_event_ids: list[str] = Field(default_factory=list, max_length=2000)
    settled_by_node: dict[Id, list[str]] | None = Field(default=None, max_length=300)
    available_question_ids: list[Id] = Field(default_factory=list, max_length=500)
    available_by_node: dict[Id, list[Id]] = Field(default_factory=dict, max_length=300)

    @model_validator(mode='after')
    def bounded_watermarks(self):
        refs = [ref for events in (self.settled_by_node or {}).values() for ref in events]
        if len(refs) > 5000 or any(not 1 <= len(ref) <= 200 for ref in refs):
            raise ValueError('Too many or invalid settlement watermarks')
        return self


class HybridSearchInput(Wire):
    query: str = Field(min_length=1, max_length=500, description='Student question, physics concept, Chinese/English term, or formula expression.')
    limit: int = Field(default=5, ge=1, le=12, description='Maximum number of candidate nodes to return.')


class PedagogicalContextInput(Wire):
    node_id: Id = Field(description='Curriculum node_id returned by search_curriculum_hybrid or curriculum tools.')
    intent: Literal['auto', 'explain', 'compare', 'solve', 'diagnose'] = Field(
        default='auto',
        description='Pedagogical intent: explain (concept), compare (contrast confusion), solve (formula/method), diagnose (prereqs), or auto.',
    )


class ChatRequest(Wire):
    operationId: Id
    studentId: Id
    conversationId: Id
    turnId: Id
    message: str = Field(min_length=1, max_length=2000)
    attachments: list[PracticeAttachment] = Field(max_length=4)
    reply: InterruptReply | None = None
    learningPath: LearningPathInputs | None = None
    contentRelease: ContentRelease | None = None
    anchorFingerprint: Hash | None = None
    tone: TonePreset = 'default'

    @model_validator(mode='after')
    def unique_grants(self):
        if not self.message.strip() or len({a.practiceId for a in self.attachments}) != len(self.attachments):
            raise ValueError('Missing message or duplicate attachment')
        if self.reply and (self.reply.action not in {'answer','cancel'}
                or (self.reply.action == 'answer' and self.reply.text != self.message)):
            raise ValueError('Invalid Chat reply')
        return self


class PracticeLookup(Wire):
    practiceId: Id
    number: int = Field(ge=1, le=100)


class PracticeRef(PracticeLookup):
    submissionVersion: Hash


class PracticeEvidence(PracticeRef):
    question: PracticeQuestion
    settlementEventId: str


class ChatPlan(Wire):
    content: str = Field(min_length=1, max_length=3000, description='Final Chinese response shown to the student.')
    sourceIds: list[Id] = Field(
        max_length=8,
        description='Unique course source IDs retrieved by curriculum or learning-path tools in this turn.',
    )
    practiceRefs: list[PracticeRef] = Field(
        max_length=12,
        description='Submitted practice questions read via read_practice_question in this turn.',
    )

    @model_validator(mode='after')
    def distinct_references(self):
        refs = [(r.practiceId, r.submissionVersion, r.number) for r in self.practiceRefs]
        if not self.content.strip() or len(set(self.sourceIds)) != len(self.sourceIds) or len(set(refs)) != len(refs):
            raise ValueError('Provide text and unique citations')
        return self


class MemoryReference(Wire):
    nodeId: Id = Field(description='Curriculum node_id queried via read_learner_state in this turn.')
    viewVersion: Hash = Field(description='Exact view_version returned by read_learner_state.')

    @model_validator(mode='before')
    @classmethod
    def _accept_snake_aliases(cls, value):
        if not isinstance(value, dict):
            return value
        remapped = dict(value)
        for snake, camel in (('node_id', 'nodeId'), ('view_version', 'viewVersion')):
            if snake in remapped and camel not in remapped:
                remapped[camel] = remapped.pop(snake)
        return remapped


class MemoryChatPlan(ChatPlan):
    memoryDraft: MemoryDraft | None = Field(
        default=None,
        description='Optional student-confirmed memory proposal. Omit unless the current message explicitly states a lasting preference, concern, or hypothesis correction.',
    )
    memoryRefs: list[MemoryReference] = Field(
        default_factory=list, max_length=4,
        description='Include ONLY nodes read via read_learner_state in this turn (do NOT include nodes only seen in read_learning_path).',
    )

    @model_validator(mode='after')
    def distinct_memory(self):
        if len({ref.nodeId for ref in self.memoryRefs}) != len(self.memoryRefs):
            raise ValueError('Cite one view version per node')
        return self


class LearningPathReference(Wire):
    nodeId: Id = Field(
        description='MUST be the exact target_node_id from read_learning_path (NOT the recommended prerequisite node_id).',
    )
    planVersion: Hash = Field(description='Exact plan_version from read_learning_path.')

    @model_validator(mode='before')
    @classmethod
    def _accept_snake_aliases(cls, value):
        if not isinstance(value, dict):
            return value
        remapped = dict(value)
        for snake, camel in (('node_id', 'nodeId'), ('target_node_id', 'nodeId'), ('plan_version', 'planVersion')):
            if snake in remapped and camel not in remapped:
                remapped[camel] = remapped.pop(snake)
        return remapped


class ChapterChatPlan(MemoryChatPlan):
    learningPathRef: LearningPathReference | None = Field(
        default=None,
        description='Required whenever read_learning_path succeeded in this turn; must match its target_node_id and plan_version.',
    )


class AnchorInput(Wire):
    """The host provides the current student message."""


class SemanticChatPlan(ChapterChatPlan):
    anchorRef: Id | None = None
    courseCoverage: Literal['grounded', 'needs_clarification', 'out_of_scope'] | None = None


class ChatLearnerView(Wire):
    """Bounded view for teaching choices. No compaction or write authority."""
    student_id: Id
    node_id: Id
    view_version: Hash
    demonstrated_status: str
    next_action: str
    mastery: MasteryState
    preferences: TeachingPreferences
    hypotheses: list[Hypothesis]
