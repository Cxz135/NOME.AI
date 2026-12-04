"""Persisted context bindings and request provenance, never provider messages."""
from pydantic import Field
from .contracts_base import Contract
from .skill_contracts import SkillIdentity, SkillSource
from .content_contracts import ContentRelease


class ContextBinding(Contract):
    scope_hash: str = Field(min_length=1)
    policy_hash: str = Field(min_length=1)


class MemorySource(Contract):
    student_id: str = Field(min_length=1)
    node_id: str = Field(min_length=1)
    projector_version: str = Field(min_length=1)
    source_version: str = Field(pattern=r'^[a-f0-9]{64}$')
    view_version: str = Field(pattern=r'^[a-f0-9]{64}$')


class ContextAudit(Contract):
    context_id: str
    source_through_seq: int = Field(ge=0)
    source_hash: str
    request_hash: str
    request_bytes: int = Field(gt=0)
    retained_turn_ids: list[str]
    excerpt_turn_ids: list[str]
    omitted_turn_ids: list[str]
    skill_sources: list[SkillSource] = Field(default_factory=list)
    skill_catalog: list[SkillIdentity] = Field(default_factory=list)
    memory_sources: list[MemorySource] = Field(default_factory=list)
    invalidated_memory_seqs: list[int] = Field(default_factory=list)
    content_release: ContentRelease | None = None
