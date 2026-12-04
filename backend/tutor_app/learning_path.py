"""Read-only teaching decision over a reviewed course path and settled evidence."""
from datetime import datetime, timedelta, timezone
from typing import Literal

from agent_runtime.content_contracts import ContentRelease
from curriculum.contracts import PrerequisitePath, Relation, Source
from curriculum.validation import ContentError, digest
from learner_state.mastery import instant, load_items
from learning_evidence.contracts import Hash, Id, Wire


TARGET = 'determine-electric-force-direction'
APPLICATION = 'electric-force-on-charge'
PREREQUISITE = 'electric-field-strength'
REVIEWED_PATH = (
    (PREREQUISITE, APPLICATION, 'PREREQUISITE_OF'),
    (APPLICATION, TARGET, 'REQUIRES_SKILL'),
)
POLICY_VERSION = 'electric-field-learning-path-v2'


class PathNode(Wire):
    id: Id
    label: str
    zh_name: str | None = None
    type: str
    view_version: Hash | None
    demonstrated_status: str
    mastery_level: Literal['unassessed', 'practicing', 'proficient']
    mastery_confidence: Literal['limited', 'current', 'verify']
    assessment_availability: Literal['available', 'exhausted', 'unavailable', 'pending']
    downstream_impact: int = 0


class Recommendation(Wire):
    action: Literal['probe_prerequisite', 'probe_target', 'learn_prerequisite_first', 'no_probe', 'not_needed']
    node_id: Id
    question_id: Id | None = None
    reason: str
    evidence_episode_ids: list[Id]


class LearningPath(Wire):
    status: Literal['ready', 'syncing']
    release: ContentRelease
    target_node_id: Id
    target_view_version: Hash | None
    plan_version: Hash
    graph_backend: Literal['json', 'neo4j']
    degraded: bool
    nodes: list[PathNode]
    path_node_ids: list[Id]
    edges: list[Relation]
    sources: list[Source]
    recommendation: Recommendation


class ChapterNode(PathNode):
    definition: str
    expression: str | None
    conditions: str | None = None
    topic_id: Id | None = None
    big_idea_ids: list[Id] = []
    is_external: bool = False
    source_ids: list[Id]


class MapGroupSummary(Wire):
    id: Id
    name: str
    zh_name: str | None = None
    description: str
    kind: Literal['topic', 'big_idea']
    node_count: int
    mastered_count: int
    practicing_count: int
    verify_count: int
    unassessed_count: int
    top_bottleneck_id: Id | None = None
    top_bottleneck_label: str | None = None


class ChapterMap(Wire):
    status: Literal['ready', 'syncing']
    release: ContentRelease
    default_node_id: Id
    filter_topic_id: Id | None = None
    filter_big_idea_id: Id | None = None
    nodes: list[ChapterNode]
    edges: list[Relation]
    sources: list[Source]
    chapters: list[MapGroupSummary] = []
    big_ideas: list[MapGroupSummary] = []


class LearningPathService:
    def __init__(self, retrieval, learner_states, *, items=None, clock=None, hybrid_retriever=None):
        self.retrieval = retrieval
        self.learner_states = learner_states
        self.items = tuple(load_items() if items is None else items)
        self.clock = clock or (lambda: datetime.now(timezone.utc))
        self.hybrid_retriever = hybrid_retriever

    async def _impact_map(self, scope) -> dict[str, int]:
        if self.hybrid_retriever is None:
            return {}
        try:
            impact, _, _ = await self.hybrid_retriever.downstream_impact_map(scope)
            return impact
        except Exception:
            return {}

    async def _course_paths(self, scope, package, target):
        if package.release_version != '1.0.0' or target != TARGET:
            evidence = await self.retrieval.prerequisite_paths(scope, target)
            return evidence.paths, {edge.id: edge for edge in evidence.relations}, evidence

        relations = {(r.source, r.target, r.type) for r in package.relations}
        if not set(REVIEWED_PATH) <= relations or not {TARGET, APPLICATION, PREREQUISITE} <= scope.resources:
            evidence = await self.retrieval.read(scope, TARGET)
            return [], {}, evidence
        evidence = await self.retrieval.expand(
            scope, TARGET, [kind for _, _, kind in REVIEWED_PATH], direction='in', hops=2,
        )
        edges = {(edge.source, edge.target, edge.type): edge for edge in evidence.relations}
        if not set(REVIEWED_PATH) <= edges.keys():
            raise ContentError('Reviewed path could not be recovered from the current graph')
        path = [edges[key] for key in REVIEWED_PATH]
        return [PrerequisitePath(node_ids=[PREREQUISITE, APPLICATION, TARGET],
                                 edge_ids=[edge.id for edge in path])], {e.id: e for e in path}, evidence

    def _has_curated_items(self, node_id: str) -> bool:
        return any(item.nodeId == node_id for item in self.items)

    def _available(self, node_id, view, allowed, *, probes_only=False, available_by_node=None):
        items = [item for item in self.items if item.nodeId == node_id and
                 (not probes_only or item.purpose == 'probe')]
        if items:
            offered = [item for item in items if allowed is None or item.questionId in allowed]
            seen = {obs.question_id for obs in view.observations}
            return offered, [item.questionId for item in offered if item.questionId not in seen]
        if available_by_node and not probes_only:
            open_ids = [qid for qid in available_by_node.get(node_id, ())
                        if allowed is None or qid in allowed]
            seen = {obs.question_id for obs in view.observations}
            return open_ids, [qid for qid in open_ids if qid not in seen]
        return [], []

    def _prerequisite_evidence(self, view, now):
        if view.mastery.confidence == 'verify':
            return None
        editions = {(i.questionId, i.contentVersion) for i in self.items
                    if i.nodeId == view.node_id}
        if editions:
            observed = [o for o in view.observations if o.new_content
                        and (o.question_id, o.content_version) in editions
                        and (o.status == 'unassisted_success_observed'
                             or (o.status == 'incorrect_observed' and len(o.source_event_ids) == 2))]
        else:
            # Open-bank node without curated mastery_items: accept fresh independent new-content success
            observed = [o for o in view.observations if o.new_content
                        and o.status in {'unassisted_success_observed', 'incorrect_observed'}]
        if not observed:
            return None
        latest = max(observed, key=lambda o: instant(o.started_at))
        at = instant(latest.started_at)
        simultaneous = [o for o in observed if instant(o.started_at) == at]
        if any(o.status != 'unassisted_success_observed' for o in simultaneous):
            return None
        return latest if now - at < timedelta(days=view.review_after_days) else None

    async def _views(self, scope, state_ids, now, through_event_ids, settled_by_node):
        actor = scope.identity.actor_id
        views = {view.node_id: view for view in await self.learner_states.read_many(actor, state_ids, as_of=now)}
        if set(views) != state_ids or any(view.student_id != actor for view in views.values()):
            raise ContentError('Incomplete or incorrectly bound learning projection')
        covered = {ref for view in views.values() for obs in view.observations for ref in obs.source_event_ids}
        required = through_event_ids if settled_by_node is None else [
            event for node in state_ids for event in settled_by_node.get(node, ())]
        return views, not set(required) <= covered

    def _node(self, node, view, allowed, syncing, *, impact_map=None, available_by_node=None):
        items, candidates = self._available(node.id, view, allowed, available_by_node=available_by_node)
        return PathNode(
            id=node.id, label=node.name, zh_name=node.zh_name, type=node.type,
            view_version=None if syncing else view.view_version,
            demonstrated_status='unknown' if syncing else view.demonstrated_status,
            mastery_level='unassessed' if syncing else view.mastery.level,
            mastery_confidence='limited' if syncing else view.mastery.confidence,
            assessment_availability='pending' if syncing else (
                'available' if candidates else 'exhausted' if items else 'unavailable'),
            downstream_impact=(impact_map or {}).get(node.id, 0),
        )

    async def chapter(self, scope, *, through_event_ids=(), settled_by_node=None, available_question_ids=None,
                      available_by_node=None, topic_id=None, big_idea_id=None):
        package = self.retrieval.validate_scope(scope)
        all_nodes = [node for node in package.nodes if node.id in scope.resources]
        all_by_id = {node.id: node for node in all_nodes}
        all_node_ids = set(all_by_id)
        views, syncing = await self._views(scope, all_node_ids, self.clock(), through_event_ids, settled_by_node)
        impact_map = await self._impact_map(scope)
        allowed = None if available_question_ids is None else set(available_question_ids)

        # Build Topic ownership & BigIdea membership maps across the release
        topic_of: dict[str, str] = {}
        topic_members: dict[str, list[str]] = {}
        big_ideas_of: dict[str, list[str]] = {}
        big_idea_members: dict[str, list[str]] = {}
        for edge in package.relations:
            if not ({edge.source, edge.target} <= all_node_ids):
                continue
            if edge.type == 'BELONGS_TO' and all_by_id[edge.target].type == 'Topic':
                topic_of[edge.source] = edge.target
                topic_members.setdefault(edge.target, []).append(edge.source)
            elif edge.type == 'EXEMPLIFIES' and all_by_id[edge.target].type == 'BigIdea':
                big_ideas_of.setdefault(edge.source, []).append(edge.target)
                big_idea_members.setdefault(edge.target, []).append(edge.source)

        def build_group_summary(group_node, member_ids: list[str], kind: Literal['topic', 'big_idea']) -> MapGroupSummary:
            uniq = sorted(set(member_ids))
            mastered = practicing = verify = unassessed = 0
            for mid in uniq:
                v = views[mid]
                if syncing:
                    unassessed += 1
                elif v.mastery.confidence == 'verify':
                    verify += 1
                elif v.mastery.level == 'proficient' or v.demonstrated_status == 'unassisted_success_observed':
                    mastered += 1
                elif v.observations:
                    practicing += 1
                else:
                    unassessed += 1
            top_id = None
            top_label = None
            if uniq:
                top_id = max(uniq, key=lambda mid: (impact_map.get(mid, 0), mid))
                top_node = all_by_id[top_id]
                top_label = top_node.zh_name or top_node.name
            return MapGroupSummary(
                id=group_node.id,
                name=group_node.name,
                zh_name=group_node.zh_name,
                description=group_node.definition,
                kind=kind,
                node_count=len(uniq),
                mastered_count=mastered,
                practicing_count=practicing,
                verify_count=verify,
                unassessed_count=unassessed,
                top_bottleneck_id=top_id,
                top_bottleneck_label=top_label,
            )

        topic_nodes = sorted((n for n in all_nodes if n.type == 'Topic'), key=lambda n: n.id)
        big_idea_nodes = sorted((n for n in all_nodes if n.type == 'BigIdea'), key=lambda n: n.id)
        chapters = [build_group_summary(t, topic_members.get(t.id, []), 'topic') for t in topic_nodes]
        big_ideas = [build_group_summary(b, big_idea_members.get(b.id, []), 'big_idea') for b in big_idea_nodes]

        # Optional Level-2 Subgraph Filtering (by Topic or BigIdea)
        external_ids: set[str] = set()
        if topic_id is not None:
            if topic_id not in all_by_id or all_by_id[topic_id].type != 'Topic':
                raise ContentError('Unknown topic filter')
            primary_ids = set(topic_members.get(topic_id, ()))
            # Include 1-hop cross-chapter pedagogical bridges (PREREQUISITE_OF / CONTRASTED_WITH / EQUIVALENT_ROUTE)
            bridge_types = {'PREREQUISITE_OF', 'CONTRASTED_WITH', 'EQUIVALENT_ROUTE'}
            for edge in package.relations:
                if edge.type not in bridge_types or not ({edge.source, edge.target} <= all_node_ids):
                    continue
                if edge.source in primary_ids and edge.target not in primary_ids and all_by_id[edge.target].type not in {'Topic', 'BigIdea'}:
                    external_ids.add(edge.target)
                elif edge.target in primary_ids and edge.source not in primary_ids and all_by_id[edge.source].type not in {'Topic', 'BigIdea'}:
                    external_ids.add(edge.source)
            selected_ids = primary_ids | external_ids
            nodes = [all_by_id[nid] for nid in sorted(selected_ids)]
            edges = [
                edge for edge in package.relations
                if {edge.source, edge.target} <= selected_ids
                and (edge.source in primary_ids or edge.target in primary_ids)
                and edge.type != 'BELONGS_TO'
            ]
        elif big_idea_id is not None:
            if big_idea_id not in all_by_id or all_by_id[big_idea_id].type != 'BigIdea':
                raise ContentError('Unknown big idea filter')
            primary_ids = set(big_idea_members.get(big_idea_id, ()))
            selected_ids = primary_ids
            nodes = [all_by_id[nid] for nid in sorted(selected_ids)]
            edges = [
                edge for edge in package.relations
                if {edge.source, edge.target} <= selected_ids and edge.type != 'BELONGS_TO'
            ]
        else:
            selected_ids = all_node_ids
            nodes = all_nodes
            edges = [edge for edge in package.relations if {edge.source, edge.target} <= selected_ids]

        source_ids = {source for item in [*nodes, *edges] for source in item.source_ids}
        default_node_id = (
            TARGET if TARGET in selected_ids
            else (max(selected_ids, key=lambda nid: (impact_map.get(nid, 0), nid)) if selected_ids else sorted(all_node_ids)[0])
        )
        return ChapterMap(
            status='syncing' if syncing else 'ready',
            release=scope.content_release,
            default_node_id=default_node_id,
            filter_topic_id=topic_id,
            filter_big_idea_id=big_idea_id,
            nodes=[
                ChapterNode(
                    **self._node(node, views[node.id], allowed, syncing,
                                 impact_map=impact_map, available_by_node=available_by_node).model_dump(),
                    definition=node.definition,
                    expression=node.expression,
                    conditions=node.conditions,
                    topic_id=topic_of.get(node.id),
                    big_idea_ids=sorted(set(big_ideas_of.get(node.id, ()))),
                    is_external=node.id in external_ids,
                    source_ids=node.source_ids,
                )
                for node in nodes
            ],
            edges=edges,
            sources=[source for source in package.sources if source.id in source_ids],
            chapters=chapters,
            big_ideas=big_ideas,
        )

    async def read(self, scope, target_node_id=TARGET, *, through_event_ids=(), settled_by_node=None,
                   available_question_ids=None, available_by_node=None, as_of=None):
        if target_node_id not in scope.resources:
            raise ContentError('Target outside the reviewed chapter')
        now = as_of if as_of is not None else self.clock()
        package = self.retrieval.validate_scope(scope)
        paths, relations, graph = await self._course_paths(scope, package, target_node_id)
        impact_map = await self._impact_map(scope)
        is_full_subject = package.package_id == 'as-physics'
        if is_full_subject and impact_map:
            # Strategy 3: Rank unresolved prerequisite paths by highest downstream bottleneck impact first
            paths = sorted(paths, key=lambda path: (-impact_map.get(path.node_ids[0], 0), len(path.edge_ids), path.node_ids))
        else:
            paths = sorted(paths, key=lambda path: (len(path.edge_ids), path.node_ids))
        state_ids = {target_node_id, *(node for path in paths for node in path.node_ids)}
        if package.release_version == '1.0.0':
            state_ids |= {PREREQUISITE} & scope.resources
        views, syncing = await self._views(scope, state_ids, now, through_event_ids, settled_by_node)
        allowed = None if available_question_ids is None else set(available_question_ids)
        target = views[target_node_id]
        recommendation, selected_path = self._recommend(
            target, paths, views, allowed, syncing, now,
            legacy=package.release_version == '1.0.0',
            full_subject=is_full_subject,
            available_by_node=available_by_node,
        )
        path = selected_path.node_ids if selected_path else []
        edges = [relations[edge] for edge in selected_path.edge_ids] if selected_path else []
        by_id = {node.id: node for node in package.nodes}
        nodes = [
            self._node(by_id[node], views[node], allowed, syncing,
                       impact_map=impact_map, available_by_node=available_by_node)
            for node in (path or [target_node_id])
        ]
        source_ids = {source for edge in edges for source in edge.source_ids}
        if recommendation.action == 'learn_prerequisite_first':
            source_ids.update(by_id[recommendation.node_id].source_ids)
        sources = [source for source in graph.sources if source.id in source_ids]
        payload = dict(status='syncing' if syncing else 'ready', release=scope.content_release,
                       target_node_id=target_node_id, target_view_version=None if syncing else target.view_version,
                       graph_backend=graph.backend, degraded=graph.degraded,
                       nodes=nodes, path_node_ids=path, edges=edges, sources=sources, recommendation=recommendation)
        output = LearningPath(**payload, plan_version='0' * 64)
        version = digest({'policy': POLICY_VERSION, 'student': scope.identity.actor_id,
                          'views': {node: view.view_version for node, view in views.items()} if not syncing else {},
                          'path': output.model_dump(exclude={'plan_version'})})
        return output.model_copy(update={'plan_version': version})

    def _recommend(self, target, paths, views, allowed, syncing, now, legacy, *,
                   full_subject=False, available_by_node=None):
        node_id = target.node_id
        context_path = paths[0] if paths else None
        if syncing:
            return Recommendation(action='no_probe', node_id=node_id,
                                  reason='evidence_pending', evidence_episode_ids=[]), context_path
        evidence = target.mastery.evidence_episode_ids[-4:]
        curated = self._has_curated_items(node_id)
        open_struggle = (
            full_subject and not curated
            and target.demonstrated_status in {'incorrect_observed', 'mixed', 'assisted_success'}
        )
        if target.mastery.confidence != 'verify' and not open_struggle:
            return Recommendation(action='not_needed', node_id=node_id, reason='no_pending_verification',
                                  evidence_episode_ids=evidence), context_path
        branch = open_struggle or bool({'reported_concern', 'assessment_conflict'} & set(target.mastery.reason_codes))
        prior, lesson = None, None
        verified = {node: self._prerequisite_evidence(view, now)
                    for node, view in views.items() if branch and node != node_id}
        for path in paths if branch else ():
            if any(verified[node] for node in path.node_ids[1:-1]):
                continue
            pre = views[path.node_ids[0]]
            direct = verified[pre.node_id]
            if direct:
                if prior is None:
                    prior, context_path = direct, path
                continue
            pre_curated = self._has_curated_items(pre.node_id)
            _, candidates = self._available(
                pre.node_id, pre, allowed,
                probes_only=pre_curated,
                available_by_node=available_by_node,
            )
            if candidates:
                return Recommendation(action='probe_prerequisite', node_id=pre.node_id,
                    question_id=candidates[0], reason='check_prerequisite', evidence_episode_ids=evidence), path
            if lesson is None and not legacy and pre.mastery.level == 'unassessed':
                lesson = path
        question = target.mastery.next_probe_question_id
        _, candidates = self._available(
            node_id, target, allowed,
            probes_only=legacy,
            available_by_node=available_by_node,
        )
        if question and question in candidates:
            reason = 'prerequisite_verified' if prior else 'verify_target'
            return Recommendation(action='probe_target', node_id=node_id, question_id=question, reason=reason,
                                  evidence_episode_ids=([prior.episode_id] if prior else evidence)), context_path
        if open_struggle and candidates:
            reason = 'prerequisite_verified' if prior else 'verify_target'
            return Recommendation(action='probe_target', node_id=node_id, question_id=candidates[0], reason=reason,
                                  evidence_episode_ids=([prior.episode_id] if prior else evidence)), context_path
        if lesson is not None:
            return Recommendation(action='learn_prerequisite_first', node_id=lesson.node_ids[0],
                                  reason='learn_prerequisite', evidence_episode_ids=evidence), lesson
        return Recommendation(action='no_probe', node_id=node_id, reason='no_reviewed_probe',
                              evidence_episode_ids=evidence), context_path
