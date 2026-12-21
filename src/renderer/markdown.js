'use strict';
// The Markdown of the texts Gemini writes in the chat: titles, paragraphs (a line break stays a line break), lists
// (numbered or not, nested, tasks), bold, italics, struck out, code (in a line or as a block), quotes, tables,
// separators, links. Everything is escaped: no HTML written by Gemini reaches the page. Links are not real <a> (they
// would replace Carnet in its window): a span with data-url, opened in the browser by chat-ui.js.
// render(text, { refs }): refs(id) gives the HTML of a Carnet item written [id], or null to leave the text as it is.
(function (root) {
  const esc = (x) => String(x == null ? '' : x).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
  const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
  const HR = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
  const QUOTE = /^\s{0,3}>\s?(.*)$/;
  const ITEM = /^(\s*)([-*+•]|\d{1,4}[.)])\s+(.*)$/;
  const isSep = (l) => typeof l === 'string' && /\|/.test(l) && /-/.test(l) && /^[\s|:-]+$/.test(l);
  const isRow = (l) => typeof l === 'string' && /\|/.test(l) && !!l.trim();
  const indentOf = (l) => /^\s*/.exec(String(l).replace(/\t/g, '    '))[0].length;
  const numbered = (m) => /\d/.test(m[2]);
  const startsBlock = (lines, i) => {
    const l = lines[i];
    return FENCE.test(l) || HEADING.test(l) || HR.test(l) || QUOTE.test(l) || ITEM.test(l) || (isRow(l) && isSep(lines[i + 1]));
  };

  // ---------- In a line ----------
  // What is already HTML waits aside (\u0001n\u0002) until the end, so that nothing inside it is read again.
  function spans(text, refs, keep, inLink) {
    const hold = (html) => '\u0001' + (keep.push(html) - 1) + '\u0002';
    const link = (url, label) => hold(`<span class="md-link" data-url="${esc(url)}" title="${esc(url)}">`) + label + hold('</span>');
    let h = String(text == null ? '' : text);
    h = h.replace(/\\([\\`*_{}[\]()#+\-.!|~>])/g, (m, c) => hold(esc(c)));
    h = h.replace(/(`+)(?!`)(.+?)(?<!`)\1(?!`)/g, (m, ticks, code) => hold(`<code class="md-code">${esc(code.trim())}</code>`));
    if (!inLink) {
      h = h.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (m, label, url) => link(url, spans(label, refs, keep, true)));
      h = h.replace(/(^|[\s(])(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"])/g, (m, before, url) => before + link(url, hold(esc(url))));
    }
    h = h.replace(/\[([a-z][a-z0-9]+)\](?!\()/gi, (m, id) => { const r = refs(id); return r ? hold(r) : m; });
    h = esc(h);
    h = h.replace(/\*\*\*(?=\S)([\s\S]*?\S)\*\*\*/g, '<strong><em>$1</em></strong>');
    h = h.replace(/(^|[^\w])___(?=\S)([\s\S]*?\S)___(?!\w)/g, '$1<strong><em>$2</em></strong>');
    h = h.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<strong>$1</strong>');
    h = h.replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?!\w)/g, '$1<strong>$2</strong>');
    h = h.replace(/(^|[^\w*])\*(?=[^\s*])([^*]*?[^\s*])\*(?![\w*])/g, '$1<em>$2</em>');
    h = h.replace(/(^|[^\w])_(?=[^\s_])([^_]*?[^\s_])_(?!\w)/g, '$1<em>$2</em>');
    h = h.replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>');
    return h;
  }
  function inline(text, refs) {
    const keep = [];
    let h = spans(text, refs, keep, false);
    for (let k = 0; k < 8 && /\u0001\d+\u0002/.test(h); k++) h = h.replace(/\u0001(\d+)\u0002/g, (m, n) => keep[+n]);
    return h;
  }

  // ---------- Blocks ----------
  const cells = (row) => String(row).trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim());
  const alignOf = (c) => { const l = c.startsWith(':'), r = c.endsWith(':'); return l && r ? 'center' : r ? 'right' : ''; };
  function table(head, align, rows, refs) {
    const cell = (tag, c, k) => `<${tag}${align[k] ? ` style="text-align:${align[k]}"` : ''}>${inline(c, refs)}</${tag}>`;
    return `<div class="md-table"><table><thead><tr>${head.map((c, k) => cell('th', c, k)).join('')}</tr></thead>`
      + `<tbody>${rows.map((r) => `<tr>${head.map((_, k) => cell('td', r[k] || '', k)).join('')}</tr>`).join('')}</tbody></table></div>`;
  }
  function dedent(lines) {
    const ind = lines.filter((l) => l.trim()).reduce((n, l) => Math.min(n, indentOf(l)), 99);
    return lines.map((l) => l.replace(/\t/g, '    ').slice(Math.min(ind, indentOf(l))));
  }
  // A list: the items at the indentation of the first one; what is further in belongs to the item above (a list inside,
  // more lines of text). A blank line ends it, unless the list goes on just after.
  function list(lines, start, refs) {
    const base = indentOf(lines[start]);
    const ol = numbered(ITEM.exec(lines[start]));
    const items = [];
    let i = start;
    while (i < lines.length) {
      const l = lines[i];
      if (!l.trim()) {
        const n = lines[i + 1], nm = n !== undefined ? ITEM.exec(n) : null;
        if (n !== undefined && n.trim() && (indentOf(n) > base || (nm && indentOf(n) === base && numbered(nm) === ol))) { items[items.length - 1].body.push(''); i++; continue; }
        break;
      }
      const m = ITEM.exec(l), ind = indentOf(l);
      if (m && ind <= base) {
        if (ind < base || numbered(m) !== ol) break;
        items.push({ num: parseInt(m[2], 10), body: [m[3]] });
        i++;
        continue;
      }
      if (ind > base || (!m && !startsBlock(lines, i))) { items[items.length - 1].body.push(ind > base ? l : l.trim()); i++; continue; }
      break;
    }
    const html = items.map((it) => {
      let head = it.body[0], task = '';
      const tm = /^\[( |x|X)\]\s+(.*)$/.exec(head);
      if (tm) { task = `<span class="md-task">${tm[1] === ' ' ? '☐' : '☑'}</span>`; head = tm[2]; }
      const inner = blocks([head, ...dedent(it.body.slice(1))], refs);
      const one = /^<p>/.test(inner) && inner.indexOf('<p>', 3) === -1 && /<\/p>$/.test(inner);
      return `<li${task ? ' class="md-todo"' : ''}>${one ? task + inner.slice(3, -4) : inner.replace(/^<p>/, '<p>' + task)}</li>`;
    }).join('');
    const from = ol && items.length && items[0].num !== 1 ? ` start="${items[0].num}"` : '';
    return { html: ol ? `<ol${from}>${html}</ol>` : `<ul>${html}</ul>`, next: i };
  }
  function blocks(lines, refs) {
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const l = lines[i];
      let m;
      if (!l.trim()) { i++; continue; }
      if ((m = FENCE.exec(l))) {
        const close = new RegExp(`^\\s{0,3}\\${m[1][0]}{${m[1].length},}\\s*$`);
        const code = [];
        for (i++; i < lines.length && !close.test(lines[i]); i++) code.push(lines[i]);
        i++;
        out.push(`<pre class="md-pre"><code>${esc(dedent(code).join('\n'))}</code></pre>`);
        continue;
      }
      if ((m = HEADING.exec(l))) { out.push(`<div class="md-h md-h${Math.min(m[1].length, 4)}">${inline(m[2], refs)}</div>`); i++; continue; }
      if (HR.test(l)) { out.push('<hr class="md-hr">'); i++; continue; }
      if (QUOTE.test(l)) {
        const inner = [];
        while (i < lines.length && QUOTE.test(lines[i])) inner.push(QUOTE.exec(lines[i++])[1]);
        out.push(`<blockquote class="md-quote">${blocks(inner, refs)}</blockquote>`);
        continue;
      }
      if (isRow(l) && isSep(lines[i + 1])) {
        const head = cells(l), align = cells(lines[i + 1]).map(alignOf), rows = [];
        for (i += 2; i < lines.length && isRow(lines[i]) && !FENCE.test(lines[i]) && !HEADING.test(lines[i]) && !ITEM.test(lines[i]) && !QUOTE.test(lines[i]); i++) rows.push(cells(lines[i]));
        out.push(table(head, align, rows, refs));
        continue;
      }
      if (ITEM.test(l)) { const r = list(lines, i, refs); out.push(r.html); i = r.next; continue; }
      const para = [];
      while (i < lines.length && lines[i].trim() && (!para.length || !startsBlock(lines, i))) para.push(lines[i++].trim());
      out.push(`<p>${para.map((x) => inline(x, refs)).join('<br>')}</p>`);
    }
    return out.join('');
  }

  function render(text, opts = {}) {
    const refs = typeof opts.refs === 'function' ? opts.refs : () => null;
    return blocks(String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n'), refs);
  }
  root.carnetMarkdown = render;
  if (typeof module !== 'undefined' && module.exports) module.exports = render;
})(typeof window !== 'undefined' ? window : globalThis);
