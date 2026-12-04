/** Evidence-backed student detail. No presentation-only mastery or scores. */

Pages['student-profile'] = async function() {
  const studentId = Router.params.get('studentId');
  if (!studentId) return Pages.notFound();

  let data;
  try {
    data = await API.getStudentDetail(studentId);
  } catch (error) {
    return renderTeacherDataUnavailable(error);
  }

  const accuracy = data.accuracy == null ? '—' : Math.round(data.accuracy * 100) + '%';
  const pressure = data.pressureIndex == null ? '—' : data.pressureIndex;

  return `
    <div class="topbar">
      <div class="topbar-left">
        <button class="icon-button" onclick="Router.navigate('students')">${Icons.arrowLeft}</button>
        <div><h1 class="page-title">${escapeHtml(data.name)}</h1><div class="page-subtitle mono">${escapeHtml(data.id)}</div></div>
      </div>
      <div class="topbar-right">${App.renderLangToggle()}</div>
    </div>
    <div class="page stagger">
      <section class="page-section">
        <div class="pending-grid">
          ${metricCard(I18n.isZh() ? '正确率' : 'Accuracy', accuracy)}
          ${metricCard(I18n.isZh() ? '答题量' : 'Answered', data.totalAnswered)}
          ${metricCard(I18n.isZh() ? '活跃天数' : 'Active days', data.activeDays)}
          ${metricCard(I18n.isZh() ? '压力指数' : 'Pressure index', pressure)}
        </div>
      </section>
      <section class="page-section two-col">
        <div style="display:flex;flex-direction:column;gap:1rem">
          ${textCard(I18n.isZh() ? '近期变化' : 'Recent change', data.recentNarrative)}
          ${textCard(I18n.isZh() ? '下节课重点' : 'Next focus', data.nextFocus)}
          ${textCard(I18n.isZh() ? '人工介入判断' : 'Human intervention', data.intervention)}
          <div class="card">
            <div class="card-header"><h2 class="card-title">${I18n.isZh() ? '动态标签' : 'Evidence tags'}</h2></div>
            ${data.tags.map(tag => `
              <div style="padding:0.75rem 0;border-bottom:1px solid var(--whisper-line)">
                <div style="display:flex;gap:0.5rem;align-items:center;flex-wrap:wrap"><span class="tag-pill">${escapeHtml(tag.label)}</span><span class="mono" style="font-size:0.75rem;color:var(--deep-teal)">${tag.confidence}%</span><span class="badge badge-neutral">${escapeHtml(tag.status)}</span></div>
                <div class="text-secondary" style="font-size:0.75rem;margin-top:0.375rem">${escapeHtml(tag.evidence)}</div>
              </div>`).join('') || `<div class="text-secondary">${I18n.isZh() ? '暂无标签' : 'No tags'}</div>`}
          </div>
        </div>
        <div style="display:flex;flex-direction:column;gap:1rem">
          <div class="card"><p>历史资料 · 只读。旧画像已停止更新，教师反馈入口已停用；这些信息不代表新版学习观察。</p></div>
          <div class="card">
            <div class="card-header"><h2 class="card-title">${I18n.isZh() ? '周期报告' : 'Periodic reports'}</h2></div>
            ${data.reports.map(report => `
              <div style="padding:0.75rem 0;border-bottom:1px solid var(--whisper-line)">
                <div style="display:flex;justify-content:space-between;gap:1rem"><span class="badge badge-info">${escapeHtml(report.period)}</span><span class="text-secondary" style="font-size:0.75rem">${formatDate(report.createdAt)}</span></div>
                <p style="font-size:0.8125rem;line-height:1.7;margin-top:0.5rem">${escapeHtml(report.summary || (I18n.isZh() ? '暂无文字小结' : 'No narrative summary'))}</p>
              </div>`).join('') || `<div class="text-secondary">${I18n.isZh() ? '暂无报告' : 'No reports'}</div>`}
          </div>
        </div>
      </section>
    </div>`;
};

function metricCard(label, value) {
  return `<div class="pending-card"><div class="pending-label">${escapeHtml(label)}</div><div class="pending-count mono">${escapeHtml(value)}</div></div>`;
}

function textCard(title, value) {
  return `<div class="card"><div class="card-header"><h2 class="card-title">${escapeHtml(title)}</h2></div><p style="font-size:0.875rem;line-height:1.7">${escapeHtml(value || '—')}</p></div>`;
}

window.recordTeacherFeedback = async function() {
  Toast.show('旧教师反馈入口已停用，历史记录仍可查阅。', 'info');
};
