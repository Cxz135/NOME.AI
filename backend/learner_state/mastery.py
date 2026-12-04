"""Versioned mastery rules over verified, settled learning facts."""
from collections import defaultdict
from datetime import datetime, timedelta
from itertools import groupby
from pathlib import Path

from pydantic import TypeAdapter

from learning_evidence.contracts import Attempt, Help, TutorHelp
from .contracts import MasteryItem, MasteryState


ITEMS_PATH = Path(__file__).resolve().parents[1] / 'tutor_app' / 'mastery_items.json'
RULE_VERSION = 'rule-mastery-v1'


def load_items():
    return tuple(TypeAdapter(list[MasteryItem]).validate_json(ITEMS_PATH.read_bytes())) if ITEMS_PATH.exists() else ()


def instant(value):
    return datetime.fromisoformat(value.replace('Z', '+00:00'))


def _qualifications(items, observations, grouped, *, as_of):
    """Use the earliest exposure for each reviewed variant group, even if unfinished."""
    by_version = {(i.questionId, i.contentVersion): i for i in items}
    group_exposures = defaultdict(dict)
    for episode_id, events in grouped.items():
        for event in events:
            item = by_version.get((event.questionId, event.contentVersion))
            if item is None or item.nodeId != event.knowledgeNodeId:
                continue
            if not isinstance(event.payload, (Attempt, Help, TutorHelp)):
                continue
            at = instant(event.occurredAt)
            if at <= as_of:
                previous = group_exposures[item.group].get(episode_id, at)
                group_exposures[item.group][episode_id] = min(previous, at)

    qualified = []
    for obs in observations:
        item = by_version.get((obs.question_id, obs.content_version))
        if item is None or not obs.new_content:
            continue
        started = instant(obs.started_at)
        exposures = group_exposures[item.group]
        if {episode_id for episode_id, at in exposures.items() if at <= started} != {obs.episode_id}:
            continue
        attempts = [e.payload for e in grouped[obs.episode_id] if isinstance(e.payload, Attempt)]
        # A single recorded assessment avoids treating a wrong-answer hint loop
        # as either new mastery or an independently confirmed regression.
        if len(attempts) != 1 or attempts[0].assistance != 'none_recorded':
            continue
        qualified.append((started, obs.episode_id, item, attempts[0].verdict))
    return sorted(qualified, key=lambda q: (q[0], q[1])), group_exposures


def project_mastery(items, observations, grouped, concern, *, as_of, review_after_days):
    level = 'practicing' if observations else 'unassessed'
    qualified, exposures = _qualifications(items, observations, grouped, as_of=as_of)
    reserved_groups = {i.group for i in items if i.purpose == 'probe'}
    concern_at = instant(concern.saved_at) if concern else None
    streak, failures, demonstrated = [], [], []
    review_pass = None
    last_positive = None
    downgraded = False
    for started, simultaneous in groupby(qualified, key=lambda q: q[0]):
        batch = list(simultaneous)
        if len({q[3] for q in batch}) > 1:
            # Concurrent opposite outcomes cannot manufacture a consecutive run.
            streak.clear()
            if level == 'proficient':
                failures = [next(q[1] for q in batch if q[3] == 'incorrect')]
            continue
        for _, episode_id, item, verdict in batch:
            if verdict == 'correct':
                last_positive = started
                failures.clear()
                if item.purpose == 'assessment':
                    streak = [*streak[-2:], episode_id]
                    if len(streak) == 3:
                        level, demonstrated, downgraded = 'proficient', list(streak), False
                if concern_at is not None and started > concern_at:
                    holdout_available = any(
                        not any(at < started for at in exposures[g].values()) for g in reserved_groups
                    )
                    if item.purpose == 'probe' or not holdout_available:
                        review_pass = episode_id
            else:
                if item.purpose == 'assessment':
                    streak.clear()
                if level == 'proficient':
                    failures.append(episode_id)
                    if len(failures) == 2:
                        level, downgraded = 'practicing', True
                        streak.clear()

    reasons = ['independent_successes'] if level == 'proficient' else ['insufficient_assessments']
    if failures:
        reasons.append('assessment_conflict')
    if downgraded:
        reasons.append('downgraded_after_conflicts')
    if concern and not review_pass:
        reasons.append('reported_concern')
    elif review_pass:
        reasons.append('verification_passed')
    if level == 'proficient' and last_positive is not None and as_of - last_positive >= timedelta(days=review_after_days):
        reasons.append('retention_due')
    verify = any(reason in reasons for reason in ('assessment_conflict', 'reported_concern', 'retention_due'))
    confidence = 'verify' if verify else ('current' if level == 'proficient' else 'limited')
    unseen = (i for i in items if not exposures[i.group])
    candidates = sorted(unseen, key=lambda i: 0 if i.purpose == 'probe' else 1) if verify else []
    sources = [*demonstrated, *streak, *failures, *([review_pass] if review_pass else [])]
    if not sources:
        sources = [o.episode_id for o in observations[-3:]]
    return MasteryState(level=level, score=80 if level == 'proficient' else None,
                       confidence=confidence, reason_codes=reasons,
                       evidence_episode_ids=list(dict.fromkeys(sources)),
                       next_probe_question_id=candidates[0].questionId if candidates else None)
