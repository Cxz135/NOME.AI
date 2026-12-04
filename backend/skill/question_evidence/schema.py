"""Structured output for one settled question's learning evidence."""

from typing import Literal

from pydantic import BaseModel, Field, model_validator


class NodeEvidenceOutput(BaseModel):
    node_id: str = Field(..., min_length=1)
    local_mastery: float = Field(..., ge=0.0, le=1.0)
    # One LLM interpretation may be useful, but may never claim final certainty.
    confidence: float = Field(..., ge=0.0, le=0.85)
    role: Literal["primary", "alternative"] = "primary"
    basis: list[str] = Field(default_factory=list, min_length=1, max_length=3)


class EvidenceDiagnosisOutput(BaseModel):
    error_type: Literal[
        "knowledge", "method", "calculation", "reading",
        "execution", "expression", "habit",
    ]
    confidence: float = Field(..., ge=0.0, le=0.85)
    where_wrong: str = Field(..., min_length=1)
    why_wrong: str = Field(..., min_length=1)


class QuestionEvidenceOutput(BaseModel):
    summary: str = Field(..., min_length=1, max_length=500)
    node_evidences: list[NodeEvidenceOutput] = Field(..., min_length=1, max_length=3)
    diagnosis: EvidenceDiagnosisOutput | None = None
    unmapped_capabilities: list[str] = Field(default_factory=list, max_length=3)

    @model_validator(mode="after")
    def require_one_primary(self) -> "QuestionEvidenceOutput":
        if sum(item.role == "primary" for item in self.node_evidences) != 1:
            raise ValueError("Exactly one primary node evidence is required")
        node_ids = [item.node_id for item in self.node_evidences]
        if len(set(node_ids)) != len(node_ids):
            raise ValueError("Node evidence ids must be unique")
        return self
