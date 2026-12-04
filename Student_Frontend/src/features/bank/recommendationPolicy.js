export function recommendationLimitForLearnerState(report) {
  if (!report) return 3
  if (report.studyLoad === 'heavy' || report.availableMinutes <= 30) return 1
  if (report.availableMinutes <= 60 || report.confidence === 'low') return 2
  return 3
}

export function recommendationPacingMessage(report, shown, total) {
  if (!report || total <= shown) return null
  if (shown === 1) return 'Showing one focused option to fit today’s check-in.'
  return `Showing ${shown} options to fit today’s available study time.`
}
