"""Pure replay: no legacy scores, model judgments, or write-side effects."""
from collections import defaultdict
from datetime import datetime, timedelta, timezone
import hashlib
import json
import re

from learning_evidence.contracts import Attempt, Help, TutorHelp, Settled
from .contracts import EpisodeObservation, ExcludedEpisode, LearnerState, TeachingPreferences
from .mastery import RULE_VERSION, load_items, project_mastery


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)


def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def instant(value):
    return datetime.fromisoformat(value.replace('Z', '+00:00'))


def utc(value):
    if value.tzinfo is None or value.utcoffset() is None:
        raise ValueError('Timezone-aware as_of required')
    return value.astimezone(timezone.utc).isoformat().replace('+00:00', 'Z')


def replay(events, as_of):
    """Validate business sequence; a valid envelope alone is insufficient."""
    events = sorted(events, key=lambda e: e.seq)
    first = events[0]
    identity = lambda e: (e.studentId, e.practiceId, e.episodeId, e.questionId,
                          e.contentVersion, e.knowledgeNodeId, e.questionFamilyId, e.coverage)
    if any(identity(e) != identity(first) for e in events):
        return None, 'identity_conflict'
    settlements = [e for e in events if isinstance(e.payload, Settled)]
    if not settlements or [e.seq for e in events] != list(range(1, events[-1].seq + 1)):
        return None, 'incomplete'
    if len(settlements) != 1 or settlements[0] != events[-1]:
        return None, 'invalid_settlement_position'
    if len({e.commandId for e in events}) != len(events):
        return None, 'duplicate_command'
    times = [instant(e.occurredAt) for e in events]
    if any(a > b for a, b in zip(times, times[1:])):
        return None, 'non_monotonic_time'
    if times[-1] > as_of:
        return None, 'after_as_of'
    attempts, help_seqs = [], []
    for e in events[:-1]:
        p = e.payload
        if isinstance(p, (Help,TutorHelp)):
            help_seqs.append(e.seq)
        elif isinstance(p, Attempt):
            if p.ordinal != len(attempts) + 1 or p.priorHelpSeqs != help_seqs:
                return None, 'invalid_attempt_provenance'
            expected = 'help_available' if help_seqs else 'none_recorded'
            if p.assistance not in {expected, 'unknown'}:
                return None, 'invalid_assistance'
            attempts.append(e)
    p = events[-1].payload
    if (not attempts or p.attemptCount != len(attempts) or p.helpCount != len(help_seqs)
            or p.latestVerdict != attempts[-1].payload.verdict
            or p.latestAssistance != attempts[-1].payload.assistance):
        return None, 'invalid_settlement_summary'
    last = attempts[-1].payload
    if last.verdict == 'incorrect':
        status = 'incorrect_observed'
    elif last.assistance == 'unknown':
        status = 'assistance_unknown_success'
    elif last.assistance == 'help_available':
        status = 'assisted_success'
    elif len(attempts) > 1:
        status = 'retry_success'
    else:
        status = 'unassisted_success_observed'
    # Only this known importer namespace claims exact-content grouping.
    family = first.questionFamilyId
    if family is not None and not re.fullmatch(r'qf-exact-v1-[a-f0-9]{16}', family):
        family = None
    return EpisodeObservation(episode_id=first.episodeId, question_id=first.questionId,
        content_version=first.contentVersion, family_id=family,
        source_event_ids=[e.eventId for e in events], started_at=first.occurredAt,
        observed_at=events[-1].occurredAt, status=status, original_status=status,
        first_verdict=attempts[0].payload.verdict, latest_verdict=last.verdict), None


class LearnerStateProjector:
    VERSION = 'learner-observations-v2'

    def __init__(self, review_after_days=7, *, mastery_items=None):
        if type(review_after_days) is not int or review_after_days <= 0:
            raise ValueError('Positive review interval required')
        self.review_after_days = review_after_days
        self.mastery_items = tuple(load_items() if mastery_items is None else mastery_items)
        if len({(item.questionId, item.contentVersion) for item in self.mastery_items}) != len(self.mastery_items):
            raise ValueError('Duplicate assessment edition')

    def build(self, student_id, node_id, facts, hypotheses=(), *, as_of, preference=None, concern=None):
        as_of_text = utc(as_of)
        # Reject a foreign actor, never silently project them into this view.
        if any(e.studentId != student_id for e in facts):
            raise ValueError('Foreign student facts')
        if any(h.node_id != node_id for h in hypotheses):
            raise ValueError('Foreign node hypotheses')
        if concern and concern.draft.node_id != node_id:
            raise ValueError('Foreign concept concern')
        if concern and instant(concern.saved_at) > as_of:
            concern = None
        if preference and instant(preference.saved_at) > as_of:
            preference = None
        grouped = defaultdict(list)
        for e in facts:
            grouped[e.episodeId].append(e)
        observations, excluded = [], []
        relevant = []
        for eid, events in sorted(grouped.items()):
            nodes = {e.knowledgeNodeId for e in events}
            if node_id not in nodes and None not in nodes:
                continue
            relevant.extend(events)
            observation, reason = replay(events, as_of)
            if nodes != {node_id}:
                reason = 'unmapped' if nodes == {None} else 'identity_conflict'
            if reason:
                excluded.append(ExcludedEpisode(episode_id=eid, reason=reason,
                    source_event_ids=[e.eventId for e in sorted(events, key=lambda e:e.seq)]))
            else:
                observations.append(observation)
        observations.sort(key=lambda o: (instant(o.started_at), o.episode_id))
        # Connected components handle changed family keys on the SAME question ID.
        # A bridge must not retroactively create two independent content groups.
        parents = {}
        def root(x):
            parents.setdefault(x, x)
            while parents[x] != x:
                parents[x] = parents[parents[x]]
                x = parents[x]
            return x
        for o in observations:
            q = ('q', o.question_id)
            root(q)
            if o.family_id:
                parents[root(('f', o.family_id))] = root(q)
        groups = defaultdict(list)
        for o in observations:
            groups[root(('q', o.question_id))].append(o)
        new_observations = []
        valid_ids = {o.episode_id for o in observations}
        # An unsettled earlier exposure cannot award new coverage, but it can
        # invalidate a claim that later content was previously unseen.
        exposures = [e for e in relevant if e.episodeId not in valid_ids and instant(e.occurredAt)<=as_of]
        for members in groups.values():
            earliest = min(instant(o.started_at) for o in members)
            tied = sum(instant(o.started_at) == earliest for o in members) > 1
            prior_exposure = any(instant(e.occurredAt)<=earliest and any(
                e.questionId==o.question_id or (o.family_id is not None and e.questionFamilyId==o.family_id)
                for o in members) for e in exposures)
            for o in members:
                novel = instant(o.started_at) == earliest and not tied and not prior_exposure
                status = o.status
                if not novel and o.latest_verdict == 'correct':
                    status = 'repeated_success'
                new_observations.append(o.model_copy(update={'new_content':novel, 'status':status}))
        observations = sorted(new_observations, key=lambda o:(instant(o.observed_at), o.episode_id))
        status, probe, action = 'unknown', 'needed', 'request_new_attempt'
        if observations:
            # Different episodes with conflicting recent outcomes require another probe.
            # Wrong -> help -> correct WITHIN one episode remains assisted success.
            latest = max(instant(o.observed_at) for o in observations)
            recent = [o for o in observations if instant(o.observed_at) >= latest - timedelta(days=self.review_after_days)]
            last = observations[-1]
            status = last.status
            if len({o.latest_verdict for o in recent}) > 1 or len({o.status for o in recent if instant(o.observed_at)==latest}) > 1:
                status = 'mixed'
            action = {'incorrect_observed':'ask_reason', 'mixed':'discriminating_probe',
                'unassisted_success_observed':'extend_coverage'}.get(status, 'verify_unexposed_content')
            probe = 'needs_review' if status == 'mixed' else 'coverage_needed'
            if any(o.latest_verdict=='correct' for o in observations) and as_of-latest >= timedelta(days=self.review_after_days):
                probe, action = 'retention_due', 'delayed_retest'
        valid_sources = {ref for o in observations for ref in o.source_event_ids}
        active = sorted((h for h in hypotheses if h.status in {'candidate','confirmed'}
                         and set(h.source_event_ids) <= valid_sources), key=lambda h:h.inference_id)
        if any(h.status == 'disputed' and set(h.source_event_ids) <= valid_sources for h in hypotheses):
            action = 'clarify_reason'
        items = tuple(item for item in self.mastery_items if item.nodeId == node_id)
        mastery = project_mastery(items, observations, grouped, concern, as_of=as_of,
                                  review_after_days=self.review_after_days)
        preferences = TeachingPreferences(diagram_first=bool(preference and preference.draft.kind == 'diagram_first'))
        if 'verification_passed' in mastery.reason_codes and action == 'clarify_reason':
            action = 'extend_coverage'
        if 'reported_concern' in mastery.reason_codes or 'assessment_conflict' in mastery.reason_codes:
            probe, action = 'needs_review', 'discriminating_probe'
        elif 'retention_due' in mastery.reason_codes:
            probe, action = 'retention_due', 'delayed_retest'
        source_version = digest({'facts':[e.model_dump(exclude_none=True) for e in sorted(relevant,key=lambda e:e.eventId)],
            'hypotheses':[h.model_dump() for h in sorted(hypotheses,key=lambda h:h.inference_id)],
            'memory': [r.model_dump(exclude_none=True) for r in (preference, concern) if r],
            'mastery_rule': RULE_VERSION,
            'mastery_items': [item.model_dump() for item in items],
            'projector':self.VERSION, 'review_after_days':self.review_after_days})
        summary = f'观察：{status}；后续验证：{probe}；建议动作：{action}；内容覆盖：{len(groups)}。'
        if active:
            summary += ' 教学假设：' + '；'.join(f'{h.status}: {h.explanation}' for h in active)
        result = dict(student_id=student_id, node_id=node_id, projector_version=self.VERSION,
            source_version=source_version, as_of=as_of_text, review_after_days=self.review_after_days,
            demonstrated_status=status, probe_status=probe, next_action=action, content_coverage=len(groups),
            known_exact_groups=sum(any(o.family_id for o in members) for members in groups.values()),
            unknown_family_episodes=sum(o.family_id is None for o in observations),
            observations=[o.model_dump() for o in observations], excluded_episodes=[e.model_dump() for e in excluded],
            hypotheses=[h.model_dump() for h in active], hypothesis_revisions={h.inference_id:h.revision for h in hypotheses},
            summary=summary, mastery=mastery.model_dump(), preferences=preferences.model_dump())
        # as_of is audit metadata; only a time-driven STATE change invalidates the view.
        version = digest({k:v for k,v in result.items() if k!='as_of'})
        return LearnerState(**result, view_version=version)
