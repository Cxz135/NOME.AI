const readableNode = (nodeId) => nodeId
  .split('-')
  .filter(Boolean)
  .map((part) => part[0]?.toUpperCase() + part.slice(1))
  .join(' ')

export function buildCoachAssessment(session) {
  const byNode = new Map()
  const seenNodeFamilies = new Set()
  for (const question of session?.questions ?? []) {
    const evidence = question.result?.knowledgeEvidence
    for (const item of evidence?.nodeEvidences ?? []) {
      if (item.role !== 'primary') continue
      const familyId = question.questionFamilyId ?? question.id
      const independenceKey = `${item.nodeId}:${familyId}`
      if (seenNodeFamilies.has(independenceKey)) continue
      seenNodeFamilies.add(independenceKey)
      const current = byNode.get(item.nodeId) ?? {
        nodeId: item.nodeId,
        label: readableNode(item.nodeId),
        weightedMastery: 0,
        totalWeight: 0,
        confidenceProduct: 1,
        questionIds: [],
        summaries: [],
      }
      const weight = Math.max(0.01, item.confidence)
      current.weightedMastery += item.localMastery * weight
      current.totalWeight += weight
      // Independent episode confidence accumulates but never jumps to 1.
      current.confidenceProduct *= 1 - item.confidence * 0.5
      current.questionIds.push(question.id)
      if (evidence.summary) current.summaries.push(evidence.summary)
      byNode.set(item.nodeId, current)
    }
  }

  const nodes = [...byNode.values()].map((item) => ({
    nodeId: item.nodeId,
    label: item.label,
    mastery: item.weightedMastery / item.totalWeight,
    confidence: 1 - item.confidenceProduct,
    evidenceCount: item.questionIds.length,
    questionIds: [...new Set(item.questionIds)],
    summaries: [...new Set(item.summaries)],
  }))
  const strong = nodes
    .filter(({ mastery }) => mastery >= 0.65)
    .sort((a, b) => b.mastery - a.mastery)
  const needsWork = nodes
    .filter(({ mastery }) => mastery < 0.65)
    .sort((a, b) => a.mastery - b.mastery || b.confidence - a.confidence)

  let interpretation = 'Not enough node-level evidence was produced for this session.'
  if (nodes.length > 0) {
    const strongText = strong.length > 0
      ? `You showed stronger evidence on ${strong.slice(0, 2).map(({ label }) => label).join(' and ')}.`
      : 'This set did not yet produce a clearly strong knowledge signal.'
    const weakText = needsWork.length > 0
      ? `${needsWork[0].label} should be verified next${needsWork[0].confidence < 0.6 ? ' because confidence is still limited' : ''}.`
      : 'No immediate weak node needs intervention.'
    interpretation = `${strongText} ${weakText}`
  }

  return { nodes, strong, needsWork, interpretation, target: needsWork[0] ?? null }
}
