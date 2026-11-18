// writeback.js — local -> Overleaf. The content path uses MINIMAL-DIFF OT ops
// (never a whole-document replace), which is what preserves comment anchors for
// edits outside commented spans. computeOps() and detectCommentConflicts() are
// PURE and unit-tested. submitOps() is the Phase-3 live step.

import { opHitsRange } from "./ot.js";
import { extractComments } from "./comments.js";
import { diffHunks } from "./merge.js";

// Above this many LCS cells (n*m) we fall back to a single prefix/suffix span.
const MAX_CELLS = 4_000_000;

/** Split keeping each line's "\n", so joining the pieces gives the text back exactly. */
function splitKeep(s) {
  return s.length ? s.split(/(?<=\n)/) : [];
}

/**
 * Word-level tokens that join back to the exact text: whitespace runs, letter/
 * digit runs (Unicode-aware), and single other characters (\, {, }, punctuation).
 * Diffing whole words — never trimming inside one — is what keeps comment
 * anchors intact: a comment on a word that changes is either fully replaced
 * (and re-anchored) or untouched, never shrunk to a meaningless fragment.
 */
const TOKEN_RE = /\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu;
function tokenize(s) {
  return s.match(TOKEN_RE) || [];
}

/** Old single-span diff: common prefix/suffix trim. Used as a size fallback. */
function spanEdit(a, b, base) {
  let s = 0;
  const min = Math.min(a.length, b.length);
  while (s < min && a[s] === b[s]) s++;
  let ea = a.length, eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  if (s === ea && s === eb) return [];
  return [{ p: base + s, d: a.slice(s, ea), i: b.slice(s, eb) }];
}

/** Token-level edits for one changed segment (a replaced block of lines). */
function segmentEdits(oldSeg, newSeg, base) {
  const ta = tokenize(oldSeg), tb = tokenize(newSeg);
  if (ta.join("") !== oldSeg || tb.join("") !== newSeg || ta.length * tb.length > MAX_CELLS) {
    return spanEdit(oldSeg, newSeg, base); // tokenizer can't round-trip, or too big
  }
  const offs = [0];
  for (const t of ta) offs.push(offs[offs.length - 1] + t.length);
  return diffHunks(ta, tb).map((h) => ({
    p: base + offs[h.baseLo],
    d: ta.slice(h.baseLo, h.baseHi).join(""),
    i: h.repl.join(""),
  }));
}

/**
 * The edits turning `oldText` into `newText`, as SEPARATE minimal regions:
 *   [{ p, d, i, np }] ascending — p = position in oldText, np = position in newText.
 * Lines are diffed first (cheap, LaTeX-shaped), then each changed block is diffed
 * word by word. So a save that touches two distant sentences yields two small
 * edits instead of one delete spanning everything in between — the field bug
 * where an edit wiped the comments sitting between two changes.
 */
export function computeEdits(oldText, newText) {
  if (oldText === newText) return [];
  const la = splitKeep(oldText), lb = splitKeep(newText);
  // Trim common leading/trailing lines first so the LCS only sees the middle.
  let pre = 0;
  while (pre < la.length && pre < lb.length && la[pre] === lb[pre]) pre++;
  let suf = 0;
  while (suf < la.length - pre && suf < lb.length - pre && la[la.length - 1 - suf] === lb[lb.length - 1 - suf]) suf++;
  const ma = la.slice(pre, la.length - suf), mb = lb.slice(pre, lb.length - suf);
  let off = 0;
  for (let k = 0; k < pre; k++) off += la[k].length;

  let edits;
  if (ma.length * mb.length > MAX_CELLS) {
    edits = spanEdit(ma.join(""), mb.join(""), off);
  } else {
    const lineOff = [off];
    for (const l of ma) lineOff.push(lineOff[lineOff.length - 1] + l.length);
    edits = [];
    for (const h of diffHunks(ma, mb)) {
      edits.push(...segmentEdits(ma.slice(h.baseLo, h.baseHi).join(""), h.repl.join(""), lineOff[h.baseLo]));
    }
  }
  edits = edits.filter((e) => e.d || e.i);
  let delta = 0;
  for (const e of edits) { e.np = e.p + delta; delta += e.i.length - e.d.length; }
  return edits;
}

/**
 * OT ops for oldText -> newText. Components are emitted LAST-EDIT-FIRST, each at
 * its position in the ORIGINAL text: applying them in order never shifts an
 * earlier edit, so every position stays an original-text offset (which is also
 * what comment ranges are in). Returns [] when equal.
 */
export function computeOps(oldText, newText) {
  const ops = [];
  const edits = computeEdits(oldText, newText);
  for (let k = edits.length - 1; k >= 0; k--) {
    const e = edits[k];
    if (e.d) ops.push({ d: e.d, p: e.p });
    if (e.i) ops.push({ i: e.i, p: e.p });
  }
  return ops;
}

/**
 * Recover edits ([{p,d,i,np}] ascending) from an op list in computeOps' shape —
 * components grouped by position (a delete and an insert at the same p form one
 * edit). Works for the old single-span ops too.
 */
export function opsToEdits(ops) {
  const byP = new Map();
  for (const o of ops || []) {
    if (!o || (typeof o.i !== "string" && typeof o.d !== "string")) continue;
    const p = o.p | 0;
    const e = byP.get(p) || { p, d: "", i: "" };
    if (typeof o.d === "string") e.d += o.d;
    if (typeof o.i === "string") e.i += o.i;
    byP.set(p, e);
  }
  const edits = [...byP.values()].sort((a, b) => a.p - b.p);
  let delta = 0;
  for (const e of edits) { e.np = e.p + delta; delta += e.i.length - e.d.length; }
  return edits;
}

const overlap = (a0, a1, b0, b1) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));

/**
 * Split the comments an op set touches into
 *   collapsed — every character of the anchor is deleted: Overleaf drops the
 *               range, so it must be RE-ANCHORED or the thread is orphaned;
 *   trimmed   — only part of the anchor is deleted: Overleaf keeps the rest, so
 *               it must NOT be re-anchored (that created duplicate anchors).
 * Returns { collapsed:[{comment, edit}], trimmed:[{comment}] }.
 */
export function classifyCommentHits(ops, ranges) {
  return classifyComments(opsToEdits(ops), extractComments(ranges));
}

function classifyComments(edits, comments) {
  const collapsed = [], trimmed = [];
  for (const c of comments) {
    if (!(c.length > 0)) continue;
    const s = c.offset, e = c.offset + c.length;
    let covered = 0, best = null, bestOv = 0;
    for (const ed of edits) {
      const ov = overlap(ed.p, ed.p + ed.d.length, s, e);
      covered += ov;
      if (ov > bestOv) { bestOv = ov; best = ed; }
    }
    if (covered >= c.length) collapsed.push({ comment: c, edit: best });
    else if (covered > 0) trimmed.push({ comment: c });
  }
  return { collapsed, trimmed };
}

/**
 * Find ops that would collapse a comment anchor (delete chars inside a comment
 * range). Returns [{ op, comment }] for surfacing to the user before applying.
 */
export function detectCommentConflicts(ops, ranges) {
  const comments = extractComments(ranges);
  const hits = [];
  for (const op of ops) {
    for (const c of comments) {
      if (opHitsRange(op, c.offset, c.length)) hits.push({ op, comment: c });
    }
  }
  return hits;
}

/**
 * Plan comment re-anchors for an edit that collapses comment anchors.
 *
 * When the content edit replaces [p, p+deleted) with `inserted`, the overlapping
 * comments detach server-side. We re-attach each affected thread (by reusing its
 * threadId) to the changed region of the NEW text, so the conversation isn't lost
 * — submitting `{c, p, t}` after the content op re-creates the comment range.
 *
 * @param ops        the content ops from computeOps ([{d,p}] and/or [{i,p}])
 * @param conflicts  detectCommentConflicts() output ([{op, comment}])
 * @param newText    the post-edit document text
 * @returns [{ t: threadId, c: anchorText, p: anchorPos }] (deduped by thread)
 */
export function planReanchors(ops, conflicts, newText) {
  if (!conflicts || !conflicts.length) return [];
  // Only re-anchor comments whose anchor is deleted ENTIRELY. A partially-hit
  // comment survives on Overleaf (shrunk); re-anchoring it as well produced the
  // duplicate anchors seen in the field.
  const uniq = new Map();
  for (const { comment: c } of conflicts) if (c && c.threadId && !uniq.has(c.threadId)) uniq.set(c.threadId, c);
  const { collapsed } = classifyComments(opsToEdits(ops), [...uniq.values()]);

  const seen = new Set();
  const out = [];
  for (const { comment, edit } of collapsed) {
    const t = comment.threadId;
    if (!t || seen.has(t)) continue;
    const a = anchorFor(edit, newText);
    if (!a) continue;
    seen.add(t);
    out.push({ t, c: a.c, p: a.p });
  }
  return out;
}

/**
 * Where a collapsed comment should live after `edit`: on the replacement text
 * (whitespace trimmed), or — for a pure deletion — on the nearest whole word at
 * the deletion point (a single character is a useless anchor).
 */
function anchorFor(edit, newText) {
  if (!edit) return null;
  const ins = edit.i || "";
  const lead = ins.length - ins.replace(/^\s+/, "").length;
  const core = ins.trim();
  if (core) return { c: core, p: edit.np + lead };
  return nearestWord(newText, edit.np);
}

const WORD_RE = /[\p{L}\p{N}_]+/gu;
/** The word at/after `pos` on the same line, else the word before it; null if none. */
export function nearestWord(text, pos) {
  if (!text) return null;
  const lineStart = text.lastIndexOf("\n", pos - 1) + 1;
  let lineEnd = text.indexOf("\n", pos);
  if (lineEnd < 0) lineEnd = text.length;
  let before = null, after = null;
  for (const m of text.matchAll(WORD_RE)) {
    const s = m.index, e = s + m[0].length;
    if (e <= pos) before = { c: m[0], p: s, sameLine: s >= lineStart };
    else { after = { c: m[0], p: s, sameLine: s < lineEnd }; break; }
  }
  const pick = (after && after.sameLine) ? after : (before && before.sameLine) ? before : after || before;
  return pick ? { c: pick.c, p: pick.p } : null;
}

/**
 * Carry a doc's comment ranges through an op set we just applied (ops in the
 * order applied, positions as computeOps emits them), so later overlap checks
 * use current offsets instead of the stale startup ones. Collapsed comments are
 * dropped (Overleaf drops them) and replaced by their re-anchors.
 *   insert at q: before/at the start shifts the range; strictly inside grows it.
 *   delete [q,q+L): removes whatever part of the range it covers.
 */
export function transformRanges(ranges, ops, newText, reanchors = []) {
  if (!ranges) return ranges;
  const move = (start, end) => {
    let s = start, e = end;
    for (const o of ops || []) {
      const q = o.p | 0;
      if (typeof o.i === "string") {
        const L = o.i.length;
        if (q <= s) { s += L; e += L; } else if (q < e) { e += L; }
      } else if (typeof o.d === "string") {
        const L = o.d.length;
        const f = (x) => (x <= q ? x : x - Math.min(L, x - q));
        s = f(s); e = f(e);
      }
    }
    return [s, e];
  };
  const moved = new Set(reanchors.map((r) => r.t));
  const comments = [];
  for (const c of ranges.comments || []) {
    const op = c.op || c;
    const t = op.t || c.t || c.thread_id || c.id;
    const len = typeof op.c === "string" ? op.c.length : 0;
    const [s, e] = move(op.p | 0, (op.p | 0) + len);
    if (moved.has(t)) continue;           // replaced by its re-anchor below
    if (len > 0 && e <= s) continue;      // collapsed: Overleaf dropped it
    comments.push({ ...c, op: { ...op, p: s, c: newText.slice(s, e) } });
  }
  for (const r of reanchors) comments.push({ id: r.t, op: { p: r.p, c: r.c, t: r.t } });
  const changes = (ranges.changes || []).map((ch) => {
    const op = ch.op || {};
    const [s] = move(op.p | 0, op.p | 0);
    return { ...ch, op: { ...op, p: s } };
  });
  return { ...ranges, comments, changes };
}

/**
 * PHASE 3 (live): submit OT ops through the page's own authenticated socket via
 * the inject.js hook — `applyOtUpdate [docId, {op, v}]`, the same event Overleaf's
 * editor sends. Reusing the live socket inherits auth and the server-side OT/
 * ranges transform, so comment anchors are maintained server-side.
 *
 * Returns the ack body (or null for an empty op set). A version mismatch /
 * rejection surfaces as a thrown error or an error-shaped ack, so the caller can
 * re-sync rather than drift. `ops` is our [{d,p},{i,p}] shape (== sharejs text-ot).
 */
export async function submitOps(page, docId, ops, version) {
  if (!Array.isArray(ops) || ops.length === 0) return { ack: null, version: null };
  return page.evaluate(
    async ({ docId, payload }) => {
      if (!window.__olsyncRequest) throw new Error("socket hook not active");
      const ack = await window.__olsyncRequest("applyOtUpdate", [docId, payload]);
      // The server confirms OUR op with a sender-form `otUpdateApplied [{v}]` —
      // a single arg object with a numeric v and no op/doc. v is the version the
      // op was applied AT (the server TRANSFORMS a stale op and applies it at the
      // current version), so the next op goes at v+1. We read it back to keep the
      // version exact. Remote edits arrive as [docId,{op,v}] and are ignored here.
      await new Promise((r) => setTimeout(r, 700));
      let confirmed = null;
      for (const args of window.__olsyncDrainEdits ? window.__olsyncDrainEdits() : []) {
        if (
          Array.isArray(args) && args.length === 1 &&
          args[0] && typeof args[0] === "object" &&
          typeof args[0].v === "number" && args[0].op === undefined
        ) {
          confirmed = args[0].v; // most recent sender confirmation
        }
      }
      return { ack, version: confirmed };
    },
    { docId, payload: { op: ops, v: version } }
  );
}
