'use strict';
const $ = s => document.querySelector(s);
const app = $('#app'), modal = $('#modal');
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} }
};
// The older app stores the Worker address as a plain string under this key; share it.
const raw = { get: k => { try { return localStorage.getItem(k) || ''; } catch { return ''; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };
let apiBase = raw.get('QuduratyApiURL'), token = raw.get('qd_access');
let settings = { seconds: 60, reveal: 'instant', ...store.get('qd_settings', {}) };
let kind = store.get('qd_kind', 'verbal'), tab = 'home', filter = 'all', data = null, session = null, tick = null, installEvent = null;
const LETTERS = ['أ', 'ب', 'ج', 'د'];
const LIMIT = { verbal: 149, quant: 137 };
const ICON = {
  home: '<path d="M3 11l9-8 9 8M5 9v11h14V9"/>', x: '<path d="M6 6l12 12M18 6L6 18"/>', book: '<path d="M4 5a2 2 0 012-2h14v16H6a2 2 0 00-2 2zM4 19V5"/>',
  chart: '<path d="M4 20V10M12 20V4M20 20v-7"/>', gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2"/>',
  back: '<path d="M9 5l7 7-7 7"/>', pen: '<path d="M4 20l4-1L19 8l-3-3L5 16zM14 7l3 3"/>', flag: '<path d="M5 21V4h13l-3 4 3 4H5"/>', check: '<path d="M4 12l5 5L20 6"/>'
};
const icon = n => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${ICON[n]}</svg>`;
const uid = p => p + '_' + (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2)).replace(/-/g, '');
const shuffle = list => { for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; } return list; };
const clock = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const ar = n => Number(n).toLocaleString('en-US'); // Western digits: the Arabic-Indic zero reads as a stray dot
const timeName = s => !s ? 'بلا مؤقت' : s === 30 ? '30 ث' : s === 45 ? '45 ث' : s === 60 ? '1 د' : s === 75 ? '1:15 د' : s === 90 ? '1:30 د' : s === 120 ? '2 د' : `${s} ث`;
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const canInstall = () => !standalone() && (!!installEvent || isIOS());
let toastTimer;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 3200); }

// ---------- API ----------
async function api(path, options = {}) {
  const response = await fetch(apiBase.replace(/\/+$/, '') + '/api/study/' + path, { ...options, cache: 'no-store', headers: { Authorization: 'Bearer ' + token, ...(options.body ? { 'Content-Type': 'application/json' } : {}) } });
  if (response.status === 401) { logout('رمز الدخول غير صحيح'); throw new Error('unauthorized'); }
  if (!response.ok) { const e = new Error('HTTP ' + response.status); e.status = response.status; throw e; }
  return path.startsWith('image') ? response.blob() : response.json();
}
const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body) });

// Answers and flags are queued locally first so a dropped connection loses nothing.
let flushing = Promise.resolve();
function queue(op) { store.set('qd_queue', [...store.get('qd_queue', []), { key: uid('q'), ...op }]); flush(); }
function flush() {
  flushing = flushing.then(async () => {
    let op;
    while (token && (op = store.get('qd_queue', [])[0])) {
      try { await post(op.path, op.body); }
      catch (error) {
        if (error.status !== 400) { if (error.message !== 'unauthorized') toast('ما فيه اتصال، محفوظ وبيترسل لاحقاً'); return; }
        console.warn('Dropped rejected operation', op);
      }
      store.set('qd_queue', store.get('qd_queue', []).filter(x => x.key !== op.key));
    }
  });
  return flushing;
}
addEventListener('online', flush);

// ---------- login ----------
function logout(message) { token = ''; try { localStorage.removeItem('qd_access'); } catch {} stopTimer(); hidePad(); session = null; modal.close(); renderLogin(message); }
function renderLogin(message = '') {
  document.body.dataset.view = 'login';
  app.innerHTML = `<div class="login"><div class="hero"><div class="mark">ق</div><h1>تدريب القدرات</h1><p>تدرّب على الكمي واللفظي، وراجع أخطاءك لين تتقنها.</p></div>
  <form class="card" id="loginform"><h2>تسجيل الدخول</h2>
  <label for="code">رمز الدخول</label><input id="code" type="password" autocomplete="current-password" required>
  <details ${raw.get('QuduratyApiURL') ? '' : 'open'} style="margin-top:.8rem"><summary class="muted">إعداد الخادم</summary><label for="server">رابط الخادم</label><input id="server" type="url" dir="ltr" placeholder="https://…workers.dev" value="${esc(apiBase)}" required></details>
  <p class="err" role="alert">${esc(message)}</p><button class="btn wide">دخول</button></form></div>`;
  $('#loginform').onsubmit = async event => {
    event.preventDefault();
    const server = $('#server').value.trim().replace(/\/+$/, ''), code = $('#code').value.trim(), err = $('.err');
    let url; try { url = new URL(server); } catch {}
    if (!url || !(url.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(url.hostname))) { err.textContent = 'اكتب رابط خادم صحيح يبدأ بـ https'; return; }
    apiBase = server; token = code; err.textContent = '';
    try { data = await api('overview'); raw.set('QuduratyApiURL', apiBase); raw.set('qd_access', token); tab = 'home'; renderShell(); flush(); }
    catch (error) { if (error.message !== 'unauthorized') { token = ''; err.textContent = 'تعذّر الاتصال بالخادم'; } }
  };
}

// ---------- data ----------
async function refresh() { await flush(); data = await api('overview'); store.set('qd_overview', data); }
function sectionsInfo(k = kind) {
  const suspended = store.get('qd_session');
  const map = new Map(data.totals.filter(t => t.kind === k && t.num >= 1 && t.num <= LIMIT[k]).map(t => [t.num, { num: t.num, total: t.total, answered: 0, active: 0 }]));
  for (const p of data.progress) {
    const s = p.kind === k && map.get(p.num); if (!s) continue;
    if (p.last_result !== null) s.answered++;
    if (p.last_result === 0 || p.is_flagged) s.active++;
  }
  for (const s of map.values()) {
    const open = suspended && !suspended.mistakes && suspended.kind === k && suspended.num === s.num;
    s.status = open ? 'current' : s.active ? 'retry' : s.answered >= s.total ? 'done' : s.answered ? 'current' : 'new';
  }
  return map;
}

// ---------- shell ----------
const TABS = [['home', 'الرئيسية', 'home'], ['mistakes', 'الأخطاء', 'x'], ['meanings', 'معاني الكلمات', 'book'], ['results', 'نتائجي', 'chart']];
function renderShell() {
  document.body.dataset.view = 'shell'; stopTimer(); hidePad(); $('#addword').hidden = true;
  const name = raw.get('qd_name');
  app.innerHTML = `<header class="top"><div class="who"><div class="round">${esc((name || 'ق').slice(0, 1))}</div><span>${name ? 'هلا ' + esc(name) : 'هلا بك'}</span></div>
  <nav class="nav">${TABS.map(([id, label, i]) => `<button data-act="tab" data-tab="${id}" title="${label}" aria-label="${label}" ${tab === id ? 'aria-current="page"' : ''}>${icon(i)}<span>${label}</span></button>`).join('')}</nav>
  <button class="round" data-act="settings" aria-label="الإعدادات">${icon('gear')}</button></header><main id="view" ${tab === 'home' ? '' : 'class="narrow"'}></main>`;
  ({ home: renderHome, mistakes: renderMistakes, meanings: renderMeanings, results: renderResults })[tab]();
}
const view = () => $('#view');
const segment = () => `<div class="seg">${[['verbal', 'اللفظي'], ['quant', 'الكمي']].map(([k, l]) => `<button data-act="kind" data-kind="${k}" aria-pressed="${kind === k}">${l}</button>`).join('')}</div>`;

function renderHome() {
  const info = sectionsInfo(), list = [...info.values()], rows = data.progress.filter(p => p.kind === kind);
  const seen = rows.filter(p => p.last_result !== null), right = seen.filter(p => p.last_result === 1).length;
  const total = list.reduce((n, s) => n + s.total, 0), pct = seen.length ? Math.round(right * 100 / seen.length) : 0;
  const active = rows.filter(p => p.last_result === 0).length, solved = rows.filter(p => p.wrong_count > 0 && p.last_result === 1).length;
  const done = list.filter(s => s.status === 'done').length;
  const next = list.find(s => s.status === 'current') || list.find(s => s.status === 'new') || list.find(s => s.status === 'retry') || list[0];
  const saved = store.get('qd_session');
  const count = { all: list.length, left: list.filter(s => s.status === 'new' || s.status === 'current').length, retry: list.filter(s => s.status === 'retry').length, done };
  const shown = list.filter(s => filter === 'all' || (filter === 'left' ? s.status === 'new' || s.status === 'current' : s.status === filter));
  const line = !seen.length ? 'ابدأ أول قسم وشف مستواك' : pct >= 85 ? 'ممتاز، استمر على هذا المستوى' : pct >= 60 ? 'شغلك طيب، راجع أخطاءك وترتفع' : 'كل خطأ تراجعه يقرّبك، كمّل';
  view().innerHTML = `${segment()}<div class="dash"><div class="stack">
  ${canInstall() ? `<div class="card row" style="flex-wrap:nowrap"><div class="mark sm">ق</div><div style="flex:1"><h3>ثبّت التطبيق</h3><div class="muted">يفتح من شاشتك الرئيسية</div></div><button class="btn sm" data-act="install">تثبيت</button></div>` : ''}
  ${saved ? resumeCard(saved) : ''}
  <div class="card accuracy"><div>نسبة الصح</div><div class="big">${ar(pct)}%</div><div>${line}</div><div class="bar"><i style="width:${total ? Math.min(100, seen.length * 100 / total) : 0}%"></i></div><small>مرّت عليك ${ar(seen.length)} من ${ar(total)}</small></div>
  <div class="stats">${[['bad-t', 'x', active, 'أخطاء نشطة'], ['ok-t', 'check', solved, 'أخطاء انحلّت'], ['in-t', 'book', done, 'أقسام مكتملة']].map(([c, i, n, l]) => `<div class="card stat"><div class="dot ${c}">${icon(i)}</div><b>${ar(n)}</b><small>${l}</small></div>`).join('')}</div>
  </div><div class="stack">
  ${next ? `<div class="card next"><div class="muted">قسمك الجاي</div><b>القسم ${ar(next.num)}</b><p class="muted">${ar(next.total)} سؤال · ${settings.seconds ? `حوالي ${ar(Math.max(1, Math.round(next.total * settings.seconds / 60)))} دقيقة` : 'بدون وقت'}</p><button class="btn wide" data-act="start" data-num="${next.num}" style="margin-top:.8rem">ابدأ</button></div>` : '<div class="card">ما فيه أسئلة بعد.</div>'}
  <div class="card"><div class="chips">${[['all', 'الكل'], ['left', 'باقية'], ['retry', 'أعدها'], ['done', 'خلّصتها']].map(([f, l]) => `<button class="chip" data-act="filter" data-filter="${f}" aria-pressed="${filter === f}">${l} ${ar(count[f])}</button>`).join('')}</div>
  <form id="jump" class="row" style="flex-wrap:nowrap;margin-top:.7rem"><input id="jumpnum" type="number" min="1" max="${LIMIT[kind]}" inputmode="numeric" placeholder="رقم القسم (1–${LIMIT[kind]})" aria-label="رقم القسم" required><button class="btn">روح</button></form>
  <div class="grid">${shown.map(s => `<button class="tile ${s.status}" data-act="start" data-num="${s.num}" aria-label="القسم ${s.num}">${s.num}</button>`).join('')}</div></div>
  <details class="card" id="exam"><summary>إعدادات الاختبار<span class="muted">${settings.seconds ? timeName(settings.seconds) + ' للسؤال' : 'بلا مؤقت'} · ${settings.reveal === 'instant' ? 'تصحيح فوري' : 'تصحيح في النهاية'}</span></summary>
  <label>وقت السؤال</label><div class="chips">${[30, 45, 60, 75, 90, 120, 0].map(s => `<button class="chip" data-act="seconds" data-s="${s}" aria-pressed="${settings.seconds === s}">${timeName(s)}</button>`).join('')}</div>
  <label for="custom">ثواني مخصصة</label><input id="custom" type="number" min="5" max="900" inputmode="numeric" placeholder="مثلاً 50" value="${[0, 30, 45, 60, 75, 90, 120].includes(settings.seconds) ? '' : settings.seconds}">
  <label>إظهار الإجابة</label><div class="chips">${[['instant', 'فوراً بعد كل سؤال'], ['end', 'بعد نهاية الاختبار']].map(([v, l]) => `<button class="chip" data-act="reveal" data-v="${v}" aria-pressed="${settings.reveal === v}">${l}</button>`).join('')}</div></details>
  </div></div>`;
  $('#jump').onsubmit = e => { e.preventDefault(); const n = Number($('#jumpnum').value); if (!info.has(n)) return toast('ما فيه قسم بهذا الرقم'); if (filter !== 'all') { filter = 'all'; renderHome(); } const tile = view().querySelector(`.tile[data-num="${n}"]`); tile.classList.add('hit'); tile.scrollIntoView({ block: 'center', behavior: 'smooth' }); tile.focus({ preventScroll: true }); };
  $('#custom').onchange = e => { const n = Math.round(Number(e.target.value)); if (n >= 5 && n <= 900) saveSettings({ seconds: n }); };
}
function resumeCard(s) {
  const answered = Object.keys(s.answers).length, left = s.seconds ? s.ids.reduce((n, id) => n + (s.answers[id]?.done ? 0 : s.left[id] ?? s.seconds), 0) : 0;
  const spent = Object.values(s.spent).reduce((a, b) => a + b, 0) / 1000;
  return `<div class="card"><div class="muted">${s.kind === 'verbal' ? 'اللفظي' : 'الكمي'} · اختبار معلّق</div><h2>${esc(s.label)}</h2><p>${ar(answered)} من ${ar(s.ids.length)}</p>
  <p class="muted">${s.seconds ? 'الباقي ' + clock(left) : 'المنقضي ' + clock(spent)}</p><div class="row" style="margin-top:.6rem"><button class="btn" data-act="resume">استئناف</button><button class="btn bad" data-act="discard">إنهاء الاختبار</button></div></div>`;
}
function saveSettings(patch) { settings = { ...settings, ...patch }; store.set('qd_settings', settings); const open = $('#exam')?.open; renderHome(); if (open) $('#exam').open = true; }

// ---------- practice ----------
async function fetchQuestions(k, num) { return (await api(`section?kind=${k}&num=${num}`)).questions; }
function newSession(questions, { label, num = null, mistakes = false, k = kind }) {
  session = { kind: k, num, mistakes, label, ids: questions.map(q => q.id), index: 0, answers: {}, perm: {}, left: {}, spent: {}, seconds: settings.seconds, reveal: settings.reveal, questions: new Map(questions.map(q => [q.id, q])) };
}
async function start(num) {
  const saved = store.get('qd_session');
  if (saved && !saved.mistakes && saved.kind === kind && saved.num === num) return resume();
  if (saved && !confirm('عندك اختبار معلّق. تبدأ اختبار جديد وتتركه؟')) return;
  const questions = await fetchQuestions(kind, num);
  if (!questions.length) return toast('القسم فاضي');
  store.del('qd_session'); newSession(questions, { label: `القسم ${num}`, num }); show();
}
async function restore() {
  const saved = store.get('qd_session'); if (!saved) return false;
  const questions = saved.mistakes ? saved.snapshot : await fetchQuestions(saved.kind, saved.num);
  const map = new Map(questions.map(q => [q.id, q]));
  if (!saved.ids.every(id => map.has(id))) { store.del('qd_session'); toast('تغيّرت أسئلة القسم، ابدأه من جديد'); renderShell(); return false; }
  session = { ...saved, questions: map };
  for (const id of session.ids) if (!session.answers[id]) delete session.perm[id]; // reshuffle what is still open
  return true;
}
async function resume() { if (await restore()) show(); }
function persist() {
  if (!session) return;
  const { questions, ...rest } = session;
  store.set('qd_session', { ...rest, snapshot: session.mistakes ? [...questions.values()] : undefined });
}
const current = () => session.questions.get(session.ids[session.index]);
let shownAt = 0;
function addTime() { if (session && shownAt) { const id = session.ids[session.index]; if (!session.answers[id]?.done) session.spent[id] = (session.spent[id] || 0) + (Date.now() - shownAt); shownAt = Date.now(); } }
function stopTimer() { clearInterval(tick); tick = null; shownAt = 0; }

const imageCache = new Map();
function image(key) {
  if (!imageCache.has(key)) imageCache.set(key, api('image?key=' + encodeURIComponent(key)).then(URL.createObjectURL).catch(e => { imageCache.delete(key); throw e; }));
  return imageCache.get(key);
}
function show() {
  stopTimer(); clearPad(); $('#addword').hidden = true; document.body.dataset.view = 'practice';
  const q = current(), id = q.id, answer = session.answers[id], verbal = session.kind === 'verbal';
  const count = q.options ? q.options.length : 4;
  session.perm[id] ||= verbal ? shuffle([...Array(count).keys()]) : [...Array(count).keys()];
  const reveal = session.reveal === 'instant' && answer?.done;
  const flagged = data.progress.find(p => p.id === id)?.is_flagged;
  if (session.seconds && session.left[id] === undefined) session.left[id] = session.seconds;
  app.innerHTML = `<div class="prac"><div class="prac-top"><button class="round" data-act="back" title="رجوع، وتكمل بعدين" aria-label="رجوع، وتكمل بعدين">${icon('back')}</button><b dir="ltr">${session.index + 1} / ${session.ids.length}</b><span class="timer" id="timer">${session.seconds ? clock(session.left[id]) : 'بلا مؤقت'}</span></div>
  <div class="track"><i style="width:${(session.index + 1) * 100 / session.ids.length}%"></i></div>
  <div class="sub"><h3>${esc(session.mistakes ? 'القسم ' + q.section_num : session.label)}</h3><div class="row"><button class="btn soft sm row" data-act="pad" title="المسودة (D)">${icon('pen')} المسودة</button>${verbal ? '<button class="btn soft sm" data-act="word">+ معنى</button>' : ''}<button class="btn sm ${flagged ? 'warn' : 'soft'}" data-act="flag" aria-pressed="${!!flagged}">${icon('flag')} علّم</button><button class="btn bad sm" data-act="end">إنهاء</button></div></div>
  <article class="card">${q.passage_text ? `<details class="passage" open data-selectable><summary>النص</summary><p>${esc(q.passage_text)}</p></details>` : ''}
  ${q.variant === 'blue' ? '<span class="badge">النظام الأزرق</span>' : ''}
  ${verbal ? `<div class="stem" data-selectable>${esc(q.question_text)}</div>` : '<div class="qimg" id="qimg" data-act="zoom">جاري تحميل السؤال…</div>'}
  <div class="opts">${session.perm[id].map((original, i) => {
    const cls = reveal ? (original === q.correct_index ? 'right' : original === answer.sel ? 'wrong' : '') : answer?.sel === original ? 'sel' : '';
    return `<button class="opt ${cls}" data-act="pick" data-o="${original}"><span class="l">${LETTERS[i]}</span>${verbal ? `<span class="t" data-selectable>${esc(q.options[original])}</span>` : '<span class="t"></span>'}</button>`;
  }).join('')}</div>
  ${reveal && answer.sel === null ? '<p class="muted" style="margin-top:.7rem">انتهى الوقت</p>' : ''}
  ${reveal && q.explanation_note ? `<div class="passage" style="margin:1rem 0 0">${esc(q.explanation_note)}</div>` : ''}</article>
  <div class="foot"><button class="btn soft" data-act="prev" ${session.index ? '' : 'disabled style="opacity:.4"'}>السابق</button><button class="btn" data-act="next">${session.index === session.ids.length - 1 ? 'شوف النتيجة' : 'التالي'}</button></div></div>`;
  persist();
  if (!verbal) {
    image(q.image_key).then(src => { const box = $('#qimg'); if (box && current()?.id === id) box.innerHTML = `<img src="${src}" alt="صورة السؤال">`; })
      .catch(() => { const box = $('#qimg'); if (box) box.textContent = 'تعذّر تحميل الصورة، اضغط للمحاولة'; });
    const following = session.questions.get(session.ids[session.index + 1]);
    if (following) image(following.image_key).catch(() => {});
  }
  shownAt = Date.now();
  tick = setInterval(() => {
    if (!session || session.answers[id]?.done) return;
    addTime();
    if (session.seconds) {
      session.left[id] = Math.max(0, session.seconds - (session.spent[id] || 0) / 1000);
      const t = $('#timer'); if (t) { t.textContent = clock(Math.ceil(session.left[id])); t.classList.toggle('low', session.left[id] <= 10); }
      if (session.left[id] <= 0) timeout(id);
    }
    persist();
  }, 500);
}
function record(id) {
  const a = session.answers[id], q = session.questions.get(id);
  if (!a || a.sent) return;
  a.sent = true;
  const right = a.sel === q.correct_index ? 1 : 0;
  queue({ path: 'answer', body: { items: [{ attemptId: uid('a'), questionId: id, selected: a.sel, ms: Math.round(session.spent[id] || 0) }] } });
  let p = data.progress.find(x => x.id === id);
  if (!p) data.progress.push(p = { id, kind: session.kind, num: q.section_num, last_result: null, is_flagged: 0, wrong_count: 0 });
  p.last_result = right; if (!right) p.wrong_count++;
}
function pick(original) {
  const id = current().id, a = session.answers[id];
  if (a?.done) return;
  addTime();
  const done = session.reveal === 'instant';
  session.answers[id] = { sel: original, done };
  if (done) record(id);
  show();
}
function timeout(id) {
  const chosen = session.answers[id]?.sel ?? null;
  session.answers[id] = { sel: chosen, done: true };
  if (session.reveal === 'instant') { record(id); show(); }
  else if (session.index < session.ids.length - 1) move(1);
  else finish();
}
function move(step) {
  addTime(); const n = session.index + step;
  if (n >= session.ids.length) {
    const open = session.ids.filter(id => !session.answers[id]).length;
    if (open && !confirm(`باقي ${open} بدون إجابة. تنهي الاختبار؟`)) return;
    return finish();
  }
  session.index = Math.max(0, n); show();
}
function finish() {
  addTime(); stopTimer(); hidePad(); $('#addword').hidden = true;
  const done = session; for (const id of done.ids) record(id);
  const wrong = done.ids.filter(id => done.answers[id]?.sel !== done.questions.get(id).correct_index);
  const right = done.ids.length - wrong.length, skipped = done.ids.filter(id => !done.answers[id]).length;
  store.del('qd_session');
  const info = done.num ? sectionsInfo(done.kind) : null;
  const nextNum = done.num && info.has(done.num + 1) ? done.num + 1 : null;
  document.body.dataset.view = 'summary';
  app.innerHTML = `<div class="prac"><div class="card" style="text-align:center"><h2>${esc(done.label)}</h2><div class="big">${ar(Math.round(right * 100 / done.ids.length))}%</div><p>${ar(right)} صح من ${ar(done.ids.length)}</p>${skipped ? `<p class="muted">${ar(skipped)} بدون إجابة</p>` : ''}
  <div class="stack" style="margin-top:1rem">${wrong.length ? '<button class="btn warn" id="retry">إعادة الأسئلة الخاطئة</button>' : ''}${nextNum ? '<button class="btn" id="nextsec">القسم التالي</button>' : ''}<button class="btn soft" data-act="home">الرئيسية</button></div></div>
  ${done.reveal === 'end' ? `<div class="list" style="margin-top:1rem">${done.ids.map((id, i) => review(done.questions.get(id), done.answers[id]?.sel, i + 1)).join('')}</div>` : ''}</div>`;
  session = done;
  if (wrong.length) $('#retry').onclick = () => { newSession(wrong.map(id => done.questions.get(id)), { label: `${done.label} · إعادة الخطأ`, mistakes: true, k: done.kind }); show(); };
  if (nextNum) $('#nextsec').onclick = () => { kind = done.kind; session = null; start(nextNum).catch(fail); };
  scrollTo(0, 0);
}
function review(q, sel, n) {
  const ok = sel === q.correct_index;
  const text = i => q.options ? q.options[i] : LETTERS[i];
  return `<div class="card item"><b class="${ok ? 'ok-t' : 'bad-t'} badge">${ar(n)} · ${ok ? 'صح' : 'خطأ'}</b>${q.question_text ? `<p>${esc(q.question_text)}</p>` : '<p class="muted">سؤال كمي</p>'}
  <p class="muted">إجابتك: ${sel == null ? '—' : esc(text(sel))}</p><p style="color:var(--ok)">الصحيحة: ${esc(text(q.correct_index))}</p></div>`;
}
function leave() { addTime(); persist(); stopTimer(); session = null; tab = 'home'; renderShell(); refresh().then(() => { if (document.body.dataset.view === 'shell') renderShell(); }).catch(() => {}); }

// ---------- mistakes & results ----------
async function renderMistakes() {
  view().innerHTML = segment() + '<p class="muted">جاري التحميل…</p>';
  try {
    await flush();
    const k = kind, { questions } = await api('mistakes?kind=' + k);
    if (tab !== 'mistakes' || k !== kind) return;
    const groups = new Map(); for (const q of questions) groups.set(q.section_num, [...(groups.get(q.section_num) || []), q]);
    view().innerHTML = segment() + (questions.length ? `<div class="card row between"><div><h2>أخطاء نشطة</h2><p class="muted">${ar(questions.length)} سؤال، تنحل لما تجاوب صح</p></div><button class="btn" data-g="all">تدرّب عليها</button></div>
      <div class="list" style="margin-top:.8rem">${[...groups].sort((a, b) => a[0] - b[0]).map(([n, l]) => `<div class="card item row between"><div><h3>القسم ${ar(n)}</h3><span class="muted">${ar(l.length)} خطأ</span></div><button class="btn soft sm" data-g="${n}">راجع</button></div>`).join('')}</div>` : '<div class="card">ما عندك أخطاء نشطة.</div>');
    view().querySelectorAll('[data-g]').forEach(b => b.onclick = () => {
      if (store.get('qd_session') && !confirm('عندك اختبار معلّق. تتركه؟')) return;
      const n = b.dataset.g, list = n === 'all' ? questions : groups.get(Number(n));
      newSession(shuffle([...list]), { label: n === 'all' ? 'مراجعة الأخطاء' : `أخطاء القسم ${n}`, mistakes: true }); show();
    });
  } catch (e) { fail(e); }
}
async function renderResults() {
  view().innerHTML = '<p class="muted">جاري التحميل…</p>';
  try {
    await flush(); const { days } = await api('history'); if (tab !== 'results') return;
    view().innerHTML = '<h2 style="margin-bottom:.8rem">نتائجي</h2>' + (days.length ? `<div class="list">${days.map(d => `<div class="card item row between"><div><h3>${esc(d.day)}</h3><span class="muted">${d.kind === 'verbal' ? 'اللفظي' : 'الكمي'} · ${ar(d.total)} إجابة · ${clock(d.ms / 1000)}</span></div><b style="font-size:1.4rem">${ar(Math.round(d.correct * 100 / d.total))}%</b></div>`).join('')}</div>` : '<div class="card">ما فيه محاولات بعد.</div>');
  } catch (e) { fail(e); }
}

// ---------- meanings ----------
let words = [], oldWords = [], wordFilter = 'all', wordSearch = '';
const lastVerbalSection = () => store.get('qd_last_verbal');
async function renderMeanings() {
  view().innerHTML = '<p class="muted">جاري التحميل…</p>';
  try {
    await flush();
    words = (await api('meanings')).meanings;
    oldWords = await fetch(apiBase + '/state', { cache: 'no-store' }).then(r => r.json()).then(s => (s.stores.words || [])).catch(() => []);
    if (tab !== 'meanings') return;
    const numbers = [...new Set(words.map(w => w.section_num).filter(Boolean))].sort((a, b) => a - b);
    const cur = lastVerbalSection();
    view().innerHTML = `<div class="row between" style="margin-bottom:.8rem"><h2>معاني الكلمات</h2><button class="btn sm" id="addnew">+ معنى</button></div>
    <div class="row" style="flex-wrap:nowrap"><select id="wf" aria-label="القسم" style="max-width:45%"><option value="all">كل الأقسام</option>${cur ? `<option value="${cur}">القسم الحالي (${cur})</option>` : ''}${numbers.map(n => `<option value="${n}">القسم ${n}</option>`).join('')}</select><input id="ws" type="search" placeholder="ابحث بالكلمة أو المعنى" aria-label="بحث" value="${esc(wordSearch)}"></div><div class="list" id="wl" style="margin-top:.8rem"></div>`;
    $('#wf').value = wordFilter; if (!$('#wf').value) { wordFilter = 'all'; $('#wf').value = 'all'; }
    $('#wf').onchange = e => { wordFilter = e.target.value; drawWords(); };
    $('#ws').oninput = e => { wordSearch = e.target.value; drawWords(); };
    $('#addnew').onclick = () => wordModal({ sectionNum: cur || '' });
    drawWords();
  } catch (e) { fail(e); }
}
function drawWords() {
  const needle = wordSearch.trim(), match = w => !needle || w.word.includes(needle) || w.meaning.includes(needle);
  const list = words.filter(w => (wordFilter === 'all' || w.section_num === Number(wordFilter)) && match(w));
  const old = wordFilter === 'all' ? oldWords.filter(match) : [];
  $('#wl').innerHTML = (list.map(w => `<div class="card item"><div class="row between"><h3>${esc(w.word)}</h3><span class="muted">القسم ${ar(w.section_num)}</span></div><p>${esc(w.meaning)}</p>${w.note ? `<p class="muted">${esc(w.note)}</p>` : ''}<div class="row" style="margin-top:.5rem"><button class="btn soft sm" data-edit="${esc(w.id)}">تعديل</button><button class="btn bad sm" data-del="${esc(w.id)}">حذف</button></div></div>`).join('') || (old.length ? '' : '<div class="card">ما فيه كلمات.</div>'))
    + (old.length ? `<h3 style="margin-top:.6rem">من التطبيق القديم</h3>${old.map(w => `<div class="card item"><h3>${esc(w.word)}</h3><p>${esc(w.meaning)}</p></div>`).join('')}` : '');
  $('#wl').querySelectorAll('[data-edit]').forEach(b => b.onclick = () => { const w = words.find(x => x.id === b.dataset.edit); wordModal({ ...w, sectionNum: w.section_num }); });
  $('#wl').querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
    if (!confirm('تحذف هذه الكلمة؟')) return;
    try { await post('meanings', { action: 'delete', id: b.dataset.del }); renderMeanings(); } catch (e) { fail(e); }
  });
}
function wordModal({ id, word = '', meaning = '', note = '', sectionNum = '', questionId = null }) {
  $('#addword').hidden = true;
  modal.className = '';
  modal.innerHTML = `<form id="wordform"><h2>${id ? 'تعديل المعنى' : 'إضافة معنى'}</h2><label for="mw">الكلمة</label><input id="mw" maxlength="200" required value="${esc(word)}">
  <label for="mm">المعنى</label><input id="mm" maxlength="2000" required value="${esc(meaning)}"><label for="mn">ملاحظة (اختياري)</label><textarea id="mn" maxlength="500" rows="2">${esc(note)}</textarea>
  <label for="ms">رقم القسم</label><input id="ms" type="number" min="1" max="149" required value="${esc(sectionNum)}" ${questionId ? 'readonly' : ''}>
  <div class="row" style="margin-top:1rem"><button class="btn" style="flex:1">حفظ</button><button type="button" class="btn soft" data-act="close">إلغاء</button></div></form>`;
  modal.showModal(); $(word ? '#mm' : '#mw').focus();
  const wordId = id || uid('w');
  $('#wordform').onsubmit = async e => {
    e.preventDefault();
    try {
      await post('meanings', { id: wordId, word: $('#mw').value, meaning: $('#mm').value, note: $('#mn').value, sectionNum: Number($('#ms').value), questionId });
      modal.close(); toast('انحفظ المعنى'); if (document.body.dataset.view === 'shell' && tab === 'meanings') renderMeanings();
    } catch { toast('ما انحفظ، جرّب مرة ثانية'); }
  };
}
let picked = '';
function selectionText() {
  const sel = getSelection(); if (!sel || sel.isCollapsed || !sel.rangeCount) return '';
  const inside = node => (node.nodeType === 1 ? node : node.parentElement)?.closest('[data-selectable]');
  const text = sel.toString().trim().replace(/\s+/g, ' ');
  return inside(sel.anchorNode) && inside(sel.focusNode) && text.length <= 200 ? text : '';
}
document.addEventListener('selectionchange', () => {
  const button = $('#addword');
  const text = session?.kind === 'verbal' && document.body.dataset.view === 'practice' ? selectionText() : '';
  if (!text) { button.hidden = true; return; }
  picked = text;
  const r = getSelection().getRangeAt(0).getBoundingClientRect();
  button.hidden = false;
  button.style.top = Math.min(innerHeight - 60, r.bottom + 12) + 'px';
  button.style.left = Math.max(8, Math.min(innerWidth - button.offsetWidth - 8, r.left + r.width / 2 - button.offsetWidth / 2)) + 'px';
});
$('#addword').addEventListener('pointerdown', e => e.preventDefault());
$('#addword').onclick = () => openWordFromQuestion(picked);
function openWordFromQuestion(word) { const q = current(); getSelection().removeAllRanges(); wordModal({ word, sectionNum: q.section_num, questionId: q.id }); }

// ---------- settings & install ----------
function settingsModal() {
  const light = document.documentElement.dataset.theme === 'light';
  modal.className = '';
  modal.innerHTML = `<h2>الإعدادات</h2><label for="nm">اسمك</label><input id="nm" maxlength="30" value="${esc(raw.get('qd_name'))}">
  <label>المظهر</label><div class="chips"><button class="chip" data-theme-set="dark" aria-pressed="${!light}">داكن</button><button class="chip" data-theme-set="light" aria-pressed="${light}">فاتح</button></div>
  <div class="stack" style="margin-top:1rem">${canInstall() ? '<button class="btn" data-act="install">تثبيت التطبيق</button>' : ''}<a class="btn soft" style="text-align:center;text-decoration:none" href="legacy.html">التطبيق القديم (أسئلتك وكلماتك)</a><button class="btn bad" data-act="logout">تسجيل الخروج</button><button class="btn soft" data-act="close">إغلاق</button></div>`;
  modal.showModal();
  $('#nm').onchange = e => { raw.set('qd_name', e.target.value.trim()); renderShell(); };
  modal.querySelectorAll('[data-theme-set]').forEach(b => b.onclick = () => {
    const theme = b.dataset.themeSet; raw.set('qd_theme', theme); document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name=theme-color]').content = theme === 'light' ? '#f5f4fb' : '#0f0e1c';
    modal.querySelectorAll('[data-theme-set]').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
  });
}
async function install() {
  if (installEvent) { const e = installEvent; installEvent = null; await e.prompt(); await e.userChoice; modal.close(); if (document.body.dataset.view === 'shell') renderShell(); return; }
  modal.close(); modal.className = '';
  modal.innerHTML = '<h2>ثبّت التطبيق</h2><p style="margin:1rem 0">اضغط زر المشاركة ثم إضافة إلى الشاشة الرئيسية</p><button class="btn wide" data-act="close">تمام</button>';
  modal.showModal();
}
addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvent = e; if (document.body.dataset.view === 'shell' && tab === 'home' && data) renderHome(); });
addEventListener('appinstalled', () => { installEvent = null; if (document.body.dataset.view === 'shell' && tab === 'home') renderHome(); });

// ---------- scratchpad ----------
const pad = $('#pad'), bar = $('#padbar'), ctx = pad.getContext('2d');
let strokes = [], drawing = null, tool = 'pen', color = '#6d58f5', shift = false;
function sizePad() { const d = devicePixelRatio || 1; pad.width = innerWidth * d; pad.height = innerHeight * d; ctx.setTransform(d, 0, 0, d, 0, 0); paint(); }
function paint() {
  ctx.clearRect(0, 0, innerWidth, innerHeight);
  for (const s of strokes) {
    ctx.globalCompositeOperation = s.tool === 'erase' ? 'destination-out' : 'source-over';
    ctx.globalAlpha = s.tool === 'mark' ? .35 : 1; ctx.strokeStyle = s.color; ctx.lineCap = ctx.lineJoin = 'round';
    ctx.lineWidth = s.tool === 'erase' ? 28 : s.tool === 'mark' ? 18 : 3;
    ctx.beginPath(); s.points.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)); if (s.points.length === 1) ctx.lineTo(s.points[0][0] + .1, s.points[0][1]); ctx.stroke();
  }
  ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
}
function drawBar() {
  const active = shift ? 'erase' : tool;
  bar.innerHTML = [['mouse', 'ماوس'], ['pen', 'قلم'], ['mark', 'تظليل'], ['erase', 'ممحاة']].map(([t, l]) => `<button data-tool="${t}" aria-pressed="${active === t}" ${t === 'erase' ? 'title="أو اضغط Shift"' : ''}>${l}</button>`).join('')
    + `<input type="color" value="${color}" aria-label="اللون"><button data-pad="undo" title="Ctrl+Z">تراجع</button><button data-pad="clear">امسح الكل</button><button data-pad="close" aria-label="إغلاق المسودة">✕</button>`;
  pad.classList.toggle('pass', active === 'mouse');
  bar.querySelector('input').oninput = e => { color = e.target.value; };
}
bar.onclick = e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.tool) { tool = b.dataset.tool; drawBar(); }
  else if (b.dataset.pad === 'undo') { strokes.pop(); paint(); }
  else if (b.dataset.pad === 'clear') { strokes = []; paint(); }
  else hidePad();
};
function togglePad() { if (pad.hidden) { pad.hidden = bar.hidden = false; drawBar(); sizePad(); } else hidePad(); }
function hidePad() { pad.hidden = bar.hidden = true; drawing = null; }
function clearPad() { strokes = []; if (!pad.hidden) paint(); }
pad.onpointerdown = e => { pad.setPointerCapture(e.pointerId); drawing = { tool: shift || e.shiftKey ? 'erase' : tool, color, points: [[e.clientX, e.clientY]] }; strokes.push(drawing); paint(); };
pad.onpointermove = e => { if (drawing) { drawing.points.push([e.clientX, e.clientY]); paint(); } };
pad.onpointerup = pad.onpointercancel = () => { drawing = null; };
addEventListener('resize', () => { if (!pad.hidden) sizePad(); });
addEventListener('keydown', e => {
  if (document.body.dataset.view !== 'practice' || modal.open || /INPUT|TEXTAREA/.test(e.target.tagName)) return;
  if (e.code === 'KeyD' && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); togglePad(); }
  else if (!pad.hidden && e.key === 'Shift' && !shift) { shift = true; drawBar(); }
  else if (!pad.hidden && e.code === 'KeyZ' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); strokes.pop(); paint(); }
  else if (!pad.hidden && e.key === 'Escape') hidePad();
});
addEventListener('keyup', e => { if (e.key === 'Shift' && shift) { shift = false; if (!pad.hidden) drawBar(); } });

// ---------- events ----------
function fail(error) { if (error?.message !== 'unauthorized') { console.error(error); toast('تعذّر الاتصال بالخادم'); } }
const actions = {
  tab: el => { tab = el.dataset.tab; renderShell(); },
  home: () => { session = null; tab = 'home'; renderShell(); refresh().then(() => document.body.dataset.view === 'shell' && renderShell()).catch(fail); },
  kind: el => { kind = el.dataset.kind; store.set('qd_kind', kind); filter = 'all'; tab === 'mistakes' ? renderMistakes() : renderHome(); },
  filter: el => { filter = el.dataset.filter; renderHome(); },
  seconds: el => saveSettings({ seconds: Number(el.dataset.s) }),
  reveal: el => saveSettings({ reveal: el.dataset.v }),
  start: el => { const n = Number(el.dataset.num); if (kind === 'verbal') store.set('qd_last_verbal', n); return start(n); },
  resume: () => resume(),
  discard: async () => { if (!confirm('تنهي الاختبار وتحسب نتيجتك؟')) return; if (await restore()) finish(); },
  settings: () => settingsModal(),
  install: () => install(),
  logout: () => { if (confirm('تسجّل الخروج؟')) logout(); },
  close: () => modal.close(),
  back: () => leave(),
  pick: el => { if (!selectionText()) pick(Number(el.dataset.o)); },
  next: () => move(1),
  prev: () => move(-1),
  end: () => { if (confirm('تنهي الاختبار؟')) finish(); },
  pad: () => togglePad(),
  word: () => openWordFromQuestion(selectionText()),
  flag: () => {
    const q = current(); let p = data.progress.find(x => x.id === q.id);
    if (!p) data.progress.push(p = { id: q.id, kind: session.kind, num: q.section_num, last_result: null, is_flagged: 0, wrong_count: 0 });
    p.is_flagged = p.is_flagged ? 0 : 1;
    queue({ path: 'flag', body: { questionId: q.id, flagged: !!p.is_flagged } }); addTime(); show();
  },
  zoom: el => { const img = el.querySelector('img'); if (!img) return show(); modal.className = 'zoom'; modal.innerHTML = `<img src="${img.src}" alt="صورة السؤال مكبّرة"><button class="btn wide" data-act="close">إغلاق</button>`; modal.showModal(); }
};
document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]');
  if (el && !el.disabled) Promise.resolve(actions[el.dataset.act]?.(el)).catch(fail);
});
addEventListener('pagehide', () => { if (session && document.body.dataset.view === 'practice') { addTime(); persist(); } });
document.addEventListener('visibilitychange', () => { if (!session || document.body.dataset.view !== 'practice') return; if (document.hidden) { addTime(); persist(); shownAt = 0; } else shownAt = Date.now(); });

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
(async function boot() {
  if (!apiBase || !token) return renderLogin();
  data = store.get('qd_overview');
  try { await refresh(); renderShell(); }
  catch (error) { if (error.message === 'unauthorized') return; if (data) { renderShell(); toast('ما فيه اتصال، هذي آخر بيانات محفوظة'); } else renderLogin('تعذّر الاتصال بالخادم'); }
})();
