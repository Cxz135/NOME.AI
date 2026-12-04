"""M8 wire contract. Values are observations scoped to registered episode actions."""
from datetime import datetime
from typing import Annotated, Literal
from pydantic import AfterValidator, BaseModel, ConfigDict, TypeAdapter, Field, field_validator, model_validator


class Wire(BaseModel):
    model_config = ConfigDict(strict=True, extra='forbid', frozen=True)


def valid_id(value):
    if not value.strip() or any(ord(c)<32 or ord(c)==127 for c in value):
        raise ValueError('Invalid identity')
    return value


Id = Annotated[str, Field(min_length=1,max_length=100), AfterValidator(valid_id)]
Hash = Annotated[str, Field(pattern=r'^[a-f0-9]{64}$')]
Seq = Annotated[int, Field(ge=0,le=1_000_000)]
Assistance = Literal['none_recorded','help_available','unknown']


class Attempt(Wire):
    type: Literal['attempt.recorded']
    selectedIndex: int = Field(ge=0)
    verdict: Literal['correct','incorrect']
    ordinal: int = Field(gt=0)
    assistance: Assistance
    priorHelpSeqs: list[Seq]


class Help(Wire):
    type: Literal['help.released']
    level: int = Field(ge=1,le=5)
    contentHash: Hash
    delivery: Literal['release_committed_receipt_unknown']


class Settled(Wire):
    type: Literal['episode.settled']
    throughSeq: Seq
    attemptCount: int = Field(gt=0)
    helpCount: Seq
    latestVerdict: Literal['correct','incorrect']
    latestAssistance: Assistance


class LearningFactV2(Wire):
    schemaVersion: Literal[2]
    eventId: str = Field(min_length=1,max_length=200)
    eventType: Literal['learning.episode_fact']
    source: Literal['student_backend']
    studentId: Id
    practiceId: Id
    episodeId: Id
    questionId: Id
    contentVersion: Hash
    questionFamilyId: Id | None = None
    knowledgeNodeId: Id | None = None
    commandId: Id
    seq: int = Field(gt=0,le=1_000_000)
    occurredAt: str = Field(pattern=r'^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$')
    coverage: Literal['episode_commands_only']
    payload: Annotated[Attempt | Help | Settled, Field(discriminator='type')]

    @field_validator('occurredAt')
    @classmethod
    def utc_time(cls,value):
        if not value.endswith('Z'):
            raise ValueError('UTC timestamp required')
        datetime.fromisoformat(value.replace('Z','+00:00'))
        return value

    @field_validator('questionFamilyId','knowledgeNodeId',mode='before')
    @classmethod
    def absent_not_null(cls,value):
        if value is None:
            raise ValueError('Omit unknown metadata rather than send null')
        return value

    @model_validator(mode='after')
    def provenance(self):
        if self.eventId != f'episode:{self.episodeId}:{self.seq}':
            raise ValueError('Event identity mismatch')
        p=self.payload
        if isinstance(p,Attempt):
            refs=p.priorHelpSeqs
            if (p.ordinal>self.seq or any(n<=0 or n>=self.seq for n in refs) or len(refs)!=len(set(refs))
                    or (p.assistance=='none_recorded' and refs)
                    or (p.assistance=='help_available' and not refs)):
                raise ValueError('Invalid assistance provenance')
        if isinstance(p,Settled) and (p.throughSeq != self.seq-1 or p.attemptCount+p.helpCount!=p.throughSeq):
            raise ValueError('Invalid settlement range')
        return self


class TutorHelp(Wire):
    type: Literal['tutor_help.released']
    artifactId: Id
    contentHash: Hash
    kind: Literal['hint','answer','question']
    sessionId: Id
    turnId: Id
    eventSeq: Seq
    delivery: Literal['release_committed_receipt_unknown']


class LearningFactV3(LearningFactV2):
    schemaVersion: Literal[3]
    payload: Annotated[Attempt | Help | TutorHelp | Settled, Field(discriminator='type')]


LearningFact = Annotated[LearningFactV2 | LearningFactV3, Field(discriminator='schemaVersion')]
fact_adapter = TypeAdapter(LearningFact)


class LearningFactRequest(Wire):
    event: LearningFact
