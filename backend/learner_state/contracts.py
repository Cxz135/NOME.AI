from typing import Literal
from pydantic import Field, model_validator
from learning_evidence.contracts import Wire, Id, Hash


HypothesisStatus = Literal['candidate', 'confirmed', 'disputed', 'rejected', 'superseded']


class HypothesisCommand(Wire):
    command_id: Id
    inference_id: Id
    node_id: Id
    expected_revision: int = Field(ge=0)
    status: HypothesisStatus
    explanation: str = Field(min_length=1, max_length=2000)
    source_event_ids: list[str] = Field(min_length=1, max_length=100)


class Hypothesis(Wire):
    inference_id: Id
    node_id: Id
    revision: int = Field(gt=0)
    status: HypothesisStatus
    explanation: str
    source_event_ids: list[str]


class EpisodeObservation(Wire):
    episode_id: Id
    question_id: Id
    content_version: Hash
    family_id: str | None
    source_event_ids: list[str]
    started_at: str
    observed_at: str
    status: Literal['incorrect_observed', 'assisted_success', 'retry_success',
                    'unassisted_success_observed', 'assistance_unknown_success', 'repeated_success']
    original_status: str
    first_verdict: Literal['correct', 'incorrect']
    latest_verdict: Literal['correct', 'incorrect']
    new_content: bool = False


class ExcludedEpisode(Wire):
    episode_id: str
    reason: str
    source_event_ids: list[str]


class MasteryItem(Wire):
    questionId: Id
    contentVersion: Hash
    nodeId: Id
    difficulty: Literal[2]
    group: Id
    purpose: Literal['assessment', 'probe']


class MemorySource(Wire):
    conversation_id: Id
    message_id: Id


class MemoryDraft(Wire):
    kind: Literal['diagram_first', 'clear_preference', 'verify', 'correct_hypothesis'] = Field(
        description=(
            "Memory draft kind: 'diagram_first' or 'clear_preference' for global teaching preference "
            "(MUST omit node_id, inference_id, expected_revision); 'verify' for student-stated concept concern "
            "(MUST set node_id, omit inference_id and expected_revision); 'correct_hypothesis' to dispute "
            "an observed hypothesis (MUST set node_id, inference_id, expected_revision)."
        ),
    )
    quote: str = Field(
        min_length=1, max_length=500,
        description='Exact substring copied verbatim from the current student message.',
    )
    node_id: Id | None = Field(
        default=None,
        description="Required ONLY for 'verify' or 'correct_hypothesis'. MUST be null/omitted for 'diagram_first' or 'clear_preference'.",
    )
    inference_id: Id | None = Field(
        default=None,
        description="Required ONLY for 'correct_hypothesis'. MUST be null/omitted otherwise.",
    )
    expected_revision: int | None = Field(
        default=None, gt=0,
        description="Required ONLY for 'correct_hypothesis'. MUST be null/omitted otherwise.",
    )

    @model_validator(mode='before')
    @classmethod
    def _accept_camel_aliases(cls, value):
        if not isinstance(value, dict):
            return value
        remapped = dict(value)
        for camel, snake in (
            ('nodeId', 'node_id'),
            ('inferenceId', 'inference_id'),
            ('expectedRevision', 'expected_revision'),
        ):
            if camel in remapped and snake not in remapped:
                remapped[snake] = remapped.pop(camel)
        return remapped

    @model_validator(mode='after')
    def validate_target(self):
        concerns = self.kind in {'verify', 'correct_hypothesis'}
        correction = self.kind == 'correct_hypothesis'
        if not self.quote.strip() or concerns != (self.node_id is not None):
            raise ValueError('A learning concern needs its own concept and source quote')
        if correction != (self.inference_id is not None) or correction != (self.expected_revision is not None):
            raise ValueError('A correction needs the exact hypothesis version')
        return self


class MemoryCommand(Wire):
    command_id: Id
    source: MemorySource
    draft: MemoryDraft


class MemoryReceipt(MemoryCommand):
    saved_at: str
    revision: int = Field(gt=0)
    changed: bool


class TeachingPreferences(Wire):
    diagram_first: bool = False


class MasteryState(Wire):
    level: Literal['unassessed', 'practicing', 'proficient'] = 'unassessed'
    score: int | None = Field(default=None, ge=0, le=100)
    confidence: Literal['limited', 'current', 'verify'] = 'limited'
    reason_codes: list[str] = Field(default_factory=list)
    evidence_episode_ids: list[Id] = Field(default_factory=list)
    next_probe_question_id: Id | None = None


class LearnerState(Wire):
    student_id: Id
    node_id: Id
    projector_version: str
    source_version: Hash
    view_version: Hash
    as_of: str
    review_after_days: int
    demonstrated_status: str
    probe_status: Literal['needed', 'coverage_needed', 'needs_review', 'retention_due']
    next_action: str
    content_coverage: int
    known_exact_groups: int
    unknown_family_episodes: int
    coverage: Literal['episode_commands_only'] = 'episode_commands_only'
    observations: list[EpisodeObservation]
    excluded_episodes: list[ExcludedEpisode]
    hypotheses: list[Hypothesis]
    hypothesis_revisions: dict[str, int]
    summary: str
    mastery: MasteryState = Field(default_factory=MasteryState)
    preferences: TeachingPreferences = Field(default_factory=TeachingPreferences)
