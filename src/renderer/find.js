'use strict';
// Find on the page (Ctrl+F, ⌘F on a Mac): every place the words appear in what is on screen (the page, the chat, an
// open window), highlighted without changing the page (CSS Custom Highlight API), the current one brought into view.
// Accents, capitals and the kind of apostrophe do not count: "ete" finds "été", "j'ai" finds "j’ai". When the page
// changes (a video analysed, the chat answering), the search is done again on what is there.
(function () {
  const MAX = 2000; // results at most
  const has = typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight === 'function';
  let ranges = [], cur = -1, query = '', timer = null, observer = null, lastFocus = null;
  const bar = () => $('findBar');
  const isOpen = () => !bar().classList.contains('hidden');

  // One character gives one character (the places found must match the text): small letter, no accent, plain
  // apostrophe and space.
  const SAME = { '’': "'", '‘': "'", '`': "'", '´': "'", 'ʼ': "'", '\u00a0': ' ', '\u202f': ' ', '\u2009': ' ', '\t': ' ', '\n': ' ', '\r': ' ' };
  function fold(c) {
    if (SAME[c]) return SAME[c];
    const d = c.normalize('NFD')[0] || c;
    const l = d.toLowerCase();
    return l.length === 1 ? l : d;
  }
  const foldAll = (s) => { let o = ''; for (let i = 0; i < s.length; i++) o += fold(s[i]); return o; };

  // Where to look: the window open on top if there is one, otherwise the whole screen (the hidden parts are left out).
  function root() {
    const open = [...document.querySelectorAll('.modal')].filter((m) => !m.classList.contains('hidden'));
    return open.length ? open[open.length - 1] : document.body;
  }
  const SKIP = 'script, style, noscript, textarea, select, option, input, #findBar';
  function visible(el, cache) {
    if (cache.has(el)) return cache.get(el);
    let v;
    if (el.closest(SKIP)) v = false;
    else if (typeof el.checkVisibility === 'function') v = el.checkVisibility({ checkVisibilityCSS: true, visibilityProperty: true });
    else v = el.getClientRects().length > 0;
    cache.set(el, v);
    return v;
  }
  // The block a piece of text belongs to: a result never runs from one block to the next.
  function blockOf(el, cache) {
    for (let p = el; p && p !== document.body; p = p.parentElement) {
      if (cache.has(p)) return cache.get(p);
      const d = getComputedStyle(p).display;
      if (!d.startsWith('inline') && d !== 'contents') { cache.set(p, p); return p; }
    }
    return document.body;
  }

  function search() {
    ranges = [];
    const q = foldAll(query.trim()).replace(/ +/g, ' ');
    if (q) {
      const vis = new Map(), blocks = new Map();
      const walker = document.createTreeWalker(root(), NodeFilter.SHOW_TEXT);
      const nodes = [];
      let text = '', lastBlock = null;
      while (walker.nextNode()) {
        const n = walker.currentNode;
        if (!n.nodeValue || !n.parentElement || !visible(n.parentElement, vis)) continue;
        const b = blockOf(n.parentElement, blocks);
        if (lastBlock && b !== lastBlock) text += '\u0001'; // a place no search can cross
        lastBlock = b;
        nodes.push({ n, at: text.length });
        text += foldAll(n.nodeValue);
      }
      // Spaces in a row count as one, as on screen: the text is searched with them squeezed.
      const squeezed = [], map = [];
      for (let i = 0; i < text.length; i++) {
        if (text[i] === ' ' && squeezed.length && squeezed[squeezed.length - 1] === ' ') continue;
        squeezed.push(text[i]);
        map.push(i);
      }
      const hay = squeezed.join('');
      const where = (pos) => {
        let lo = 0, hi = nodes.length - 1;
        while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (nodes[mid].at <= pos) lo = mid; else hi = mid - 1; }
        return { node: nodes[lo].n, offset: Math.min(pos - nodes[lo].at, nodes[lo].n.nodeValue.length) };
      };
      for (let from = 0; ranges.length < MAX;) {
        const k = hay.indexOf(q, from);
        if (k < 0) break;
        const a = where(map[k]), b = where(map[k + q.length - 1] + 1);
        try {
          const r = document.createRange();
          r.setStart(a.node, a.offset);
          r.setEnd(b.node, b.offset);
          ranges.push(r);
        } catch (_) {}
        from = k + q.length;
      }
    }
    if (has) {
      if (ranges.length) CSS.highlights.set('carnet-find', new Highlight(...ranges)); else CSS.highlights.delete('carnet-find');
    }
  }
  function show(i, reveal) {
    const n = ranges.length;
    cur = n ? ((i % n) + n) % n : -1;
    if (has) { if (cur >= 0) CSS.highlights.set('carnet-find-now', new Highlight(ranges[cur])); else CSS.highlights.delete('carnet-find-now'); }
    $('findCount').textContent = !query.trim() ? '' : n ? t('{i} of {n}', { i: cur + 1, n: n >= MAX ? MAX + '+' : n }) : t('No result');
    bar().classList.toggle('none', !!query.trim() && !n);
    if (reveal && cur >= 0) bringIntoView(ranges[cur]);
  }
  // A result is well in view when it is inside each box around it that clips it, 30 px away from the edges of
  // the boxes that scroll (the same rule decides whether the page has to move to show it).
  const MARGIN = 30;
  function boxesOf(el, cache) {
    if (!el || el === document.documentElement) return [];
    if (cache.has(el)) return cache.get(el);
    const list = boxesOf(el.parentElement, cache).slice();
    const cs = getComputedStyle(el);
    if (/(auto|scroll|hidden)/.test(cs.overflowY + cs.overflowX)) {
      const scrolls = /(auto|scroll)/.test(cs.overflowY + cs.overflowX) && (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth);
      list.unshift({ el, scrolls });
    }
    cache.set(el, list);
    return list;
  }
  const fits = (r, box, scrolls) => {
    const m = scrolls && box.height > 4 * MARGIN ? MARGIN : 0;
    return r.top >= box.top + m && r.bottom <= box.bottom - m;
  };
  const wellInView = (r, boxes) => r.height > 0 && r.top >= 0 && r.bottom <= innerHeight && boxes.every((b) => fits(r, b.el.getBoundingClientRect(), b.scrolls));
  // Each box that scrolls, from the closest to the farthest, shows the result (in its middle when it was not well in
  // view).
  function bringIntoView(range) {
    for (const b of boxesOf(range.startContainer.parentElement, new Map())) {
      if (!b.scrolls) continue;
      const p = b.el, r = range.getBoundingClientRect(), box = p.getBoundingClientRect();
      if (!fits(r, box, true)) p.scrollTop += r.top - box.top - box.height / 2 + r.height / 2;
      if (r.left < box.left || r.right > box.right) p.scrollLeft += r.left - box.left - box.width / 2;
    }
  }
  // Where to start: the first result well in view (the page does not move), otherwise the first one after what is
  // on screen, otherwise the first one.
  function firstInView() {
    const cache = new Map();
    let after = -1;
    for (let i = 0; i < ranges.length; i++) {
      const r = ranges[i].getBoundingClientRect();
      if (wellInView(r, boxesOf(ranges[i].startContainer.parentElement, cache))) return i;
      if (after < 0 && r.height > 0 && r.top >= innerHeight / 2) after = i;
    }
    return Math.max(0, after);
  }

  function run(keep) {
    const before = cur >= 0 && ranges[cur] ? ranges[cur].getBoundingClientRect().top : null;
    search();
    if (keep && before !== null && ranges.length) {
      // The page changed under the search: stay on the result at the same place, or the closest one.
      let best = 0, d = Infinity;
      ranges.forEach((r, i) => { const x = Math.abs(r.getBoundingClientRect().top - before); if (x < d) { d = x; best = i; } });
      show(best, false);
    } else show(firstInView(), true);
  }
  function watch(on) {
    if (observer) { observer.disconnect(); observer = null; }
    if (!on) return;
    observer = new MutationObserver((list) => {
      if (list.every((m) => bar().contains(m.target))) return;
      clearTimeout(timer);
      timer = setTimeout(() => run(true), 250);
    });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class', 'hidden', 'open'] });
  }

  function open() {
    if (!isOpen()) lastFocus = document.activeElement;
    const sel = String(window.getSelection ? window.getSelection() : '').trim();
    bar().classList.remove('hidden');
    const input = $('findInput');
    if (sel && sel.length <= 80 && !/\n/.test(sel)) input.value = sel;
    input.focus();
    input.select();
    query = input.value;
    run(false);
    watch(true);
  }
  function close() {
    bar().classList.add('hidden');
    watch(false);
    clearTimeout(timer);
    ranges = [];
    cur = -1;
    if (has) { CSS.highlights.delete('carnet-find'); CSS.highlights.delete('carnet-find-now'); }
    if (lastFocus && document.contains(lastFocus) && lastFocus !== document.body) { try { lastFocus.focus(); } catch (_) {} }
  }
  const next = () => { if (!ranges.length) run(false); else show(cur + 1, true); };
  const prev = () => { if (!ranges.length) run(false); else show(cur - 1, true); };

  $('findInput').oninput = () => { query = $('findInput').value; clearTimeout(timer); timer = setTimeout(() => run(false), 120); };
  $('findInput').onkeydown = (e) => {
    if (e.key === 'Enter') { e.preventDefault(); clearTimeout(timer); if (query !== $('findInput').value) { query = $('findInput').value; run(false); } else if (e.shiftKey) prev(); else next(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
  };
  $('findNext').onclick = next;
  $('findPrev').onclick = prev;
  $('findClose').onclick = close;

  window.findBar = { open, close, next, prev, isOpen, count: () => ranges.length, current: () => cur };
})();
