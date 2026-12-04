from typing import Literal
from pydantic import Field, model_validator
from learning_evidence.contracts import Wire, Id, Hash, LearningFact
from agent_runtime.interrupt_contracts import InterruptReply
from tutor_app.tone import TonePreset


class Question(Wire):
    id: Id
    type: Literal['choice']
    content: str
    options: list[str]
    correctIndex: int
    hints: list[dict]
    difficulty: int | None = Field(default=None, ge=1, le=3)
    knowledgeNodeId: Id
    questionFamilyId: Id | None = None
    image: str | None = None
    imageDescription: str | None = None


class TutorRequest(Wire):
    operationId: Id
    studentId: Id
    episodeId: Id
    contentVersion: Hash
    expectedSeq: int = Field(ge=0)
    turnId: Id
    entry: Literal['hint','qa','interpret']
    question: Question
    facts: list[LearningFact]
    message: str = Field(min_length=1,max_length=2000)
    reply: InterruptReply | None = None
    tone: TonePreset = 'default'


class TeachingPlan(Wire):
    kind: Literal['hint','answer','insufficient_evidence']
    paragraphs: list[str] = Field(min_length=1,max_length=3)
    sourceIds: list[Id] = Field(max_length=10,description='Evidence fragment IDs from sources[].id returned by curriculum tools in this turn.')
    nextStep: str = Field(min_length=1,max_length=500)

    @model_validator(mode='after')
    def bounded(self):
        if any(not p.strip() or len(p)>1200 for p in self.paragraphs):raise ValueError('Invalid paragraph')
        if self.kind!='insufficient_evidence' and not self.sourceIds:raise ValueError('Sources required')
        return self


class QuestionAnswer(Wire):
    answer: str = Field(min_length=1, max_length=1400)

    @model_validator(mode='after')
    def require_text(self):
        if not self.answer.strip():
            raise ValueError('Answer must contain text')
        return self


class Interpretation(Wire):
    explanation: str = Field(max_length=1000)
    sourceEventIds: list[str] = Field(max_length=30)
    hasHypothesis: bool
