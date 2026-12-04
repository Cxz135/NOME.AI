"""Content identity is separate from the question snapshot in SessionHeader."""
from pydantic import Field
from .contracts_base import Contract


class ContentRelease(Contract):
    package_id: str = Field(min_length=1,max_length=100)
    release_version: str = Field(min_length=1,max_length=100)
    manifest_hash: str = Field(pattern=r'^[a-f0-9]{64}$')
