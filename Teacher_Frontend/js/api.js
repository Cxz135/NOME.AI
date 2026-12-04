/** Teacher API adapter. Every value shown by the UI comes from a service. */

const API_BASE = 'http://localhost:3002/api/v1/teacher';

async function apiFetch(path, options = {}) {
  const res = await fetch(`${API_BASE}${path}`, options);
  const payload = await res.json().catch(() => null);
  if (!res.ok) throw new Error(payload?.message || `API ${res.status}: ${path}`);
  if (!payload || payload.code !== 0) throw new Error(payload?.message || `Invalid API response: ${path}`);
  return payload.data;
}

const API = {
  getInsightsStudents() {
    return apiFetch('/insights/students');
  },

  getInsightsStudent(studentId) {
    return apiFetch('/insights/students/' + encodeURIComponent(studentId));
  },

  getInsightsTags(studentId) {
    const suffix = studentId ? '?studentId=' + encodeURIComponent(studentId) : '';
    return apiFetch('/insights/tags' + suffix);
  },

  getInsightsReports(studentId, period) {
    const params = new URLSearchParams();
    if (studentId) params.set('studentId', studentId);
    if (period) params.set('period', period);
    const suffix = params.toString() ? '?' + params.toString() : '';
    return apiFetch('/insights/reports' + suffix);
  },

  async getInsights() {
    const [students, tags, reports] = await Promise.all([
      this.getInsightsStudents(),
      this.getInsightsTags(),
      this.getInsightsReports(),
    ]);
    return { students, tags, reports };
  },

  async getStudents() {
    const [students, tags] = await Promise.all([
      this.getInsightsStudents(),
      this.getInsightsTags(),
    ]);
    return students.map(student => ({
      ...student,
      tags: tags.filter(tag => tag.studentId === student.id),
    }));
  },

  async getStudentDetail(studentId) {
    const [student, tags, reports] = await Promise.all([
      this.getInsightsStudent(studentId),
      this.getInsightsTags(studentId),
      this.getInsightsReports(studentId),
    ]);
    return { ...student, tags, reports };
  },

  recordStudentFeedback(studentId, feedback) {
    return apiFetch('/students/' + encodeURIComponent(studentId) + '/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(feedback),
    });
  },
};
