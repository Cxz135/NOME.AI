"""Shared strict wire-model configuration."""
from pydantic import BaseModel, ConfigDict


class Contract(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True, frozen=True)
