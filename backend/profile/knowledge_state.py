"""Deterministic WeightedEvidenceV1 state update.

The LLM interprets one episode into local mastery + confidence. This module does
no semantic reasoning; it only applies bounded, replayable arithmetic.
"""

from __future__ import annotations

from dataclasses import dataclass
from math import exp


ESTIMATOR_VERSION = "weighted-evidence-v1"


@dataclass(frozen=True)
class WeightedState:
    alpha: float = 1.0
    beta: float = 1.0
    direct_evidence_count: int = 0
    distinct_family_count: int = 0

    @property
    def proficiency(self) -> float:
        return self.alpha / (self.alpha + self.beta)

    @property
    def confidence(self) -> float:
        evidence_mass = max(0.0, self.alpha + self.beta - 2.0)
        quantity = 1.0 - exp(-evidence_mass / 3.0)
        diversity = min(1.0, self.distinct_family_count / 3.0)
        return quantity * diversity


@dataclass(frozen=True)
class EvidenceDelta:
    alpha: float
    beta: float
    weight: float
    adds_family: bool


def evidence_delta(
    *,
    local_mastery: float,
    llm_confidence: float,
    is_new_family: bool,
    role: str,
) -> EvidenceDelta:
    mastery = min(1.0, max(0.0, local_mastery))
    confidence = min(0.85, max(0.0, llm_confidence))
    family_novelty = 1.0 if is_new_family else 0.2
    role_weight = 1.0 if role == "primary" else 0.4
    weight = confidence * family_novelty * role_weight
    return EvidenceDelta(
        alpha=weight * mastery,
        beta=weight * (1.0 - mastery),
        weight=weight,
        adds_family=is_new_family,
    )


def apply_evidence(state: WeightedState, delta: EvidenceDelta) -> WeightedState:
    return WeightedState(
        alpha=state.alpha + delta.alpha,
        beta=state.beta + delta.beta,
        direct_evidence_count=state.direct_evidence_count + 1,
        distinct_family_count=state.distinct_family_count + int(delta.adds_family),
    )
