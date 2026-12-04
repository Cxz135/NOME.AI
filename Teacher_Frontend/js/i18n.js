/** Minimal translations for the currently implemented teacher surface. */

const I18N = {
  common: {
    nav_students: { zh: '学生档案', en: 'Students' },
    nav_insights: { zh: 'AI 洞察', en: 'AI Insights' },
    lang_label: { zh: '切换语言', en: 'Switch language' },
  },
  notfound: {
    title: { zh: '页面不存在', en: 'Page not found' },
    msg: { zh: '这个教师功能尚未接通', en: 'This teacher feature is not connected' },
    desc: { zh: '当前只开放有真实数据链路的页面。', en: 'Only pages backed by a real data flow are currently exposed.' },
  },
};

const I18n = {
  lang: 'zh',

  init() {
    const saved = localStorage.getItem('nome-lang');
    if (saved === 'zh' || saved === 'en') this.lang = saved;
  },

  t(key) {
    let node = I18N;
    for (const part of key.split('.')) {
      if (!node || typeof node !== 'object' || !(part in node)) return key;
      node = node[part];
    }
    if (node && typeof node === 'object') return node[this.lang] ?? node.zh ?? key;
    return key;
  },

  setLang(lang) {
    if (lang !== 'zh' && lang !== 'en') return;
    this.lang = lang;
    localStorage.setItem('nome-lang', lang);
    if (typeof App !== 'undefined' && App.handleRoute) App.handleRoute(Router.current);
  },

  toggle() {
    this.setLang(this.lang === 'zh' ? 'en' : 'zh');
  },

  isZh() { return this.lang === 'zh'; },
  isEn() { return this.lang === 'en'; },
  current() { return this.lang; },
};

I18n.init();
window.I18n = I18n;
window.t = key => I18n.t(key);
