'use strict';
// What a chat request changes in the journal, so that it can be undone, and restore points (full copies of the
// journal). No dependency on Electron.
//
// Changes are found by comparing the journal before and after each action, object by object: a subject, a step
// forward, a permanent fact, the card of a video… Undoing a request puts back what it changed, object by object,
// unless that object changed again since (a newer video analysed, a later request): then it is left as it is, and
// listed. The transcripts and the video files are never part of a change: no action of the chat touches them.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const journal = require('./journal');
const { t } = require('./i18n');

// JSON with sorted keys: two objects with the same content give the same text, whatever the order of their keys.
function stable(v) {
  if (v === undefined || (typeof v === 'number' && !Number.isFinite(v))) return 'null';
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined && typeof v[k] !== 'function').map((k) => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
  return JSON.stringify(v);
}
const clone = (x) => (x === null || x === undefined ? x : JSON.parse(JSON.stringify(x)));
const strip = (o, skip) => {
  if (!skip || !o || typeof o !== 'object') return o;
  const c = { ...o };
  for (const k of skip) delete c[k];
  return c;
};

// The parts of the journal. list: objects with an id; map: objects by key; otherwise compared as a whole (get/set).
// quiet: follows the others (undone with them) but is not counted nor shown.
const P = (d) => journal.progressOf(d);
const F = (d) => journal.profileOf(d);
const arr = (d, k) => (d[k] = Array.isArray(d[k]) ? d[k] : []);
const PARTS = [
  // An entry: its card and everything but its transcript and the name of its file (the file on the disk is renamed
  // to follow the title, it does not go back).
  { name: 'entries', list: (d) => d.entries, skip: ['transcript', 'file', 'renamePending'] },
  { name: 'sujets', list: (d) => d.sujets },
  { name: 'steps', list: (d) => P(d).items },
  { name: 'faits', list: (d) => arr(d, 'faits') },
  { name: 'precisions', list: (d) => arr(d, 'precisions') },
  { name: 'checks', list: (d) => arr(d, 'checks') },
  { name: 'about', list: (d) => F(d).facts },
  { name: 'strengths', list: (d) => F(d).strengths },
  { name: 'weaknesses', list: (d) => F(d).weaknesses },
  { name: 'semaines', map: (d) => (d.semaines = d.semaines && typeof d.semaines === 'object' ? d.semaines : {}) },
  { name: 'bilans', get: (d) => d.bilans, set: (d, v) => { d.bilans = v || []; } },
  { name: 'lookbacks', get: (d) => P(d).lookbacks, set: (d, v) => { P(d).lookbacks = v || []; } },
  { name: 'reports', get: (d) => P(d).reports, set: (d, v) => { P(d).reports = v || []; } },
  { name: 'suggestions', get: (d) => F(d).suggestions, set: (d, v) => { F(d).suggestions = v; } },
  { name: 'traitCheck', get: (d) => F(d).check, set: (d, v) => { F(d).check = v; } },
  { name: 'removed', quiet: true, get: (d) => F(d).removed, set: (d, v) => { F(d).removed = v || []; } },
  { name: 'dismissed', quiet: true, get: (d) => F(d).dismissed, set: (d, v) => { F(d).dismissed = v || []; } },
  { name: 'profileLog', quiet: true, get: (d) => F(d).changes, set: (d, v) => { F(d).changes = v || []; } },
  { name: 'asked', quiet: true, get: (d) => P(d).asked, set: (d, v) => { P(d).asked = v || {}; } },
  { name: 'progressMeta', quiet: true, get: (d) => ({ later: P(d).later, backfilled: P(d).backfilled }), set: (d, v) => { P(d).later = (v && v.later) || 0; P(d).backfilled = (v && v.backfilled) || 0; } },
  { name: 'flags', quiet: true, get: (d) => ({ bilanDue: d.bilanDue, rebuild: d.rebuild }), set: (d, v) => { d.bilanDue = v ? v.bilanDue : undefined; d.rebuild = !!(v && v.rebuild); } },
];
const PART = new Map(PARTS.map((p) => [p.name, p]));
const valueOf = (p, d) => { const v = p.get(d); return v === undefined ? null : v; };

// The journal as it is now, object by object (as text, to compare with later).
function snapshot(data) {
  const snap = new Map();
  for (const p of PARTS) {
    if (p.list) {
      const m = new Map();
      p.list(data).forEach((o, i) => { if (o && o.id) m.set(o.id, { j: stable(strip(o, p.skip)), i }); });
      snap.set(p.name, m);
    } else if (p.map) {
      const m = new Map();
      for (const [k, v] of Object.entries(p.map(data))) m.set(k, { j: stable(v) });
      snap.set(p.name, m);
    } else snap.set(p.name, stable(valueOf(p, data)));
  }
  return snap;
}
// What changed since the snapshot: [{ part, id, i: its place in the list before, before, after }] (null before: added;
// null after: removed).
function diff(snap, data) {
  const out = [];
  for (const p of PARTS) {
    const was = snap.get(p.name);
    if (p.list || p.map) {
      const now = new Map();
      if (p.list) p.list(data).forEach((o, i) => { if (o && o.id) now.set(o.id, { o, i }); });
      else for (const [k, v] of Object.entries(p.map(data))) now.set(k, { o: v });
      for (const [id, b] of was) {
        const n = now.get(id);
        if (!n) { out.push({ part: p.name, id, i: b.i, before: JSON.parse(b.j), after: null }); continue; }
        const j = stable(strip(n.o, p.skip));
        if (j !== b.j) out.push({ part: p.name, id, i: b.i, before: JSON.parse(b.j), after: JSON.parse(j) });
      }
      for (const [id, n] of now) if (!was.has(id)) out.push({ part: p.name, id, i: n.i, before: null, after: JSON.parse(stable(strip(n.o, p.skip))) });
    } else {
      const j = stable(valueOf(p, data));
      if (j !== was) out.push({ part: p.name, before: JSON.parse(was), after: JSON.parse(j) });
    }
  }
  return out;
}
const counted = (list) => list.filter((c) => !(PART.get(c.part) || {}).quiet);
const count = (list) => counted(list).length;
const removals = (list) => counted(list).filter((c) => c.before !== null && c.after === null);

function replaceContent(obj, next, skip = []) {
  for (const k of Object.keys(obj)) if (!skip.includes(k)) delete obj[k];
  Object.assign(obj, clone(strip(next, skip)));
}
// Puts back what the changes changed, the last first. An object that changed again since stays as it is.
// Returns { done, skipped } (lists of changes).
function undo(changes, data) {
  const done = [], skipped = [];
  for (const c of [...changes].reverse()) {
    const p = PART.get(c.part);
    if (!p) { skipped.push(c); continue; }
    if (p.list || p.map) {
      let cur = null, idx = -1, list = null, map = null;
      if (p.list) { list = p.list(data); idx = list.findIndex((o) => o && o.id === c.id); cur = idx >= 0 ? list[idx] : null; }
      else { map = p.map(data); cur = Object.prototype.hasOwnProperty.call(map, c.id) ? map[c.id] : null; }
      if (c.after === null) {
        // Removed by the request: put back where it was (not an entry: its transcript was not kept).
        if (cur || p.skip) { skipped.push(c); continue; }
        if (list) list.splice(Math.min(Number.isFinite(c.i) ? c.i : list.length, list.length), 0, clone(c.before));
        else map[c.id] = clone(c.before);
        done.push(c);
        continue;
      }
      if (!cur) { (c.before === null ? done : skipped).push(c); continue; } // added, and removed since: nothing to do
      if (stable(strip(cur, p.skip)) !== stable(c.after)) { skipped.push(c); continue; }
      if (c.before === null) { if (list) list.splice(idx, 1); else delete map[c.id]; } else if (list) replaceContent(cur, c.before, p.skip); else map[c.id] = clone(c.before);
      done.push(c);
    } else {
      if (stable(valueOf(p, data)) !== stable(c.after)) { skipped.push(c); continue; }
      p.set(data, clone(c.before));
      done.push(c);
    }
  }
  return { done, skipped };
}

// What a list of changes does, in plain words: [{ op: 'add' | 'change' | 'remove', text }].
const LABELS = {
  entries: ['Card of a video: {x}', 'Card of a video: {x}', 'Video taken out: {x}'],
  sujets: ['New subject: {x}', 'Subject: {x}', 'Subject removed: {x}'],
  steps: ['New step forward: {x}', 'Step forward: {x}', 'Step forward deleted: {x}'],
  faits: ['New permanent fact: {x}', 'Permanent fact: {x}', 'Permanent fact deleted: {x}'],
  precisions: ['Clarification of a video: {x}', 'Clarification of a video: {x}', 'Clarification deleted: {x}'],
  checks: ['To check: {x}', 'To check: {x}', 'No longer to check: {x}'],
  about: ['About you, new: {x}', 'About you: {x}', 'About you, removed: {x}'],
  strengths: ['New strength: {x}', 'Strength: {x}', 'Strength removed: {x}'],
  weaknesses: ['New weakness: {x}', 'Weakness: {x}', 'Weakness removed: {x}'],
  semaines: ['Summary of a week: {x}', 'Summary of a week: {x}', 'Summary of a week deleted: {x}'],
};
const WHOLE = { bilans: 'Summaries of a period', lookbacks: 'Look-back', reports: 'How far you’ve come', suggestions: 'Suggested strengths and weaknesses', traitCheck: 'Where you’re at (strengths and weaknesses)' };
const short = (x, n = 110) => { const s = String(x || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
function nameOf(c) {
  const o = c.after || c.before || {};
  if (c.part === 'entries') return (o.analysis && o.analysis.titre) || o.title || '';
  if (c.part === 'semaines') return journal.weekLabel(c.id);
  return o.titre || o.text || o.texte || o.about || '';
}
function describe(list) {
  return counted(list).map((c) => {
    const op = c.before === null ? 'add' : c.after === null ? 'remove' : 'change';
    const L = LABELS[c.part];
    return { op, part: c.part, id: c.id || null, text: L ? t(L[op === 'add' ? 0 : op === 'change' ? 1 : 2], { x: short(nameOf(c)) }) : t(WHOLE[c.part] || c.part) };
  });
}

// ---------- Restore points ----------
// A full copy of journal.json (compressed) before each chat request that changes the journal, in
// Backups/Restore points of the journal folder; the last 30 are kept.
const POINTS_DIR = path.join('Backups', 'Restore points');
const INDEX = 'points.json';
const KEEP_POINTS = 30;
const pointsDir = (dir) => path.join(dir, POINTS_DIR);
function listPoints(dir) {
  try {
    const l = JSON.parse(fs.readFileSync(path.join(pointsDir(dir), INDEX), 'utf8'));
    return Array.isArray(l) ? l.filter((p) => p && p.id && p.file && fs.existsSync(path.join(pointsDir(dir), p.file))) : [];
  } catch (_) { return []; }
}
function writeIndex(dir, list) {
  const f = path.join(pointsDir(dir), INDEX);
  fs.writeFileSync(f + '.tmp', JSON.stringify(list, null, 1));
  fs.renameSync(f + '.tmp', f);
}
function savePoint(dir, data, label, meta = {}) {
  const d = pointsDir(dir);
  fs.mkdirSync(d, { recursive: true });
  const at = Date.now();
  const id = 'r' + at.toString(36) + Math.random().toString(36).slice(2, 5);
  const file = id + '.json.gz';
  const buf = zlib.gzipSync(Buffer.from(JSON.stringify(data), 'utf8'), { level: 3 });
  fs.writeFileSync(path.join(d, file + '.tmp'), buf);
  fs.renameSync(path.join(d, file + '.tmp'), path.join(d, file));
  const p = { id, at, label: short(label, 200), file, videos: data.entries.length, size: buf.length, ...meta };
  const list = [...listPoints(dir), p];
  for (const x of list.slice(0, Math.max(0, list.length - KEEP_POINTS))) { try { fs.rmSync(path.join(d, x.file), { force: true }); } catch (_) {} }
  writeIndex(dir, list.slice(-KEEP_POINTS));
  return p;
}
function dropPoint(dir, id) {
  const list = listPoints(dir);
  const p = list.find((x) => x.id === id);
  if (!p) return;
  try { fs.rmSync(path.join(pointsDir(dir), p.file), { force: true }); } catch (_) {}
  writeIndex(dir, list.filter((x) => x !== p));
}
function readPoint(dir, id) {
  const p = listPoints(dir).find((x) => x.id === id);
  if (!p) throw new Error(t('This restore point no longer exists.'));
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(pointsDir(dir), p.file))).toString('utf8'));
}
// The journal of a restore point, with what must not be lost: the videos added since stay (to be analysed again: their
// transcript stays, their card is made again), with their clarifications; each video keeps the name its file has now.
function restoreData(raw, current) {
  const next = journal.fromRaw(raw);
  const cur = new Map(current.entries.map((e) => [e.id, e]));
  for (const e of next.entries) {
    const c = cur.get(e.id);
    if (c) { e.file = c.file; e.renamePending = c.renamePending; if (!e.transcript && c.transcript) e.transcript = c.transcript; }
  }
  const had = new Set(next.entries.map((e) => e.id));
  const added = current.entries.filter((e) => !had.has(e.id));
  for (const e of added) next.entries.push({ ...e, analysis: null, analysisError: null });
  const ids = new Set(added.map((e) => e.id));
  next.precisions.push(...(current.precisions || []).filter((p) => ids.has(p.entry)).map((p) => ({ ...p, appliquee: false })));
  return { data: next, added: added.length };
}

module.exports = { stable, snapshot, diff, undo, count, removals, describe, PARTS, POINTS_DIR, KEEP_POINTS, listPoints, savePoint, dropPoint, readPoint, restoreData };
