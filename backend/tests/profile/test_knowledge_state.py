import pytest

from profile.knowledge_state import WeightedState, apply_evidence, evidence_delta


def test_llm_confidence_is_capped_and_duplicate_family_is_downweighted():
    fresh = evidence_delta(
        local_mastery=0.2,
        llm_confidence=1.0,
        is_new_family=True,
        role="primary",
    )
    repeated = evidence_delta(
        local_mastery=0.2,
        llm_confidence=1.0,
        is_new_family=False,
        role="primary",
    )

    assert fresh.weight == pytest.approx(0.85)
    assert repeated.weight == pytest.approx(0.17)


def test_independent_families_raise_confidence_without_one_event_overwriting_state():
    state = WeightedState(alpha=3.0, beta=1.0, direct_evidence_count=3, distinct_family_count=2)
    updated = apply_evidence(state, evidence_delta(
        local_mastery=0.25,
        llm_confidence=0.8,
        is_new_family=True,
        role="primary",
    ))

    assert 0.25 < updated.proficiency < state.proficiency
    assert updated.confidence > state.confidence
    assert updated.distinct_family_count == 3


def test_alternative_node_has_less_effect_than_primary_node():
    primary = evidence_delta(
        local_mastery=0.3, llm_confidence=0.8, is_new_family=True, role="primary",
    )
    alternative = evidence_delta(
        local_mastery=0.3, llm_confidence=0.8, is_new_family=True, role="alternative",
    )
    assert alternative.weight == pytest.approx(primary.weight * 0.4)
