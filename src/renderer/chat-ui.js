'use strict';
// The chat panel of the journal screen. The person writes a request; Gemini acts on the journal through the tools (main
// process: chat.js, tools.js). Here: the requests, what was done (each action and what it changed), the questions that
// wait for the person's OK, Undo, the restore points.
(function () {
  let C = null;            // state of the chat, from the main process
  let points = null;       // restore points, while their list is open
  let toBottom = false;    // scroll to the end at the next drawing
  const opened = new Set(); // lists of changes the person opened (kept open when the panel is drawn again)
  const J = () => window.journalUI;
  const S = () => (J() && J().state && J().state()) || null;
  const esc = (x) => String(x == null ? '' : x).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const loc = () => i18n.locale;
  const shortDay = (ts) => new Date(ts).toLocaleDateString(loc(), { day: '2-digit', month: '2-digit' });
  const clock = (ts) => new Date(ts).toLocaleTimeString(loc(), { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const short = (x, n = 70) => { const s = String(x || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  const cleanErr = (err) => String((err && err.message) || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  const isOpen = () => !$('chatPanel').classList.contains('hidden');
  const EXAMPLES = [
    'Add a step forward from this video, with its story, and find the videos where it applies',
    'Sam is my neighbour, not my brother: keep it as a permanent fact',
    'What did I say about moving to another city?',
    'Write the stories of the steps forward of this video',
  ];

  function setOpen(on) {
    $('chatPanel').classList.toggle('hidden', !on);
    document.querySelector('.j-body').classList.toggle('chat-open', on);
    $('btnJChat').classList.toggle('sel', on);
    try { localStorage.setItem('carnet.chatOpen', on ? '1' : '0'); } catch (_) {}
    if (on) { toBottom = true; refresh(); setTimeout(() => $('chatInput').focus(), 0); }
  }
  async function refresh() {
    try { C = await window.api.chatState(); } catch (_) { return; }
    render();
  }

  // ---------- Text of Gemini ----------
  // The items Gemini points at with their id in brackets: a link with their title.
  function ref(id) {
    const s = S();
    if (!s) return null;
    const e = s.entries.find((x) => x.id === id);
    if (e) return { go: { type: 'entry', id }, text: `${shortDay(e.date)} · ${(e.analysis && e.analysis.titre) || e.title || t('Untitled')}` };
    const sj = s.sujets.find((x) => x.id === id);
    if (sj) return { go: { type: 'sujet', id }, text: sj.titre };
    const st = ((s.progress && s.progress.items) || []).find((x) => x.id === id);
    if (st) return { go: { type: 'step', id }, text: st.text };
    const f = (s.faits || []).find((x) => x.id === id);
    if (f) return { go: { type: 'precisions' }, text: f.text };
    const p = s.profile ? [...(s.profile.facts || []), ...(s.profile.strengths || []), ...(s.profile.weaknesses || [])].find((x) => x.id === id) : null;
    if (p) return { go: { type: 'you' }, text: p.text };
    return null;
  }
  // Paragraphs, lists, bold, and the links of the items.
  function fmt(text) {
    const inline = (s) => esc(s).replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>').replace(/\[([a-z][a-z0-9]+)\]/gi, (m, id) => {
      const r = ref(id);
      if (r) return `<span class="chat-ref" data-go="${esc(JSON.stringify(r.go))}" title="${esc(r.text)}">${esc(short(r.text))}</span>`;
      // An id of Carnet that is no longer in the journal (deleted, undone, restore point).
      return /^[a-z][a-z0-9]{7,}$/i.test(id) ? `<span class="chat-ref gone">${esc(t('no longer in the journal'))}</span>` : m;
    });
    const out = [];
    let items = null;
    for (const line of String(text || '').split('\n')) {
      const m = /^\s*(?:[-*•]|\d+[.)])\s+(.*)$/.exec(line);
      if (m) { (items = items || []).push(`<li>${inline(m[1])}</li>`); continue; }
      if (items) { out.push(`<ul>${items.join('')}</ul>`); items = null; }
      if (line.trim()) out.push(`<p>${inline(line)}</p>`);
    }
    if (items) out.push(`<ul>${items.join('')}</ul>`);
    return out.join('');
  }

  // ---------- A request ----------
  const ICON = { done: '✓', running: '…', ask: '?', declined: '✕', error: '!', stopped: '■' };
  function changesHtml(key, list, more) {
    if (!list || !list.length) return '';
    return `<details class="cq-changes" data-key="${key}" ${opened.has(key) ? 'open' : ''}><summary>${esc(tn(list.length + (more || 0), '{n} change', '{n} changes'))}</summary>
      <ul>${list.map((c) => `<li class="${esc(c.op || '')}">${esc(c.text || c)}</li>`).join('')}${more ? `<li class="muted">${esc(tn(more, 'and {n} more', 'and {n} more'))}</li>` : ''}</ul></details>`;
  }
  function stepHtml(s) {
    if (s.status === 'ask' && s.ask) {
      return `<div class="cq-ask" data-step="${s.id}">
        <div class="cq-ask-title">${esc(t('Waiting for your OK:'))} <b>${esc(t(s.title))}</b></div>
        <ul>${s.ask.lines.map((l) => `<li>${esc(l)}</li>`).join('')}${s.ask.more ? `<li class="muted">${esc(tn(s.ask.more, 'and {n} more change', 'and {n} more changes'))}</li>` : ''}</ul>
        <div class="cq-ask-btns"><button class="btn primary small-btn" data-ok="1">${t('Do it')}</button><button class="btn small-btn" data-ok="0">${t('Don’t')}</button></div></div>`;
    }
    const text = s.status === 'error' ? `${t(s.title)}: ${s.error || ''}`
      : s.status === 'declined' ? t('Not done, you said no: {what}', { what: t(s.title) })
        : s.status === 'stopped' ? t('Stopped: {what}', { what: t(s.title) })
          : s.say || t(s.title);
    return `<div class="cq-step ${s.status}${s.changes ? ' changed' : ''}"><span class="cq-icon">${ICON[s.status] || '·'}</span><div class="cq-say">${esc(text)}${changesHtml(s.id, s.changes, s.more)}</div></div>`;
  }
  function requestHtml(r, i) {
    const running = C.running === r.id;
    const sep = r.newConversation && i > 0 ? `<div class="cq-sep"><span>${t('New conversation')}</span></div>` : '';
    const foot = [shortDay(r.at) + ' ' + clock(r.at)];
    if (r.calls) foot.push(tn(r.calls, '{n} Gemini call', '{n} Gemini calls'));
    if (r.nChanges) foot.push(tn(r.nChanges, '{n} change', '{n} changes'));
    let undo = '';
    if (r.undone) {
      undo = `<span class="cq-undone">${esc(r.undone.skippedCount ? tn(r.undone.skippedCount, 'Undone, except {n} change made since', 'Undone, except {n} changes made since') : t('Undone'))}</span>`;
      if (r.undone.skipped && r.undone.skipped.length) undo += changesHtml(r.id + '-kept', r.undone.skipped.map((x) => ({ op: 'kept', text: x })), Math.max(0, r.undone.skippedCount - r.undone.skipped.length));
    } else if (r.canUndo && !running) undo = `<button class="btn small-btn" data-undo="${r.id}" title="${esc(t('Puts back what this request changed. What changed again since stays as it is.'))}">${t('Undo')}</button>`;
    else if (r.nChanges && r.restored) undo = `<span class="muted">${t('The journal went back to an earlier restore point')}</span>`;
    else if (r.nChanges && r.tooOld) undo = `<span class="muted">${t('Too old to undo: use a restore point')}</span>`;
    return `${sep}<div class="cq${running ? ' running' : ''}" data-req="${r.id}">
      <div class="cq-user">${esc(r.text)}</div>
      ${(r.notes || []).map((n) => `<div class="cq-note">${fmt(n)}</div>`).join('')}
      ${(r.steps || []).length ? `<div class="cq-steps">${r.steps.map(stepHtml).join('')}</div>` : ''}
      ${running && (r.thinking || !(r.steps || []).length) ? `<div class="cq-step running"><span class="cq-icon">…</span><div class="cq-say">${t('Gemini is thinking')}</div></div>` : ''}
      ${r.reply ? `<div class="cq-reply">${fmt(r.reply)}</div>` : ''}
      ${r.error ? `<div class="cq-err">${esc(r.error)}</div>` : ''}
      ${running ? '' : `<div class="cq-foot"><span>${esc(foot.join(' · '))}</span><div class="spacer"></div>${undo}</div>`}
    </div>`;
  }
  function emptyHtml() {
    if (!C.dir) return `<p class="muted chat-empty">${t('Choose the journal folder first.')}</p>`;
    if (!C.hasKey) return `<p class="muted chat-empty">${t('The chat works with Gemini: add a Gemini key in Settings.')}</p>`;
    return `<div class="chat-empty"><p>${t('Ask Carnet to do things in your journal: add a step forward and link it to the videos where it applies, add permanent facts, correct a video, sort subjects, find what you said.')}</p>
      <p class="muted small">${t('Each request gets a restore point and can be undone. Deleting, merging subjects, analysing a video again, or changing more than 10 things at once waits for your OK.')}</p>
      <p class="muted small">${t('For example:')}</p>
      <div class="chat-examples">${EXAMPLES.map((x) => `<button class="chip chat-ex">${esc(t(x))}</button>`).join('')}</div></div>`;
  }

  function render() {
    if (!C || !isOpen()) return;
    const log = $('chatLog');
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
    const list = C.requests.slice(-40);
    log.innerHTML = list.length ? list.map(requestHtml).join('') : emptyHtml();
    if (atBottom || toBottom) log.scrollTop = log.scrollHeight;
    toBottom = false;
    log.querySelectorAll('[data-ok]').forEach((b) => (b.onclick = () => approve(b.closest('[data-step]').dataset.step, b.dataset.ok === '1')));
    log.querySelectorAll('[data-undo]').forEach((b) => (b.onclick = () => undo(b.dataset.undo)));
    log.querySelectorAll('.chat-ref').forEach((x) => (x.onclick = () => { try { J().go(JSON.parse(x.dataset.go)); } catch (_) {} }));
    log.querySelectorAll('.chat-ex').forEach((b) => (b.onclick = () => { $('chatInput').value = b.textContent; $('chatInput').focus(); }));
    log.querySelectorAll('details[data-key]').forEach((d) => (d.ontoggle = () => { if (d.open) opened.add(d.dataset.key); else opened.delete(d.dataset.key); }));
    const running = !!C.running;
    show('btnChatStop', running);
    $('btnChatSend').disabled = running || !C.ready;
    $('chatInput').disabled = !C.ready;
    $('btnChatNew').disabled = running;
    $('chatInfo').textContent = running ? t('Working on it…') : C.ready ? tn(C.usage.left, '{n} Gemini call left today', '{n} Gemini calls left today') : '';
  }

  // ---------- Actions ----------
  async function sendNow() {
    const text = $('chatInput').value.trim();
    if (!text || !C || C.running || !C.ready) return;
    try {
      C = await window.api.chatSend({ text, view: J() ? J().page() : null });
      $('chatInput').value = '';
      toBottom = true;
      render();
    } catch (err) { showToast(cleanErr(err)); }
  }
  async function approve(step, ok) {
    try { C = await window.api.chatApprove({ step, ok }); } catch (err) { showToast(cleanErr(err)); }
    render();
  }
  async function undo(id) {
    try {
      const r = await window.api.chatUndo({ id });
      C = r.state;
      showToast(r.result.skippedCount ? tn(r.result.skippedCount, 'Undone, except {n} change made since.', 'Undone, except {n} changes made since.') : t('Undone.'));
      if (points) points = await window.api.chatPoints();
    } catch (err) { showToast(cleanErr(err)); }
    render();
    if (points) drawPoints();
  }
  async function restore(id) {
    if (!confirm(t('Put the whole journal back as it was at this restore point? Everything that changed since goes back, analyses of videos included. Videos added since stay, and are analysed again. A restore point of the journal as it is now is made first, so you can come back to it.'))) return;
    try {
      const r = await window.api.chatRestore({ id });
      C = r.state;
      points = await window.api.chatPoints();
      showToast(r.result.added ? tn(r.result.added, 'Journal put back. {n} video added since is analysed again.', 'Journal put back. {n} videos added since are analysed again.') : t('Journal put back as it was at that point.'));
    } catch (err) { showToast(cleanErr(err)); }
    render();
    drawPoints();
  }
  function drawPoints() {
    const box = $('chatPoints');
    if (!points) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    box.innerHTML = `<div class="cp-head"><b>${t('Restore points')}</b><span class="muted small">${t('The whole journal as it was at that time. One is made before each request that changes the journal; the last 30 are kept in the Backups folder of the journal.')}</span></div>
      ${points.length ? `<div class="cp-list">${points.map((p) => `<div class="cp-row"><span class="cp-when">${shortDay(p.at)} ${clock(p.at)}</span><span class="cp-label" title="${esc(p.label)}">${esc(p.kind === 'request' ? t('Before: {text}', { text: p.label }) : p.label)}</span><button class="link-btn" data-point="${p.id}">${t('Go back to it')}</button></div>`).join('')}</div>`
        : `<p class="muted small">${t('None yet.')}</p>`}`;
    box.querySelectorAll('[data-point]').forEach((b) => (b.onclick = () => restore(b.dataset.point)));
  }

  $('btnJChat').onclick = () => setOpen(!isOpen());
  $('btnChatClose').onclick = () => setOpen(false);
  $('btnChatSend').onclick = sendNow;
  $('btnChatStop').onclick = async () => { try { C = await window.api.chatStop(); } catch (_) {} render(); };
  $('btnChatNew').onclick = async () => {
    try { C = await window.api.chatNew(); showToast(t('New conversation: Gemini no longer reads the earlier requests.')); } catch (err) { showToast(cleanErr(err)); }
    render();
  };
  $('btnChatPoints').onclick = async () => {
    if (points) { points = null; drawPoints(); return; }
    try { points = await window.api.chatPoints(); } catch (err) { showToast(cleanErr(err)); points = null; }
    drawPoints();
  };
  $('chatInput').onkeydown = (ev) => { if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); sendNow(); } };

  window.api.onChatUpdate((s) => { C = s; render(); });
  // A page opened by Gemini: only while the journal is on screen (not over the editor).
  window.api.onChatNav((v) => { if (J() && !$('journalScreen').classList.contains('hidden')) J().go(v); });
  // The titles of the items in the answers come from the journal: drawn again when it changes (at most once a second).
  let jsTimer = null;
  window.api.onJournalState(() => { if (!isOpen() || jsTimer) return; jsTimer = setTimeout(() => { jsTimer = null; render(); }, 1000); });

  let wasOpen = false;
  try { wasOpen = localStorage.getItem('carnet.chatOpen') === '1'; } catch (_) {}
  if (wasOpen) setOpen(true); else refresh();
})();
