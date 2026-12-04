"""Versioned resource contracts. Loading grants no business or tool authority."""
from pydantic import Field
from .contracts_base import Contract


class SkillResource(Contract):
    path: str = Field(min_length=1)
    sha256: str = Field(pattern=r'^[0-9a-f]{64}$')


class SkillManifest(Contract):
    skill_id: str = Field(min_length=1)
    version: str = Field(min_length=1)
    description: str = Field(min_length=1, max_length=1000)
    resources: dict[str, SkillResource]


class SkillIdentity(Contract):
    skill_id: str = Field(min_length=1)
    version: str = Field(min_length=1)
    content_hash: str = Field(pattern=r'^[0-9a-f]{64}$')


class LoadSkill(SkillIdentity):
    resource: str = 'body'


class SkillReceipt(LoadSkill):
    resource_hash: str = Field(pattern=r'^[0-9a-f]{64}$')


class SkillSource(SkillReceipt):
    source_seq: int = Field(ge=0)
    call_id: str = Field(min_length=1)
