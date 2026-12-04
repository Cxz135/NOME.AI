"""NOME entry declarations, kept outside the generic gateway.

No routes are switched here. A future composition root supplies the profile and
the actual ToolDefinitions. Existing evidence schema remains the sole contract.
"""
from .model_gateway import EntryPolicy


def nome_policies(profile_id: str) -> tuple[EntryPolicy, ...]:
    from skill.question_evidence.schema import QuestionEvidenceOutput

    return (
        EntryPolicy("tutor_qa", "v1", profile_id, mode="tools",
                    allowed_tools=("read_knowledge", "read_learner_state"), max_output_tokens=1024),
        EntryPolicy("graph_qa", "v1", profile_id, mode="tools",
                    allowed_tools=("read_knowledge",), max_output_tokens=1024),
        EntryPolicy("evidence_interpret", "v1", profile_id, mode="json",
                    output_model=QuestionEvidenceOutput, max_output_tokens=2048, temperature=0.1),
        EntryPolicy("profile_narration", "v1", profile_id, max_output_tokens=1024),
    )
