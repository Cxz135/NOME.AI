import { z } from 'zod'

const id = z.string().min(1).max(150)
const hash = z.string().regex(/^[0-9a-f]{64}$/)
const release = z.strictObject({ package_id: id, release_version: id, manifest_hash: hash })
const node = z.strictObject({
  id, label: z.string().min(1), zh_name: z.string().nullable().optional(),
  type: z.string().min(1), view_version: hash.nullable(),
  demonstrated_status: z.string(),
  mastery_level: z.enum(['unassessed', 'practicing', 'proficient']),
  mastery_confidence: z.enum(['limited', 'current', 'verify']),
  assessment_availability: z.enum(['available', 'exhausted', 'unavailable', 'pending']),
  downstream_impact: z.number().int().nonnegative().optional(),
})
const relation = z.strictObject({
  id, source: id, target: id, type: id, basis: id, source_ids: z.array(id),
  note: z.string().nullable().optional(),
})
const source = z.object({ id, text: z.string() }).passthrough()

const mapGroupSummary = z.strictObject({
  id,
  name: z.string().min(1),
  zh_name: z.string().nullable().optional(),
  description: z.string(),
  kind: z.enum(['topic', 'big_idea']),
  node_count: z.number().int().nonnegative(),
  mastered_count: z.number().int().nonnegative(),
  practicing_count: z.number().int().nonnegative(),
  verify_count: z.number().int().nonnegative(),
  unassessed_count: z.number().int().nonnegative(),
  top_bottleneck_id: id.nullable().optional(),
  top_bottleneck_label: z.string().nullable().optional(),
})

export const learningPathSchema = z.strictObject({
  status: z.enum(['ready', 'syncing']),
  release,
  target_node_id: id,
  target_view_version: hash.nullable(),
  plan_version: hash,
  graph_backend: z.enum(['json', 'neo4j']),
  degraded: z.boolean(),
  nodes: z.array(node).max(3),
  path_node_ids: z.array(id).max(3),
  edges: z.array(relation.extend({ type: z.enum(['PREREQUISITE_OF', 'REQUIRES_SKILL']) })).max(2),
  sources: z.array(source),
  recommendation: z.strictObject({
    action: z.enum(['probe_prerequisite', 'probe_target', 'learn_prerequisite_first', 'no_probe', 'not_needed']),
    node_id: id, question_id: id.nullable(), reason: z.string(), evidence_episode_ids: z.array(id),
  }),
})

export const chapterMapSchema = z.strictObject({
  status: z.enum(['ready', 'syncing']),
  release,
  default_node_id: id,
  filter_topic_id: id.nullable().optional(),
  filter_big_idea_id: id.nullable().optional(),
  nodes: z.array(node.extend({
    definition: z.string(),
    expression: z.string().nullable(),
    conditions: z.string().nullable().optional(),
    topic_id: id.nullable().optional(),
    big_idea_ids: z.array(id).optional(),
    is_external: z.boolean().optional(),
    source_ids: z.array(id),
  })).min(1),
  edges: z.array(relation),
  sources: z.array(source),
  chapters: z.array(mapGroupSummary).optional(),
  big_ideas: z.array(mapGroupSummary).optional(),
})

export const nextQuestionPlanSchema = z.strictObject({
  question_id: id.nullable(),
  strategy: z.enum([
    'prerequisite_repair', 'same_node_verification', 'same_node_variant',
    'contrast_discrimination', 'co_tested_synthesis', 'same_topic_progression', 'fallback',
  ]),
  target_node_id: id.nullable().optional(),
  target_node_name: z.string().nullable().optional(),
  target_node_zh_name: z.string().nullable().optional(),
  reason: z.string(),
  relation_note: z.string().nullable().optional(),
  backend: z.enum(['json', 'neo4j']).optional(),
})
