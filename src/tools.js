'use strict';
// The tools of the chat: everything the AI can do in Carnet. Each tool is described the way MCP (Model Context
// Protocol) describes tools: name, title, description, inputSchema (JSON Schema) and annotations (readOnlyHint,
// destructiveHint, idempotentHint, openWorldHint). For now only the chat inside Carnet uses them (chat.js), through
// Gemini's function calling.
//
// How a tool runs (chat.js):
//   read(x, args)            tools that only read (they may wait: search memory). Nothing changes.
//   prepare(x, args)         what needs Gemini, before any change (a request, the answer kept).
//   apply(x, args, prepared) the change itself, synchronous, so that chat.js can measure what it changed, and put it
//                            back at once when the person's OK is needed (deleting, more than 10 things at once).
//   calls(x, args)           how many Gemini calls of the day it uses; askFirst(x, args): text of the question to ask
//                            before anything (analysing a video again).
// Both return { result: what the AI reads, say: what the person reads under their request }.
//
// What no tool can do, whatever the AI is told: see or change the Gemini key or the settings, the folders or the
// instructions file, remove a video from the journal, delete, move or rename a file, touch the recordings.
const j = require('./journal');
const gemini = require('./gemini');
const { t, tn } = require('./i18n');

class ToolError extends Error {}
const fail = (m) => { throw new ToolError(m); };
const idOf = (x) => String(x == null ? '' : x).trim().replace(/^\[|\]$/g, '').trim();
const short = (x, n) => { const s = String(x || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const q = (x) => short(x, 90);
const day = (ts) => (ts ? j.promptShort(ts) : undefined);
const at = (v) => (Number.isFinite(v) ? j.fmtT(v) : undefined);
const clamp = (v, lo, hi, def) => (Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : def);

// ---------- Input schemas (JSON Schema, as in MCP) ----------
const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const int = (description) => ({ type: 'integer', description });
const bool = (description) => ({ type: 'boolean', description });
const list = (items, description) => ({ type: 'array', items, description });
const oneOf = (values, description) => ({ type: 'string', enum: values, description });
const obj = (properties, required = []) => ({ type: 'object', properties, required });

// Arguments checked and cleaned against the schema; a problem is said to the AI, which can try again.
function checkValue(s, v, name) {
  if (v === undefined || v === null || v === '') return undefined;
  switch (s.type) {
    case 'string': {
      if (typeof v === 'object') fail(`${name} must be text.`);
      const x = String(v).trim();
      if (s.enum && !s.enum.includes(x)) fail(`${name} must be one of: ${s.enum.join(', ')}.`);
      return x;
    }
    case 'integer': case 'number': {
      const x = Number(v);
      if (!Number.isFinite(x)) fail(`${name} must be a number.`);
      return s.type === 'integer' ? Math.round(x) : x;
    }
    case 'boolean': return v === true || v === 'true' || v === 1;
    case 'array': return (Array.isArray(v) ? v : [v]).map((y, i) => checkValue(s.items || {}, y, `${name}[${i}]`)).filter((y) => y !== undefined);
    case 'object': {
      if (typeof v !== 'object' || Array.isArray(v)) fail(`${name} must be an object.`);
      const out = {};
      for (const [k, ps] of Object.entries(s.properties || {})) { const y = checkValue(ps, v[k], k); if (y !== undefined) out[k] = y; }
      for (const r of s.required || []) if (out[r] === undefined || (Array.isArray(out[r]) && !out[r].length)) fail(`${r} is required.`);
      return out;
    }
    default: return v;
  }
}
const checkArgs = (tool, args) => checkValue(tool.inputSchema, args || {}, 'arguments');

// ---------- Finding things ----------
function video(x, ref, needCard = true) {
  const id = idOf(ref);
  const e = x.data().entries.find((y) => y.id === id);
  if (!e) fail(`No video has the id ${id}. Find it with search_journal or list_videos.`);
  if (needCard && !e.analysis) fail(`The video ${id} has no card yet (not analysed).`);
  return e;
}
function subject(x, ref) {
  const s = j.findSubject(x.data(), idOf(ref));
  if (!s) fail(`No subject has the id or title "${ref}". Find it with list_subjects or search_journal.`);
  return s;
}
function step(x, ref) {
  const id = idOf(ref);
  const it = j.progressOf(x.data()).items.find((y) => y.id === id);
  if (!it) fail(`No step forward has the id ${id}. Find it with list_steps or search_journal.`);
  return it;
}
function moment(m) {
  if (m === undefined || m === null || m === '') return null;
  const v = j.parseT(String(m));
  if (v === null) fail(`The moment "${m}" is not in the form m:ss.`);
  return v;
}
const stepOut = (it, full = false) => ({
  id: it.id, kind: j.stepKind(it), text: it.text, situation: it.situation || undefined,
  story: it.story ? (full ? it.story : short(it.story, 200)) : undefined,
  subject: it.subject || undefined, subject_title: it.subjectTitle || undefined, date: day(it.date),
  video: it.now ? it.now.entry : undefined, moment: it.now ? at(it.now.t) : undefined,
  status: it.status === 'active' ? undefined : 'put aside', links: (it.track || []).length || undefined,
  added: it.source === 'manual' ? 'by hand' : it.source === 'subject' ? 'subject concluded' : undefined,
});
const PERIOD = { last_7_days: 'jours7', last_7_videos: 'videos7', this_month: 'mois' };

// ---------- Annotations (MCP) ----------
const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const ADD = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const EDIT = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const DEL = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
const AI = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

const TOOLS = [
  // ---------- Reading ----------
  {
    name: 'search_journal', title: 'Search the journal', annotations: RO,
    description: 'Find videos, subjects, steps forward, permanent facts and facts about the person, by their words (and by meaning when search memory is ready). Videos are searched in their card and in their transcript; a video found gives the passage and its moment.',
    inputSchema: obj({ query: str('What to look for: words the person would have said, a name, a subject.'), kinds: list(oneOf(['video', 'subject', 'step', 'fact', 'about']), 'Only these kinds of items (all of them when empty).'), limit: int('How many results: 10 by default, 25 at most.') }, ['query']),
    async read(x, a) {
      const scores = await x.searchScores(a.query);
      const results = j.searchJournal(x.data(), a.query, { scores, kinds: a.kinds, limit: clamp(a.limit, 1, 25, 10) });
      return { result: { results, by_meaning: !!scores }, say: t('Searched the journal: “{q}” ({n} found)', { q: q(a.query), n: results.length }) };
    },
  },
  {
    name: 'get_video', title: 'Read a video', annotations: RO,
    description: 'The card of a video: date, title, summary, mood, people, to-dos, quote; its ideas (each with a reference like e12ab#3, its moment and its subject); its subjects; the steps forward said in it and the earlier ones it applied or went against; its clarifications. with_transcript adds the transcript with times: long, only when the exact words or the context are needed.',
    inputSchema: obj({ video: str('Id of the video.'), with_transcript: bool('Add the transcript.') }, ['video']),
    read(x, a) {
      const data = x.data();
      const e = video(x, a.video, false);
      const an = e.analysis || {};
      const P = j.progressOf(data);
      const r = {
        id: e.id, date: j.promptDay(e.date), length: j.fmtT(e.duration), title: j.entryTitle(e), analysed: !!e.analysis,
        summary: an.resume || undefined, mood: an.humeur || undefined, people: an.personnes, todo: an.a_faire, quote: an.citation || undefined,
        ideas: (an.idees || []).map((i, k) => ({ ref: `${e.id}#${k}`, moment: at(i.t), subject: i.sujet || undefined, text: i.texte })),
        subjects: e.analysis ? j.videoSubjects(data, e).map((s) => ({ id: s.id, title: s.titre, state: s.etat === 'conclu' ? 'concluded' : 'open' })) : [],
        steps: P.items.filter((s) => s.now && s.now.entry === e.id).map((s) => stepOut(s)),
        met: P.items.filter((s) => (s.track || []).some((k) => k.entry === e.id)).map((s) => { const k = s.track.find((y) => y.entry === e.id); return { step: s.id, text: s.text, effect: k.effect, note: k.note || undefined, moment: at(k.t) }; }),
        clarifications: (data.precisions || []).filter((p) => p.entry === e.id).map((p) => ({ id: p.id, text: p.texte, applied: !!p.appliquee })),
      };
      if (a.with_transcript) { const tr = j.transcriptLines(e); r.transcript = tr.length > 40000 ? tr.slice(0, 40000) + '\n(cut)' : tr || '(no speech)'; }
      return { result: r, say: t('Read the video “{title}”', { title: q(j.entryTitle(e)) }) };
    },
  },
  {
    name: 'get_subject', title: 'Read a subject', annotations: RO,
    description: 'A subject in full: where the person stands, what is still to decide, leads, conclusion, how it changed (history), its ideas video by video (with references and moments, the last 40) and its steps forward.',
    inputSchema: obj({ subject: str('Id (or exact title) of the subject.') }, ['subject']),
    read(x, a) {
      const data = x.data();
      const s = subject(x, a.subject);
      const ideas = [];
      for (const e of [...data.entries].sort((p, n) => p.date - n.date)) ((e.analysis && e.analysis.idees) || []).forEach((i, k) => { if (i.sujet === s.id) ideas.push({ ref: `${e.id}#${k}`, video: e.id, date: day(e.date), moment: at(i.t), text: i.texte }); });
      const r = {
        id: s.id, title: s.titre, category: s.categorie || undefined, state: s.etat === 'conclu' ? 'concluded' : 'open', pinned: !!s.epingle || undefined,
        where: s.ou_j_en_suis || undefined, to_decide: s.a_trancher, leads: s.pistes, conclusion: s.conclusion || undefined, last_change: s.evolution || undefined,
        history: (s.historique || []).slice(-6).map((h) => ({ date: day(h.date), where: h.ou_j_en_suis || undefined, state: h.etat === 'conclu' ? 'concluded' : 'open', conclusion: h.conclusion || undefined })),
        videos: new Set(ideas.map((i) => i.video)).size, ideas_total: ideas.length, ideas: ideas.slice(-40),
        steps: j.progressOf(data).items.filter((y) => y.subject === s.id).map((y) => stepOut(y)),
      };
      return { result: r, say: t('Read the subject “{title}”', { title: q(s.titre) }) };
    },
  },
  {
    name: 'list_subjects', title: 'List the subjects', annotations: RO,
    description: 'The subjects, pinned first then from the most recently discussed: id, title, category, state, number of videos, last time.',
    inputSchema: obj({ state: oneOf(['open', 'concluded', 'all'], 'Open by default.'), limit: int('50 by default, 200 at most.') }),
    read(x, a) {
      const data = x.data();
      const stats = j.subjectStats(data);
      const want = a.state || 'open';
      const all = j.sortedSubjects(data, stats).filter((s) => want === 'all' || (want === 'concluded') === (s.etat === 'conclu'));
      const subjects = all.slice(0, clamp(a.limit, 1, 200, 50)).map((s) => { const st = stats.get(s.id) || { entries: new Set(), last: 0 }; return { id: s.id, title: s.titre, category: s.categorie || undefined, state: s.etat === 'conclu' ? 'concluded' : 'open', pinned: !!s.epingle || undefined, videos: st.entries.size, last: day(st.last) }; });
      return { result: { total: all.length, subjects }, say: t('Listed the subjects ({n})', { n: subjects.length }) };
    },
  },
  {
    name: 'list_videos', title: 'List the videos', annotations: RO,
    description: 'The videos of the journal, the most recent first: id, date, title, start of the summary. from and to (YYYY-MM-DD) limit the dates.',
    inputSchema: obj({ from: str('First day, YYYY-MM-DD.'), to: str('Last day, YYYY-MM-DD.'), limit: int('20 by default, 100 at most.') }),
    read(x, a) {
      const parse = (s, end) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || ''); return m ? new Date(+m[1], +m[2] - 1, +m[3], end ? 23 : 0, end ? 59 : 0).getTime() : null; };
      const from = parse(a.from, false), to = parse(a.to, true);
      const all = [...x.data().entries].filter((e) => (from === null || e.date >= from) && (to === null || e.date <= to)).sort((p, n) => n.date - p.date);
      const videos = all.slice(0, clamp(a.limit, 1, 100, 20)).map((e) => ({ id: e.id, date: j.promptDay(e.date), title: j.entryTitle(e), summary: e.analysis && e.analysis.resume ? short(e.analysis.resume, 200) : undefined, analysed: !!e.analysis }));
      return { result: { total: all.length, videos }, say: t('Listed the videos ({n})', { n: videos.length }) };
    },
  },
  {
    name: 'list_steps', title: 'List the steps forward', annotations: RO,
    description: 'The steps forward (done, understood, moved past), the most recent first, with their id, text, situation, the start of their story, subject, date, the video where they were said and how many times they came up again.',
    inputSchema: obj({
      kind: oneOf(['done', 'understood', 'moved', 'all'], 'All by default.'), status: oneOf(['active', 'aside', 'all'], 'Active by default (not put aside).'),
      subject: str('Only those of this subject (id).'), video: str('Only those said in this video (id).'), without_story: bool('Only those that have no story yet.'), limit: int('30 by default, 100 at most.'),
    }),
    read(x, a) {
      const sid = a.subject ? subject(x, a.subject).id : null;
      const vid = a.video ? video(x, a.video, false).id : null;
      const all = j.progressOf(x.data()).items.filter((it) => (!a.kind || a.kind === 'all' || it.kind === a.kind)
        && ((a.status || 'active') === 'all' || ((a.status || 'active') === 'active') === (it.status === 'active'))
        && (!sid || it.subject === sid) && (!vid || (it.now && it.now.entry === vid)) && (!a.without_story || !it.story)).sort((p, n) => n.date - p.date);
      const steps = all.slice(0, clamp(a.limit, 1, 100, 30)).map((it) => stepOut(it));
      return { result: { total: all.length, steps }, say: t('Listed the steps forward ({n})', { n: steps.length }) };
    },
  },
  {
    name: 'get_step', title: 'Read a step forward', annotations: RO,
    description: 'A step forward in full: its text, situation, story, subject, where it started (then) and where it was said (now), every later video where it came up again (applied, against, similar, with what happened), the person\'s answers when Carnet asked them about it, and its next check.',
    inputSchema: obj({ step: str('Id of the step forward.') }, ['step']),
    read(x, a) {
      const it = step(x, a.step);
      const data = x.data();
      const m = (mo) => { if (!mo) return undefined; const e = data.entries.find((y) => y.id === mo.entry); return e ? { video: e.id, title: j.entryTitle(e), date: day(e.date), moment: at(mo.t) } : undefined; };
      const r = {
        ...stepOut(it, true), started: m(it.then), said: m(it.now),
        links: (it.track || []).map((k) => ({ video: k.entry, date: day(k.date), effect: k.effect, note: k.note || undefined, moment: at(k.t) })),
        answers: ((it.review && it.review.log) || []).map((l) => ({ date: day(l.at), answer: l.answer })),
        next_check: it.status === 'active' && it.kind !== 'done' && it.review ? day(it.review.due) : undefined,
      };
      return { result: r, say: t('Read the step forward “{text}”', { text: q(it.text) }) };
    },
  },
  {
    name: 'get_about', title: 'Read what Carnet knows about you', annotations: RO,
    description: 'What is known about the person (facts, with ids), their own strengths and weaknesses, the permanent facts, the differences to check, and the clarifications of videos that wait to be applied.',
    inputSchema: obj({}),
    read(x) {
      const data = x.data();
      const p = j.profileOf(data);
      const r = {
        about: p.facts.map((f) => ({ id: f.id, text: f.text })),
        strengths: p.strengths.map((f) => ({ id: f.id, text: f.text })), weaknesses: p.weaknesses.map((f) => ({ id: f.id, text: f.text })),
        permanent_facts: j.factsOf(data).map((f) => ({ id: f.id, text: f.text })),
        to_check: j.checksOf(data).map((c) => ({ id: c.id, about: c.about, journal_says: c.before, video_says: c.now, video: c.entry })),
        clarifications_waiting: (data.precisions || []).filter((c) => !c.appliquee).map((c) => ({ id: c.id, video: c.entry, text: c.texte })),
      };
      return { result: r, say: t('Looked at what Carnet knows about you') };
    },
  },
  {
    name: 'open_page', title: 'Open a page', annotations: RO,
    description: 'Opens a page of Carnet for the person, next to the chat: to show them what you did or found. For a video, a moment (m:ss) starts it there.',
    inputSchema: obj({ page: oneOf(['before_you_talk', 'you', 'progress', 'weeks', 'permanent_facts', 'subjects', 'subject', 'video', 'step'], 'The page.'), id: str('Id of the subject, video or step forward.'), moment: str('For a video: m:ss.') }, ['page']),
    read(x, a) {
      const type = { before_you_talk: 'prep', you: 'you', progress: 'progress', weeks: 'semaines', permanent_facts: 'precisions', subjects: 'sujets', subject: 'sujet', video: 'entry', step: 'step' }[a.page];
      const v = { type };
      if (type === 'sujet') v.id = subject(x, a.id).id;
      if (type === 'entry') { v.id = video(x, a.id, false).id; v.t = moment(a.moment); }
      if (type === 'step') v.id = step(x, a.id).id;
      x.nav(v);
      return { result: { opened: a.page }, say: t('Opened a page') };
    },
  },

  // ---------- Steps forward ----------
  {
    name: 'add_step', title: 'Add a step forward', annotations: ADD,
    description: 'Adds a step forward: done (something planned, put off or to decide, now done), understood (a realization: how to act, or how to see a kind of situation) or moved (something that no longer weighs on the person). Give its story when the person tells it or when the video gives it, and the video and moment where it was said when there is one. Returns its id.',
    inputSchema: obj({
      kind: oneOf(['done', 'understood', 'moved'], 'Kind of step forward.'), text: str('The step, in the person\'s terms, short enough to remember.'),
      how: oneOf(['act', 'see'], 'For understood: how to act, or how to see it.'), situation: str('For understood: the kind of situation it applies to, in a few words.'),
      story: str('The story it comes from: who, what happened, why, in 2 to 4 sentences.'), subject: str('Id of its subject.'),
      video: str('Id of the video where the person says it.'), moment: str('When in that video, m:ss.'),
      started_video: str('Id of the video where the situation started.'), started_moment: str('When in that video, m:ss.'),
    }, ['kind', 'text']),
    apply(x, a) {
      const data = x.data();
      const P = j.progressOf(data);
      const text = j.clean(a.text, 300);
      const dup = P.items.find((it) => j.norm(it.text) === j.norm(text));
      if (dup) fail(`There is already a step forward with this text: [${dup.id}].`);
      const e = a.video ? video(x, a.video, false) : null;
      const e0 = a.started_video ? video(x, a.started_video, false) : null;
      const s = a.subject ? subject(x, a.subject) : null;
      const now = Date.now();
      const it = {
        id: j.newItemId('x'), kind: a.kind, text, how: a.kind === 'understood' ? (a.how === 'see' ? 'see' : 'act') : '', situation: a.kind === 'understood' ? j.clean(a.situation, 200) : '',
        story: j.clean(a.story, j.STORY_MAX), subject: s ? s.id : null, subjectTitle: s ? s.titre : '',
        then: e0 ? j.momentOf(e0, moment(a.started_moment)) : null, now: e ? j.momentOf(e, moment(a.moment)) : null,
        date: e ? e.date : now, at: now, source: 'manual', via: 'chat', status: 'active', track: [], review: j.newReview(a.kind, now),
      };
      if (it.story) it.storyAt = now;
      P.items.push(it);
      return { result: { added: it.id }, say: t('Added a step forward: {text}', { text: q(text) }) };
    },
  },
  {
    name: 'update_step', title: 'Change a step forward', annotations: EDIT,
    description: 'Changes a step forward: its text, situation, how (act or see), story, subject ("none" to take it off its subject), or the video and moment where it was said.',
    inputSchema: obj({
      step: str('Id of the step forward.'), text: str('New text.'), situation: str('New situation (understood only).'), how: oneOf(['act', 'see'], 'Understood only.'),
      story: str('New story.'), subject: str('Id of its subject, or "none".'), video: str('Id of the video where it was said.'), moment: str('m:ss in that video.'),
    }, ['step']),
    apply(x, a) {
      const it = step(x, a.step);
      const before = JSON.stringify(it);
      if (a.text !== undefined && j.clean(a.text, 300)) it.text = j.clean(a.text, 300);
      if (a.situation !== undefined && it.kind === 'understood') it.situation = j.clean(a.situation, 200);
      if (a.how && it.kind === 'understood') it.how = a.how;
      if (a.story !== undefined) { it.story = j.clean(a.story, j.STORY_MAX); it.storyAt = Date.now(); }
      if (a.subject !== undefined) {
        if (/^(none|null|no subject)$/i.test(a.subject)) Object.assign(it, { subject: null, subjectTitle: '' });
        else { const s = subject(x, a.subject); Object.assign(it, { subject: s.id, subjectTitle: s.titre }); }
      }
      if (a.video !== undefined) { const e = video(x, a.video, false); it.now = j.momentOf(e, moment(a.moment)); it.date = e.date; }
      if (JSON.stringify(it) !== before) it.edited = Date.now();
      return { result: { changed: JSON.stringify(it) !== before }, say: t('Changed the step forward: {text}', { text: q(it.text) }) };
    },
  },
  {
    name: 'link_step', title: 'Link a step forward to videos', annotations: EDIT,
    description: 'Links a step forward to videos where its situation comes up again: applied (the person acted or saw it that way), against (they did the opposite, or it came back), similar (same kind of situation, without saying how it went). One link per video: a video already linked gets the new one.',
    inputSchema: obj({
      step: str('Id of the step forward.'),
      links: list(obj({ video: str('Id of the video.'), effect: oneOf(['applied', 'against', 'similar'], 'How it went.'), note: str('What happened in that video, with who and why, in one or two sentences.'), moment: str('When in the video, m:ss.') }, ['video', 'effect']), 'The videos.'),
    }, ['step', 'links']),
    apply(x, a) {
      const it = step(x, a.step);
      const links = a.links.map((l) => ({ entry: video(x, l.video, false), effect: l.effect, note: l.note, t: moment(l.moment) }));
      const n = j.stepLink(x.data(), it, links);
      return { result: { linked: n, links_now: (it.track || []).length }, say: tn(n, 'Linked “{text}” to {n} video', 'Linked “{text}” to {n} videos', { text: q(it.text) }) };
    },
  },
  {
    name: 'unlink_step', title: 'Unlink a step forward from videos', annotations: EDIT,
    description: 'Takes links of a step forward off some videos (links that were wrong).',
    inputSchema: obj({ step: str('Id of the step forward.'), videos: list(str(), 'Ids of the videos.') }, ['step', 'videos']),
    apply(x, a) {
      const it = step(x, a.step);
      const n = j.stepUnlink(x.data(), it, a.videos.map(idOf));
      return { result: { unlinked: n }, say: tn(n, 'Took {n} link off “{text}”', 'Took {n} links off “{text}”', { text: q(it.text) }) };
    },
  },
  {
    name: 'find_step_in_videos', title: 'Find where a step forward applies', annotations: AI,
    description: 'Reads the cards of the videos (all of them, or the closest ones when the journal is big) and links the step forward to every video where its situation comes up again, with what happened. For a step added by hand, also finds the video where it was said and where it started. Uses 1 Gemini call.',
    inputSchema: obj({ step: str('Id of the step forward.') }, ['step']),
    calls: () => 1,
    doing: () => t('Reading your videos…'),
    async prepare(x, a) {
      const it = step(x, a.step);
      const data = x.data();
      if (!data.entries.some(j.hasIdeas)) fail('No video has been analysed yet.');
      const scores = await x.searchScores([it.situation, it.text, it.story].filter(Boolean).join('\n'));
      const videos = j.stepLinkVideos(data, scores);
      const raw = await x.callGemini(j.stepLinksPrompt(data, it, videos), gemini.STEP_LINKS_SCHEMA);
      return { raw, sent: videos.length, total: data.entries.filter(j.hasIdeas).length };
    },
    apply(x, a, p) {
      const it = step(x, a.step);
      const before = new Set((it.track || []).map((k) => k.entry));
      const r = j.applyStepLinks(x.data(), it, p.raw);
      const found = (it.track || []).filter((k) => !before.has(k.entry)).map((k) => ({ video: k.entry, date: day(k.date), effect: k.effect, note: k.note || undefined }));
      return {
        result: { links_added: r.added, found, said_in_found: r.said || undefined, started_in_found: r.started || undefined, videos_read: p.sent, videos_in_journal: p.total },
        say: tn(r.added, 'Found “{text}” in {n} video', 'Found “{text}” in {n} videos', { text: q(it.text) }),
      };
    },
  },
  {
    name: 'write_stories', title: 'Write the stories of steps forward', annotations: AI,
    description: 'Writes the story behind steps forward (who, what happened, why) from the transcripts of the videos where they were said. Give steps (their story is written again if they have one) or a video (all the steps forward said in it); with neither, every active step forward that has no story yet. Several videos go in one Gemini call; the tool says how many calls it needs, and asks the person first above 3.',
    inputSchema: obj({ steps: list(str(), 'Ids of steps forward.'), video: str('Id of a video.') }),
    pick(x, a) {
      const data = x.data();
      let ids = null;
      if (a.steps && a.steps.length) ids = a.steps.map((r) => step(x, r).id);
      else if (a.video) { const e = video(x, a.video, false); ids = j.progressOf(data).items.filter((it) => it.now && it.now.entry === e.id).map((it) => it.id); }
      const items = j.storyCandidates(data, ids);
      if (!items.length) fail(ids ? 'None of these steps forward was said in a video that has a transcript: their story can only be written by hand (update_step with story).' : 'Every step forward said in a video already has its story.');
      return items;
    },
    calls(x, a) { return j.storyBatches(x.data(), this.pick(x, a)).length; },
    doing: () => t('Reading the transcripts…'),
    async prepare(x, a) {
      const data = x.data();
      const out = [];
      for (const batch of j.storyBatches(data, this.pick(x, a))) {
        const ids = batch.flatMap((g) => g.items.map((it) => it.id));
        out.push({ ids, raw: await x.callGemini(j.storiesPrompt(data, batch), gemini.STORIES_SCHEMA) });
      }
      return out;
    },
    apply(x, a, p) {
      const n = p.reduce((s, b) => s + j.applyStories(x.data(), b.raw, b.ids), 0);
      return { result: { stories_written: n, steps: p.reduce((s, b) => s + b.ids.length, 0) }, say: tn(n, 'Wrote {n} story', 'Wrote {n} stories') };
    },
  },
  {
    name: 'set_steps', title: 'Put aside or bring back steps forward', annotations: EDIT,
    description: 'Puts steps forward aside (hidden from the lists and from Remember, kept) or brings them back.',
    inputSchema: obj({ steps: list(str(), 'Ids of the steps forward.'), action: oneOf(['put_aside', 'bring_back'], 'What to do.') }, ['steps', 'action']),
    apply(x, a) {
      const items = a.steps.map((r) => step(x, r));
      for (const it of items) j.progressEdit(x.data(), { action: a.action === 'put_aside' ? 'archive' : 'restore', id: it.id });
      return { result: { done: items.length }, say: a.action === 'put_aside' ? tn(items.length, 'Put {n} step forward aside', 'Put {n} steps forward aside') : tn(items.length, 'Brought back {n} step forward', 'Brought back {n} steps forward') };
    },
  },
  {
    name: 'answer_reminder', title: 'Answer about a step forward', annotations: EDIT,
    description: 'The person\'s answer when Carnet asks about a step forward (Remember): for understood, applied (they applied it or saw it that way), forgot, or stale (no longer true: put aside); for moved, still (still behind them) or back (it came back: put aside, and its subject reopened when it was concluded for that).',
    inputSchema: obj({ step: str('Id of the step forward.'), answer: oneOf(['applied', 'forgot', 'stale', 'still', 'back'], 'The answer.') }, ['step', 'answer']),
    apply(x, a) {
      const it = step(x, a.step);
      if (it.kind === 'moved' ? !['still', 'back'].includes(a.answer) : !['applied', 'forgot', 'stale'].includes(a.answer)) fail(it.kind === 'moved' ? 'For a moved step, answer still or back.' : 'Answer applied, forgot or stale.');
      j.progressEdit(x.data(), { action: 'answer', id: it.id, answer: a.answer });
      return { result: { answered: a.answer, next_check: it.review && it.status === 'active' ? day(it.review.due) : undefined }, say: t('Answered about “{text}”', { text: q(it.text) }) };
    },
  },

  // ---------- Permanent facts, you ----------
  {
    name: 'add_facts', title: 'Add permanent facts', annotations: ADD,
    description: 'Adds permanent facts: what Carnet must always know, sent with every new analysis and summary (who is who, a name the transcript gets wrong, what a word means for the person). They never rewrite what is already written: to fix a video, use correct_video.',
    inputSchema: obj({ facts: list(str(), 'One short sentence each.') }, ['facts']),
    apply(x, a) {
      const added = [];
      for (const text of a.facts) { const f = j.factEdit(x.data(), { action: 'add', text, source: 'chat' }); if (f) added.push(f); }
      return { result: { added: added.map((f) => f.id), already_there: a.facts.length - added.length }, say: added.length ? tn(added.length, 'Added {n} permanent fact', 'Added {n} permanent facts') : t('These permanent facts were already there') };
    },
  },
  {
    name: 'update_fact', title: 'Change a permanent fact', annotations: EDIT,
    description: 'Rewrites a permanent fact.',
    inputSchema: obj({ fact: str('Id of the permanent fact.'), text: str('New text.') }, ['fact', 'text']),
    apply(x, a) {
      const f = j.factEdit(x.data(), { action: 'edit', id: idOf(a.fact), text: a.text });
      if (!f) fail(`No permanent fact has the id ${idOf(a.fact)}. See get_about.`);
      return { result: { changed: f.id }, say: t('Changed a permanent fact: {text}', { text: q(f.text) }) };
    },
  },
  {
    name: 'edit_about', title: 'Change what Carnet knows about you', annotations: EDIT,
    description: 'Adds, rewrites or removes a fact of "About you" (list about), or an item of the person\'s own strengths or weaknesses (list strength or weakness). A removed fact is not added back by the analysis of older videos.',
    inputSchema: obj({ action: oneOf(['add', 'update', 'remove'], 'What to do.'), list: oneOf(['about', 'strength', 'weakness'], 'About by default.'), id: str('Id of the item (update, remove).'), text: str('Text (add, update).') }, ['action']),
    apply(x, a) {
      const data = x.data();
      const p = j.profileOf(data);
      const which = a.list || 'about';
      const items = which === 'about' ? p.facts : which === 'strength' ? p.strengths : p.weaknesses;
      const item = a.id ? items.find((y) => y.id === idOf(a.id)) : null;
      if (a.action !== 'add' && !item) fail(`No item of ${which} has the id ${idOf(a.id)}. See get_about.`);
      if (a.action !== 'remove' && !j.clean(a.text)) fail('text is required.');
      const kind = which === 'weakness' ? 'weaknesses' : 'strengths';
      const action = which === 'about' ? { add: 'addFact', update: 'editFact', remove: 'removeFact' }[a.action] : { add: 'addItem', update: 'editItem', remove: 'removeItem' }[a.action];
      j.profileEdit(data, { action, kind, id: item && item.id, text: a.text });
      return { result: { done: a.action }, say: t('Changed what Carnet knows about you') };
    },
  },

  // ---------- Subjects ----------
  {
    name: 'edit_subject', title: 'Change a subject', annotations: EDIT,
    description: 'Changes a subject by hand: title, category, where the person stands, what is still to decide, leads, conclude it (state concluded, with its conclusion) or open it again, pin it. What it was before stays in its history.',
    inputSchema: obj({
      subject: str('Id of the subject.'), title: str('New title.'), category: str('Broad category.'), where: str('Where the person stands, 2 to 4 sentences.'),
      to_decide: list(str(), 'What is still to decide (the whole list).'), leads: list(str(), 'Leads for next time (the whole list).'),
      state: oneOf(['open', 'concluded'], 'Open or concluded.'), conclusion: str('When concluded: the conclusion, in their words.'), pinned: bool('Pinned at the top.'),
    }, ['subject']),
    apply(x, a) {
      const s = subject(x, a.subject);
      const changed = j.subjectEdit(x.data(), s, a);
      return { result: { changed }, say: t('Changed the subject “{title}”', { title: q(s.titre) }) };
    },
  },
  {
    name: 'merge_subjects', title: 'Merge two subjects', annotations: DEL,
    description: 'Merges a subject into another one when they are about the same thing: its ideas, what is still to decide, its leads, its history and its steps forward go into the other one, and it disappears. Asks the person first.',
    inputSchema: obj({ from: str('Id of the subject that disappears.'), into: str('Id of the subject that stays.') }, ['from', 'into']),
    apply(x, a) {
      const data = x.data();
      const from = subject(x, a.from), into = subject(x, a.into);
      if (from === into) fail('These are the same subject.');
      j.mergeSubjects(data, from.id, into.id);
      for (const bl of [...data.bilans, ...Object.values(data.semaines || {})]) for (const it of [...(bl.avance || []), ...(bl.en_suspens || [])]) if (it.sujet === from.id) it.sujet = into.id;
      return { result: { merged: from.id, into: into.id }, say: t('Merged “{a}” into “{b}”', { a: q(from.titre), b: q(into.titre) }) };
    },
  },
  {
    name: 'move_ideas', title: 'Move ideas to another subject', annotations: EDIT,
    description: 'Moves ideas of video cards (references like e12ab#3) to another subject: an existing one, or a new one created with new_subject_title. A subject left without ideas disappears (then the person is asked first).',
    inputSchema: obj({ ideas: list(str(), 'References of the ideas.'), subject: str('Id of the subject they go to.'), new_subject_title: str('Or: title of a new subject.'), category: str('Category of the new subject.') }, ['ideas']),
    apply(x, a) {
      const data = x.data();
      const refs = j.ideaRefs(data);
      for (const r of a.ideas) if (!j.refOf(refs, r)) fail(`No idea has the reference ${idOf(r)}. See get_video or get_subject.`);
      const target = a.subject ? { subject: subject(x, a.subject) } : a.new_subject_title ? { title: a.new_subject_title, category: a.category } : fail('Give subject or new_subject_title.');
      const r = j.moveIdeas(data, a.ideas.map(idOf), target);
      return { result: { moved: r.moved, subject: r.subject.id }, say: tn(r.moved, 'Moved {n} idea to “{title}”', 'Moved {n} ideas to “{title}”', { title: q(r.subject.titre) }) };
    },
  },

  // ---------- Videos ----------
  {
    name: 'edit_video', title: 'Change the card of a video', annotations: EDIT,
    description: 'Rewrites parts of the card of a video by hand: title, summary, mood, quote, people, to-dos, or the text of some ideas (references of this video). No Gemini call. To fix a misunderstanding everywhere it spread (subjects, steps forward), use correct_video.',
    inputSchema: obj({
      video: str('Id of the video.'), title: str('New title.'), summary: str('New summary.'), mood: str('Mood.'), quote: str('Quote, their exact words.'),
      people: list(str(), 'People (the whole list).'), todo: list(str(), 'To-dos (the whole list).'),
      ideas: list(obj({ ref: str('Reference of the idea, like e12ab#3.'), text: str('New text.') }, ['ref', 'text']), 'Ideas to rewrite.'),
    }, ['video']),
    apply(x, a) {
      const e = video(x, a.video);
      const n = j.cardEdit(x.data(), e, a);
      return { result: { changed: n }, say: t('Changed the card of “{title}”', { title: q(j.entryTitle(e)) }) };
    },
  },
  {
    name: 'correct_video', title: 'Correct a video', annotations: AI,
    description: 'Corrects one video with a clarification from the person (who someone really is, a misheard name, a misread situation): Gemini rewrites its card, the subjects it fed, the facts about the person and its steps forward where the clarification makes them wrong. The clarification stays with the video. Without clarification, applies the ones waiting on it. Uses 1 Gemini call. It may suggest a permanent fact: ask the person before adding it.',
    inputSchema: obj({ video: str('Id of the video.'), clarification: str('What is wrong and what is right, in the person\'s terms.') }, ['video']),
    calls: () => 1,
    doing: () => t('Correcting the video…'),
    async prepare(x, a) {
      const data = x.data();
      const e = video(x, a.video);
      if (x.busy(e.id)) fail('This video is being analysed right now: try again in a moment.');
      const text = String(a.clarification || '').trim().slice(0, 2000);
      const texts = [...(data.precisions || []).filter((p) => p.entry === e.id && !p.appliquee).map((p) => p.texte), ...(text ? [text] : [])];
      if (!texts.length) fail('Give the clarification: what is wrong in this video and what is right.');
      return { text, raw: await x.callGemini(j.videoFixPrompt(data, e, texts), gemini.VIDEO_FIX_SCHEMA) };
    },
    apply(x, a, p) {
      const data = x.data();
      const e = video(x, a.video);
      if (p.text) j.addClarification(data, e, p.text);
      const r = j.applyVideoFix(data, e, p.raw);
      const n = r.fiche + r.idees + r.sujets + r.profile + r.progress + r.fusions;
      return { result: { card: r.fiche + r.idees, subjects: r.sujets, about: r.profile, steps: r.progress, merged: r.fusions, suggested_permanent_fact: r.fait || undefined }, say: n ? tn(n, 'Corrected “{title}”: {n} change', 'Corrected “{title}”: {n} changes', { title: q(j.entryTitle(e)) }) : t('Nothing to correct in “{title}”', { title: q(j.entryTitle(e)) }) };
    },
  },
  {
    name: 'reanalyse_video', title: 'Analyse a video again', annotations: { ...AI, destructiveHint: true },
    description: 'Analyses a video again from its transcript: its card, its subjects, what it says about the person and its steps forward are written again (its clarifications are taken into account). Asks the person first. Uses 1 Gemini call.',
    inputSchema: obj({ video: str('Id of the video.') }, ['video']),
    calls: () => 1,
    askFirst(x, a) {
      const e = video(x, a.video, false);
      return [t('Analyse “{title}” again: its card, its subjects, what it says about you and its steps forward are written again (1 Gemini call).', { title: j.entryTitle(e) })];
    },
    doing: () => t('Analysing the video…'),
    async prepare(x, a) {
      const e = video(x, a.video, false);
      if (!j.hasTranscript(e)) fail('This video has no transcript: it cannot be analysed again from the chat. The person can use "Transcribe again" on its page.');
      if (x.busy(e.id)) fail('This video is being analysed right now: try again in a moment.');
      const { plan, context } = await x.planFor(e);
      return { raw: await x.callGemini(j.entryPrompt(x.data(), e, plan), gemini.ENTRY_SCHEMA), context, model: x.model() };
    },
    apply(x, a, p) {
      const data = x.data();
      const e = video(x, a.video, false);
      j.applyEntryAnalysis(data, e, p.raw, { model: p.model, at: Date.now(), context: p.context });
      e.analysisError = null;
      if (j.hasIdeas(e)) data.bilanDue = true;
      return { result: { analysed: e.id, title: j.entryTitle(e), steps_added: e.analysis.progressAdded || 0 }, say: t('Analysed “{title}” again', { title: q(j.entryTitle(e)) }) };
    },
  },
  {
    name: 'answer_check', title: 'Answer a difference to check', annotations: EDIT,
    description: 'Answers a difference to check (a video says something else than the journal): before (the journal was right), now (the video is right) or both (both are true). keep_as_fact (true by default) keeps the answer as a permanent fact. When a video must be corrected, a clarification is left on it: then call correct_video for that video (without clarification) unless the person does not want it.',
    inputSchema: obj({ check: str('Id of the check.'), answer: oneOf(['before', 'now', 'both'], 'The answer.'), keep_as_fact: bool('Keep the answer as a permanent fact.') }, ['check', 'answer']),
    apply(x, a) {
      const data = x.data();
      const c = j.checksOf(data).find((y) => y.id === idOf(a.check));
      if (!c) fail(`No difference to check has the id ${idOf(a.check)}. See get_about.`);
      const r = j.checkAnswer(data, c.id, a.answer);
      const keep = a.keep_as_fact !== false;
      if (keep && r.fact) j.factEdit(data, { action: 'add', text: r.fact, entry: r.check.entry, source: 'check' });
      const e = r.fix && data.entries.find((y) => y.id === r.fix.entry);
      if (e) j.addClarification(data, e, r.fix.text);
      return { result: { answered: a.answer, permanent_fact: keep ? r.fact : undefined, correction_waiting_on_video: e ? e.id : undefined }, say: t('Answered: {about}', { about: q(c.about) }) };
    },
  },

  // ---------- Deleting ----------
  {
    name: 'delete_items', title: 'Delete', annotations: DEL,
    description: 'Deletes items for good: steps forward, permanent facts, facts of About you, strengths, weaknesses, clarifications of videos, or subjects (their ideas stay in the videos, without subject). Always asks the person first. To hide a step forward without deleting it, use set_steps (put_aside).',
    inputSchema: obj({ kind: oneOf(['steps', 'permanent_facts', 'about', 'strengths', 'weaknesses', 'clarifications', 'subjects'], 'What to delete.'), ids: list(str(), 'Ids.') }, ['kind', 'ids']),
    apply(x, a) {
      const data = x.data();
      const ids = a.ids.map(idOf);
      const p = j.profileOf(data);
      const find = {
        steps: (id) => { const it = step(x, id); if (it.source === 'subject') fail(`[${it.id}] comes from a concluded subject: put it aside (set_steps), or open the subject again.`); return it; },
        permanent_facts: (id) => j.factsOf(data).find((f) => f.id === id),
        about: (id) => p.facts.find((f) => f.id === id), strengths: (id) => p.strengths.find((f) => f.id === id), weaknesses: (id) => p.weaknesses.find((f) => f.id === id),
        clarifications: (id) => (data.precisions || []).find((c) => c.id === id), subjects: (id) => subject(x, id),
      }[a.kind];
      const items = ids.map((id) => find(id) || fail(`No item of ${a.kind} has the id ${id}.`));
      for (const it of items) {
        if (a.kind === 'steps') j.progressEdit(data, { action: 'delete', id: it.id });
        else if (a.kind === 'permanent_facts') j.factEdit(data, { action: 'delete', id: it.id });
        else if (a.kind === 'about') j.profileEdit(data, { action: 'removeFact', id: it.id });
        else if (a.kind === 'strengths' || a.kind === 'weaknesses') j.profileEdit(data, { action: 'removeItem', kind: a.kind, id: it.id });
        else if (a.kind === 'clarifications') data.precisions = data.precisions.filter((c) => c !== it);
        else j.deleteSubject(data, it.id);
      }
      return { result: { deleted: items.length }, say: tn(items.length, 'Deleted {n} item', 'Deleted {n} items') };
    },
  },

  // ---------- Summaries and the rest of what Gemini writes ----------
  {
    name: 'make', title: 'Make a summary', annotations: AI,
    description: 'Asks Gemini for what Carnet otherwise makes with a button (1 Gemini call each): period_summary (period: last_7_days, last_7_videos or this_month), week_summary (week: its Monday, YYYY-MM-DD; by default the last week with videos), strengths_review (where the person is on their strengths and weaknesses, and suggestions), lookback_questions (the questions of the look-back), how_far (How far you\'ve come, over months: 3, 6 or 12), earlier_steps (looks for steps forward in the earlier videos).',
    inputSchema: obj({ what: oneOf(['period_summary', 'week_summary', 'strengths_review', 'lookback_questions', 'how_far', 'earlier_steps'], 'What to make.'), period: oneOf(['last_7_days', 'last_7_videos', 'this_month'], 'For period_summary.'), week: str('For week_summary: the Monday, YYYY-MM-DD.'), months: int('For how_far: 3, 6 or 12.') }, ['what']),
    calls: () => 1,
    doing: () => t('Asking Gemini…'),
    async prepare(x, a) {
      const data = x.data();
      if (!data.entries.some(j.hasIdeas)) fail('No video has been analysed yet.');
      switch (a.what) {
        case 'period_summary': {
          const period = PERIOD[a.period || 'last_7_days'];
          if (!j.periodEntries(data, period).some(j.hasIdeas)) fail('No analysed video in this period.');
          return { period, raw: await x.callGemini(j.bilanPrompt(data, period), gemini.BILAN_SCHEMA) };
        }
        case 'week_summary': {
          // Without a week: the last week that has analysed videos.
          const key = a.week ? j.weekKey(new Date(a.week + 'T12:00:00').getTime()) : j.weeksWithVideos(data).pop() || j.weekKey(Date.now());
          if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || !j.weekEntries(data, key).some(j.hasIdeas)) fail('No analysed video in that week.');
          return { key, raw: await x.callGemini(j.weeklyPrompt(data, key), gemini.WEEK_SCHEMA) };
        }
        case 'strengths_review': { const r = j.reviewPrompt(data); return { angle: r.angle, raw: await x.callGemini(r.prompt, gemini.REVIEW_SCHEMA, { temperature: 0.9 }) }; }
        case 'lookback_questions': {
          const open = j.progressOf(data).lookbacks.find((l) => !l.done);
          return { raw: await x.callGemini(j.lookbackPrompt(data, open || { from: j.lookbackFrom(data) }), gemini.LOOKBACK_SCHEMA, { temperature: 0.8 }) };
        }
        case 'how_far': { const months = [3, 6, 12].includes(a.months) ? a.months : 3; const r = j.reportPrompt(data, months); return { months, from: r.from, raw: await x.callGemini(r.prompt, gemini.REPORT_SCHEMA) }; }
        default: return { raw: await x.callGemini(j.backfillPrompt(data), gemini.BACKFILL_SCHEMA) };
      }
    },
    apply(x, a, p) {
      const data = x.data();
      switch (a.what) {
        case 'period_summary': {
          const b = { ...j.normalizeBilan(p.raw, data, p.period), day: gemini.quotaDay() };
          data.bilans = [...data.bilans, b].slice(-20);
          data.bilanDue = false;
          data.bilanError = null;
          return { result: { summary: b.en_bref, moved_forward: (b.avance || []).length, left_hanging: (b.en_suspens || []).length }, say: t('Made the summary: {period}', { period: j.periodLabel(p.period) }) };
        }
        case 'week_summary': {
          data.semaines = data.semaines || {};
          data.semaines[p.key] = { ...j.normalizeWeekly(p.raw, data, p.key), day: gemini.quotaDay() };
          data.weekError = null;
          return { result: { week: p.key, summary: data.semaines[p.key].en_bref }, say: t('Made the summary of the week: {week}', { week: j.weekLabel(p.key) }) };
        }
        case 'strengths_review': j.applyReview(data, p.raw, { angle: p.angle }); data.profileError = null; return { result: { done: true }, say: t('Updated your strengths and weaknesses') };
        case 'lookback_questions': { const l = j.applyLookbackQuestions(data, j.lookbackOpen(data), p.raw); return { result: { questions: l.questions.map((y) => y.text) }, say: t('Prepared the look-back') }; }
        case 'how_far': { const r = j.applyReport(data, p.raw, p.months, p.from); data.progressError = null; return { result: { then_now: r.then_now }, say: t('Made “How far you’ve come”') }; }
        default: { const n = j.applyBackfill(data, p.raw); return { result: { steps_found: n }, say: tn(n, 'Found {n} step forward in your earlier videos', 'Found {n} steps forward in your earlier videos') }; }
      }
    },
  },
];
const byName = new Map(TOOLS.map((x) => [x.name, x]));
// The list of the tools, as MCP's tools/list gives it.
const listTools = () => TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations }));

module.exports = { TOOLS, byName, listTools, checkArgs, ToolError };
