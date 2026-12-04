import pytest

from scripts.extract_graph import merge_curations
from tool.knowledge_graph import KnowledgeGraph


def test_merge_curations_is_idempotent_and_preserves_existing_graph():
    base = {
        "entities": [
            {"id": "topic", "name": "Topic", "type": "Topic"},
            {"id": "existing", "name": "Existing", "type": "Concept"},
        ],
        "relations": [
            {"source": "existing", "target": "topic", "type": "BELONGS_TO"},
        ],
    }
    overlay = {
        "entities": [
            {"id": "new-node", "name": "New node", "type": "Concept"},
        ],
        "relations": [
            {"source": "new-node", "target": "topic", "type": "BELONGS_TO"},
        ],
    }

    once = merge_curations(base, overlay)
    twice = merge_curations(once, overlay)

    assert twice == once
    assert {entity["id"] for entity in once["entities"]} == {
        "topic",
        "existing",
        "new-node",
    }
    assert len(once["relations"]) == 2


def test_merge_curations_rejects_unknown_relation_endpoint():
    with pytest.raises(ValueError, match="unknown endpoint"):
        merge_curations(
            {"entities": [{"id": "known"}], "relations": []},
            {
                "entities": [],
                "relations": [
                    {"source": "known", "target": "missing", "type": "PREREQUISITE_OF"},
                ],
            },
        )


def test_requires_skill_direction_matches_the_ontology():
    graph = KnowledgeGraph()
    graph.add_node("concept", "Concept", "Concept")
    graph.add_node("skill", "Skill", "Skill")
    graph.add_edge("concept", "skill", "REQUIRES_SKILL")

    assert [node["id"] for node in graph.get_prerequisites("concept")] == ["skill"]
    assert [node["id"] for node in graph.get_prerequisite_chain("concept")] == ["skill"]
    assert [node["id"] for node in graph.get_children("skill")] == ["concept"]
