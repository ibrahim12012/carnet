'use strict';
// Keyboard shortcuts of the window, and their list (F1 or ?). Ctrl is ⌘ on a Mac. The single keys of the editor
// (Space, I, O, C…), N and Esc in the recording window are in app.js; this list shows them too.
(function () {
  const mac = window.api.platform === 'darwin';
  // The names written on the keys (Maj, Entrée, Échap in French; the symbols on a Mac).
  const KEY = mac
    ? { mod: '⌘', alt: '⌥', shift: '⇧', enter: '↩', esc: 'esc', space: 'space', del: ['fn', '⌫'] }
    : { mod: t('Ctrl'), alt: 'Alt', shift: t('Shift'), enter: t('Enter'), esc: t('Esc'), space: t('Space'), del: [t('Del')] };
  const mod = (e) => (mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !e.altKey;
  const plain = (e) => !e.ctrlKey && !e.metaKey && !e.altKey;
  const typing = (e) => !!(e.target && e.target.matches && e.target.matches('input, textarea, select, [contenteditable="true"]'));
  const journalOn = () => !$('journalScreen').classList.contains('hidden');
  const recording = () => !$('modal').classList.contains('hidden');
  const windowOpen = () => [...document.querySelectorAll('.modal')].some((m) => !m.classList.contains('hidden'));
  const keysOpen = () => !$('keysModal').classList.contains('hidden');
  const navButtons = () => [...document.querySelectorAll('.j-nav [data-nav]')].slice(0, 6);
  const J = () => window.journalUI;

  // ---------- The list ----------
  const esc = (x) => String(x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  // One shortcut stays on one line (Ctrl+F); a long list of them goes to the next line between two.
  const k = (...keys) => `<span class="kc">${keys.map((x) => `<kbd>${esc(x)}</kbd>`).join('+')}</span>`;
  const or = (...ways) => ways.map((w) => `<span class="kc">${w}</span>`).join(` <span class="muted">${esc(t('or'))}</span> `);
  const sl = (...ways) => ways.join(' <span class="muted">/</span> ');
  const name = (b) => (b.childNodes[0] ? b.childNodes[0].textContent : b.textContent).trim();
  function rows() {
    const { mod: M, shift: S } = KEY;
    return [
      [t('Everywhere'), [
        [t('Find on the page'), k(M, 'F')],
        [t('Next result, previous result'), or(sl(k(KEY.enter), k(S, KEY.enter)), sl(k('F3'), k(S, 'F3')))],
        [t('Settings'), k(M, ',')],
        [t('Zoom in, zoom out, normal size'), sl(k(M, '+'), k(M, '−'), k(M, '0'))],
        [t('This list'), or(k('F1'), k('?'))],
        [t('Close the search or this list'), k(KEY.esc)],
      ]],
      [t('Journal'), [
        [t('Search the journal'), or(k(M, 'K'), k('/'))],
        [t('Chat: open it, go to its field, close it'), k(M, 'J')],
        [t('Previous page, next page'), mac ? sl(k(M, '['), k(M, ']')) : sl(k(KEY.alt, '←'), k(KEY.alt, '→')), t('Also with the side buttons of the mouse')],
        [t('New entry'), k('N')],
        [t('Send in the chat, new line'), sl(k(KEY.enter), k(S, KEY.enter))],
      ]],
      [t('Pages'), navButtons().map((b, i) => [name(b), k(M, String(i + 1))]), 'grid'],
      [t('Video, on its page and in the editor'), [
        [t('Play, pause'), k(KEY.space)],
        [t('1 second back, forward'), sl(k('←'), k('→'))],
        [t('5 seconds back, forward'), sl(k(S, '←'), k(S, '→'))],
      ]],
      [t('Editor'), [
        [t('One frame back, forward'), sl(k(','), k('.'))],
        [t('Start and end of the part to cut'), sl(k('I'), k('O'))],
        [t('Scissors'), k('C')],
        [t('Delete the selection or the clip'), k(...KEY.del)],
        [t('Add a chapter'), k('M')],
        [t('Record a clip here'), k('R')],
        [t('New video'), k('N')],
        [t('Leave the scissors'), k(KEY.esc)],
      ]],
      [t('Recording'), [
        [t('Cancel (asks first after a minute)'), k(KEY.esc)],
      ]],
    ];
  }
  function openKeys() {
    $('keysBody').innerHTML = rows().map(([title, list, grid]) => `<div class="keys-group"><h3>${esc(title)}</h3>
      ${grid ? `<div class="keys-grid">${list.map(([what, keys]) => `<div class="keys-cell">${keys}<span>${esc(what)}</span></div>`).join('')}</div>`
    : list.map(([what, keys, note]) => `<div class="keys-row"><span class="keys-what">${esc(what)}${note ? `<span class="keys-note">${esc(note)}</span>` : ''}</span><span class="keys-keys">${keys}</span></div>`).join('')}</div>`).join('');
    $('keysModal').classList.remove('hidden');
    $('btnKeysClose').focus();
  }
  const closeKeys = () => $('keysModal').classList.add('hidden');
  $('btnKeysClose').onclick = closeKeys;
  $('keysModal').onclick = (e) => { if (e.target === $('keysModal')) closeKeys(); };
  $('btnJKeys').onclick = openKeys;

  // ---------- The keys ----------
  function focusSearch() { const s = $('jSearch'); s.focus(); s.select(); }
  // The video of the page, unless the keys go to something else (a field, the video itself, the chat).
  function pageVideo(e) {
    const v = $('entryVideo');
    if (!v || e.target === v || typing(e) || (e.target.closest && e.target.closest('#chatPanel, #findBar'))) return null;
    return v.checkVisibility ? (v.checkVisibility() ? v : null) : v;
  }

  // Listened to before the other keys of the window (app.js): Esc closes the search before it cancels a recording.
  window.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing) return;
    const key = e.key, low = key.length === 1 ? key.toLowerCase() : key;
    // Find on the page: everywhere, also from a field.
    if (mod(e) && low === 'f') { e.preventDefault(); closeKeys(); window.findBar.open(); return; }
    // Next and previous result (the bar opens if it was closed).
    if ((mod(e) && low === 'g') || (key === 'F3' && !e.ctrlKey && !e.metaKey && !e.altKey)) {
      e.preventDefault();
      if (!window.findBar.isOpen()) { closeKeys(); window.findBar.open(); } else if (e.shiftKey) window.findBar.prev(); else window.findBar.next();
      return;
    }
    if (key === 'Escape' && keysOpen()) { e.preventDefault(); e.stopPropagation(); closeKeys(); return; }
    if (key === 'Escape' && window.findBar.isOpen()) { e.preventDefault(); e.stopPropagation(); window.findBar.close(); return; }
    if (key === 'F1' || (key === '?' && !typing(e) && !e.ctrlKey && !e.metaKey)) { e.preventDefault(); keysOpen() ? closeKeys() : openKeys(); return; }
    // The list open: the single keys of the window do nothing behind it (N, Space…).
    if (keysOpen() && plain(e)) { e.stopPropagation(); return; }
    if (mod(e) && key === ',') {
      e.preventDefault();
      if (!recording() && $('settingsModal').classList.contains('hidden')) { closeKeys(); J().openSettings(); }
      return;
    }
    // The rest: the journal screen, no window open over it.
    if (!journalOn() || windowOpen()) return;
    if ((mod(e) && low === 'k') || (key === '/' && plain(e) && !typing(e))) { e.preventDefault(); focusSearch(); return; }
    if (mod(e) && low === 'j') { e.preventDefault(); window.chatUI.toggle(); return; }
    if (mod(e) && !e.shiftKey && /^(Digit|Numpad)[1-6]$/.test(e.code)) { e.preventDefault(); const b = navButtons()[+e.code.slice(-1) - 1]; if (b) b.click(); return; }
    const backKeys = mac ? mod(e) && (key === '[' || key === ']' || (!typing(e) && (key === 'ArrowLeft' || key === 'ArrowRight')))
      : e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (key === 'ArrowLeft' || key === 'ArrowRight');
    if (backKeys) { e.preventDefault(); if (key === 'ArrowLeft' || key === '[') J().back(); else J().forward(); return; }
    if (key === 'Escape' && typing(e) && ['jSearch', 'chatInput'].includes(e.target.id)) { e.target.blur(); return; }
    if (!plain(e)) return;
    const v = pageVideo(e);
    if (!v) return;
    if (e.code === 'Space') { e.preventDefault(); if (v.paused) v.play().catch(() => {}); else v.pause(); }
    else if (key === 'ArrowLeft' || key === 'ArrowRight') {
      e.preventDefault();
      const step = (key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 5 : 1);
      v.currentTime = Math.max(0, Math.min(Number.isFinite(v.duration) ? v.duration : Infinity, v.currentTime + step));
    }
  }, true);
  // The side buttons of the mouse: previous and next page of the journal.
  window.addEventListener('mouseup', (e) => {
    if ((e.button !== 3 && e.button !== 4) || !journalOn() || windowOpen()) return;
    e.preventDefault();
    if (e.button === 3) J().back(); else J().forward();
  });

  // The shortcuts said where they are used.
  $('btnJChat').title = `${$('btnJChat').title} (${KEY.mod}+J)`;
  $('jSearch').placeholder = `${$('jSearch').placeholder} (${KEY.mod}+K)`;
  $('btnJKeys').title = 'F1';
  $('findPrev').title = `${t('Previous result')} (${KEY.shift}+${KEY.enter})`;
  $('findNext').title = `${t('Next result')} (${KEY.enter})`;
  $('findClose').title = `${t('Close')} (${KEY.esc})`;
  window.shortcuts = { open: openKeys, close: closeKeys };
})();
