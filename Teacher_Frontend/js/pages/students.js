/** Student list backed only by Agent-produced learning profiles. */

Pages.students = async function() {
  let students;
  try {
    students = await API.getStudents();
  } catch (error) {
    return renderTeacherDataUnavailable(error);
  }

  return `
    <div class="topbar">
      <div class="topbar-left"><div>
        <h1 class="page-title">${I18n.isZh() ? '学生' : 'Students'}</h1>
        <div class="page-subtitle">${I18n.isZh() ? '只展示已产生长期学习画像的学生' : 'Only students with an evidence-backed learning profile are shown'}</div>
      </div></div>
      <div class="topbar-right">${App.renderLangToggle()}</div>
    </div>
    <div class="page"><p class="card">历史学生资料 · 只读；旧画像已停止更新。</p>
      ${students.length === 0 ? `
        <div class="empty-state">
          <div class="empty-state-icon">${Icons.users}</div>
          <div class="empty-state-title">${I18n.isZh() ? '暂无学生画像' : 'No student profiles yet'}</div>
          <div class="empty-state-desc">${I18n.isZh() ? '学生完成有效学习事件后才会出现在这里。' : 'A profile appears after the student produces valid learning evidence.'}</div>
        </div>` : `
        <div class="student-grid stagger" style="display:grid;grid-template-columns:repeat(2,1fr);gap:1rem">
          ${students.map(renderRealStudentCard).join('')}
        </div>`}
    </div>`;
};

function renderRealStudentCard(student) {
  const accuracy = student.accuracy == null ? '—' : Math.round(student.accuracy * 100) + '%';
  const pressure = student.pressureIndex == null ? '—' : student.pressureIndex;
  return `
    <div class="card card-interactive" data-student-id="${escapeHtml(student.id)}" onclick="openStudentProfile(this.dataset.studentId)">
      <div style="display:flex;justify-content:space-between;gap:1rem">
        <div><div style="font-size:1rem;font-weight:600;color:var(--deep-ink)">${escapeHtml(student.name)}</div><div class="text-secondary mono" style="font-size:0.75rem;margin-top:0.25rem">${escapeHtml(student.id)}</div></div>
        <div style="text-align:right"><div class="mono" style="font-size:1.5rem;font-weight:700;color:var(--deep-teal)">${accuracy}</div><div class="label-sm">${I18n.isZh() ? '正确率' : 'ACCURACY'}</div></div>
      </div>
      <div style="display:flex;gap:0.5rem;flex-wrap:wrap;margin-top:1rem">
        ${student.tags.map(tag => `<span class="tag-pill" title="${escapeHtml(tag.evidence)}">${escapeHtml(tag.label)} <span class="tag-pill-confidence">${tag.confidence}%</span></span>`).join('') || `<span class="text-secondary" style="font-size:0.75rem">${I18n.isZh() ? '暂无标签' : 'No tags'}</span>`}
      </div>
      <div style="display:flex;justify-content:space-between;margin-top:1rem;padding-top:0.75rem;border-top:1px solid var(--whisper-line);font-size:0.75rem">
        <span class="text-secondary">${I18n.isZh() ? '答题' : 'Answered'}: <span class="mono">${student.totalAnswered}</span></span>
        <span class="text-secondary">${I18n.isZh() ? '压力指数' : 'Pressure'}: <span class="mono">${pressure}</span></span>
      </div>
    </div>`;
}

function renderTeacherDataUnavailable(error) {
  return `
    <div class="topbar"><div class="topbar-left"><h1 class="page-title">${I18n.isZh() ? '学生' : 'Students'}</h1></div></div>
    <div class="page"><p class="card">历史学生资料 · 只读；旧画像已停止更新。</p><div class="empty-state">
      <div class="empty-state-icon">${Icons.alertCircle}</div>
      <div class="empty-state-title">${I18n.isZh() ? '真实学生数据暂不可用' : 'Student data is unavailable'}</div>
      <div class="empty-state-desc">${escapeHtml(error?.message || '')}</div>
    </div></div>`;
}

window.openStudentProfile = function(studentId) {
  Router.navigate('student-profile?studentId=' + encodeURIComponent(studentId));
};
