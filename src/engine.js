// engine.js — the live two-way sync engine behind `watch`.
//
// Separated from the browser/socket plumbing (run-watch.js) so that every race
// seen in the field can be reproduced in unit tests with fake I/O. The engine
// owns the doc/binary/folder maps and all decisions; `io` does the talking:
//
//   io.joinDoc(docId, {attempts})          -> { lines, version, ranges } | null
//   io.submitOps(docId, ops, version)      -> { version: confirmed | null }
//   io.createDoc(relPath)                  -> docId          (creates parent folders)
//   io.deleteEntity(type, id)              -> void           (type: doc|file|folder)
//   io.uploadBinary(relPath, buf)          -> { id }         (replaces same name)
//   io.downloadBinary(fileId)              -> Buffer | null
//   io.fetchThreads()                      -> threads | null
//
// Inputs: onRemoteEdit / onTree* (from CDP), onLocal (from the file watcher).
//
// Field bugs fixed here (2026-11-16/17):
//   #1a a new doc's own reciveNewDoc echo blanked the local file, and the blank
//       then got pushed           -> TreeEchoGuard + never let a remote create
//                                    overwrite an existing local file
//   #1b re-uploading a figure deleted it locally (Overleaf replace = delete +
//       create)                   -> the delete echo of our own replace is ours
//   #1c one cp -> two uploads     -> per-path serialisation + content-hash dedupe
//   #7  stale comment offsets after our own pushes -> transformRanges
//   plus: a remote edit landing mid-push (or before the watcher saw your save)
//   overwrote the local edit; pushes after a server-side transform left our
//   in-memory text != Overleaf's; docs whose startup join timed out were tracked
//   as "" and a save would have pushed the whole file as an insert.

import path from "node:path";
import { readFile, writeFile, mkdir, rename, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { applyOps, opApplies, docText } from "./ot.js";
import { computeOps, detectCommentConflicts, planReanchors, classifyCommentHits, transformRanges } from "./writeback.js";
import { EditEchoGuard, FsSyncGuard, TreeEchoGuard } from "./loopguard.js";
import { merge3 } from "./merge.js";
import {
  reconcile, sha256, writeBaseContent, writeManifest, baseDir, summarize,
  writeConflictFiles, writeConflictReport, readConflictRecords,
} from "./reconcile.js";
import { writeReportSafe } from "./comments.js";

const DEFAULTS = {
  unlinkDelayMs: 1500, // an unlink followed by a re-create is an atomic save, not a delete
  syncDelayMs: 1500, // debounce for advancing a doc's base/manifest
  manifestDelayMs: 2000,
  ownTtlMs: 20_000, // how long our own tree ops' echoes are recognised
  selfWriteTtlMs: 5000,
  reportDelayMs: 4000, // re-read ranges after a push/comment op (dodges replication lag)
  catchUpRetries: 4,
  catchUpDelayMs: 700,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isCommentOp = (o) => o && o.i == null && o.d == null && (o.c != null || o.t != null);
const hashText = (s) => sha256(Buffer.from(s, "utf8"));
async function readText(abs) {
  try { return await readFile(abs, "utf8"); } catch { return null; }
}

export function createEngine({ mirrorDir, stateDir: sd, push = false, log = () => {}, io, manifest = {}, folders, isIgnored = () => false, opts = {} }) {
  const o = { ...DEFAULTS, ...opts };
  const byId = new Map(), byPath = new Map();
  const binByPath = new Map(), binById = new Map();
  const folderPathById = new Map();
  const echo = new EditEchoGuard();
  const fsGuard = new FsSyncGuard();
  const own = new TreeEchoGuard({ ttl: o.ownTtlMs });
  const selfWrites = new Map(); // abs -> { hash, until }: what WE last wrote there
  const binHash = new Map(); // abs -> sha256 of the bytes Overleaf has
  const binBusy = new Map(); // abs -> { again, p }
  const creating = new Set(); // abs paths with a create in flight
  const commentDirty = new Set();
  const pending = new Set();
  let manifestState = { ...manifest };

  const track = (p) => { pending.add(p); p.finally(() => pending.delete(p)).catch(() => {}); return p; };
  const rel = (abs) => path.relative(mirrorDir, abs);

  // ------------------------------------------------------------- persistence
  let manGen = 0;
  const scheduleManifest = () => {
    const g = ++manGen;
    track(sleep(o.manifestDelayMs).then(() => (g === manGen ? writeManifest(sd, manifestState).catch(() => {}) : null)));
  };
  const syncGen = new Map();
  /**
   * Local file == Overleaf == `text` for this doc: advance its base + manifest
   * (debounced). The text is captured NOW — reading d.text when the timer fires
   * could record a later, unsynced state (e.g. after a conflicting remote edit).
   */
  const markSynced = (d, text = d.text) => {
    const g = (syncGen.get(d.docId) || 0) + 1;
    syncGen.set(d.docId, g);
    track(sleep(o.syncDelayMs).then(async () => {
      if (syncGen.get(d.docId) !== g || d.unknown || text == null || !byId.has(d.docId)) return;
      const buf = Buffer.from(text, "utf8");
      await writeBaseContent(sd, d.path, buf).catch(() => {});
      manifestState[d.path] = sha256(buf);
      scheduleManifest();
    }));
  };
  /** Drop any pending base advance for `d` (its last agreed state must stay the base). */
  const cancelSynced = (d) => syncGen.set(d.docId, (syncGen.get(d.docId) || 0) + 1);
  const markBinSynced = async (relPath, buf) => {
    binHash.set(path.join(mirrorDir, relPath), sha256(buf));
    await writeBaseContent(sd, relPath, buf).catch(() => {});
    manifestState[relPath] = sha256(buf);
    scheduleManifest();
  };
  /** Carry base + manifest along when a tracked path moves. */
  async function migrate(oldRel, newRel) {
    if (oldRel === newRel) return;
    if (manifestState[oldRel] !== undefined) { manifestState[newRel] = manifestState[oldRel]; delete manifestState[oldRel]; scheduleManifest(); }
    const from = path.join(baseDir(sd), oldRel), to = path.join(baseDir(sd), newRel);
    if (existsSync(from)) { await mkdir(path.dirname(to), { recursive: true }); await rename(from, to).catch(() => {}); }
  }

  /** Write a doc's text to disk, marked as ours so the watcher doesn't push it back. */
  async function writeDoc(d, text, { self = true } = {}) {
    fsGuard.markWrite(d.abs);
    if (self) selfWrites.set(d.abs, { hash: hashText(text), until: Date.now() + o.selfWriteTtlMs });
    await mkdir(path.dirname(d.abs), { recursive: true });
    await writeFile(d.abs, text, "utf8");
  }

  const mkEntry = (x) => ({ diverged: false, conflicted: false, unknown: false, busy: false, again: false, remoteDuringPush: false, ...x });

  // ------------------------------------------------------------------- load
  /**
   * docs/files: from the project tree. rmap: joinDoc results (docId -> {lines,
   * version, ranges}); a doc missing from it is UNKNOWN — its Overleaf text was
   * never loaded, so it must not be pushed against or routed to until adopted.
   */
  function load({ docs = [], files = [], rmap = new Map(), diverged = new Set(), conflicted = new Set() }) {
    for (const [p, id] of folders.map) folderPathById.set(id, p);
    for (const f of files) {
      if (!f.id) continue;
      const abs = path.join(mirrorDir, f.path);
      const ent = { fileId: f.id, path: f.path, abs };
      binByPath.set(abs, ent); binById.set(f.id, ent);
    }
    for (const d of docs) {
      const r = rmap.get(d.docId);
      const known = !!(r && Array.isArray(r.lines));
      const e = mkEntry({
        docId: d.docId, path: d.path, abs: path.join(mirrorDir, d.path),
        text: known ? docText(r.lines) : null, version: known ? r.version | 0 : 0, ranges: known ? r.ranges : undefined,
        diverged: diverged.has(d.path), conflicted: conflicted.has(d.path), unknown: !known,
      });
      byId.set(d.docId, e); byPath.set(e.abs, e);
    }
  }

  // ---------------------------------------------------------- OL -> local
  /**
   * Write Overleaf's new text (`after`, was `before`) to the local file WITHOUT
   * losing a local edit Overleaf doesn't have yet: if the file isn't `before`
   * any more, 3-way merge (base=before, ours=file, theirs=after).
   * Returns "written" | "same" | "merged" | "conflict".
   */
  async function writeMerged(d, before, after, what) {
    const local = await readText(d.abs);
    if (local === null || local === before) { await writeDoc(d, after); if (what) log(what); return "written"; }
    if (local === after) return "same";
    const m = merge3(before, local, after);
    if (m.clean) {
      await writeDoc(d, m.text, { self: false });
      log(`${what || `OL→local: ${d.path}`} — merged with your local edits`);
      if (push) schedulePush(d); // send our side of the merge
      return "merged";
    }
    await recordConflict(d, m.text, after);
    return "conflict";
  }

  /**
   * A remote edit overlaps lines you changed locally. Record it like `pull` would
   * (conflicts.json + markers) and HOLD the push: pushing now would compute ops
   * from Overleaf's new text to your file and delete the collaborator's edit. The
   * base is left at the last state both sides agreed on, so `pull` sees it too.
   */
  async function recordConflict(d, markered, after) {
    cancelSynced(d);
    d.conflicted = true;
    try {
      await writeConflictFiles(sd, d.path, markered, Buffer.from(after, "utf8"));
      const recs = await readConflictRecords(sd);
      if (!recs.some((r) => r.path === d.path)) recs.push({ path: d.path, kind: "merge" });
      await writeConflictReport(sd, recs);
    } catch { /* the in-memory hold still applies */ }
    log(`⚠ ${d.path}: Overleaf changed lines you are also editing — kept your file and paused pushing it; run \`leafsync resolve\` (see .overleaf/CONFLICTS.md)`);
  }

  async function applyRemote(d, op, v) {
    const before = d.text;
    const after = applyOps(before, op);
    d.text = after;
    d.version = Math.max(d.version | 0, v + 1); // applied at v -> now v+1
    const st = await writeMerged(d, before, after, `OL→local: ${d.path} (${op.length} op → v${d.version})`);
    if (st !== "conflict") markSynced(d, after);
  }

  /** Take Overleaf's current text for `d` (r = a joinDoc result), merging local edits. */
  async function catchUpFrom(d, r, why) {
    const before = d.text;
    const canon = docText(r.lines);
    d.version = r.version | 0;
    d.ranges = r.ranges;
    let st = "same";
    if (canon !== before) {
      d.text = canon;
      if (before == null) { await writeDoc(d, canon); st = "written"; } else st = await writeMerged(d, before, canon);
      if (st !== "conflict") log(`OL→local: ${d.path} ${why} → v${d.version}`);
    }
    if (st !== "conflict") markSynced(d, canon);
  }

  /** Re-read a doc, waiting out replication lag (a replica older than what we know). */
  async function catchUp(d, why) {
    for (let a = 0; a < o.catchUpRetries; a++) {
      const r = await io.joinDoc(d.docId, { attempts: 1 });
      if (r && Array.isArray(r.lines) && (r.version | 0) >= (d.version | 0)) { await catchUpFrom(d, r, why); return true; }
      await sleep(o.catchUpDelayMs);
    }
    log(`${d.path}: Overleaf's copy lags what we pushed — will re-check on the next refresh`);
    commentDirty.add(d.docId);
    return false;
  }

  function onRemoteEdit({ docId, op, version }) {
    return track((async () => {
      if (!Array.isArray(op) || op.length === 0) return; // ack form ([{v}])
      if (echo.shouldDropByOp(op)) return; // our own write-back echo
      const v = version | 0;
      // The broadcast carries no doc id: route by version (the op applied at v).
      // Unknown / diverged / conflicted docs are out: their text or version isn't trusted.
      const usable = (d) => !d.unknown && !d.diverged && !d.conflicted;
      let cands;
      if (docId && byId.has(docId)) cands = [byId.get(docId)].filter(usable);
      else cands = [...byId.values()].filter((d) => usable(d) && (d.version | 0) === v);
      if (!cands.length) return;

      if (op.some(isCommentOp)) {
        for (const d of cands) commentDirty.add(d.docId);
        scheduleReport();
        log(`OL→local: comment change on ${cands.map((d) => d.path).join(", ")} — refreshing report`);
        return;
      }
      const appliable = cands.filter((d) => opApplies(d.text, op));
      if (appliable.length === 1) {
        const d = appliable[0];
        // A push of ours is in flight: our text/version are about to change and
        // the server will transform one over the other — re-read after it lands.
        if (d.busy) { d.remoteDuringPush = true; return; }
        try { await applyRemote(d, op, v); } catch (e) { log(`apply error on ${d.path}: ${e.message} — re-syncing`); await catchUp(d, "re-synced"); }
        return;
      }
      for (const d of cands) {
        if (d.busy) { d.remoteDuringPush = true; continue; }
        await catchUp(d, "re-synced");
      }
    })());
  }

  // --------------------------------------------------------- local -> OL
  function schedulePush(d) {
    if (d.busy) { d.again = true; return d.running; }
    d.busy = true;
    d.running = track((async () => {
      try {
        do { d.again = false; await pushOnce(d); } while (d.again);
        for (let k = 0; k < 3 && d.remoteDuringPush; k++) {
          d.remoteDuringPush = false;
          await catchUp(d, "caught up after a concurrent edit");
        }
      } catch (e) {
        log(`push error on ${d.path}: ${e.message} — re-syncing`);
        await catchUp(d, "re-synced").catch(() => {});
      } finally {
        d.busy = false;
        // a change noticed while we were finishing (or a merge that needs sending)
        if (d.again && byId.has(d.docId)) { d.again = false; schedulePush(d); }
      }
    })());
    return d.running;
  }

  /** Load a doc whose startup join failed, then reconcile it like `pull` would. */
  async function adopt(d) {
    const r = await io.joinDoc(d.docId, { attempts: 3 });
    if (!r || !Array.isArray(r.lines)) return false;
    const canon = docText(r.lines);
    const { result, manifest: nm } = await reconcile({ mirrorDir, entries: [{ name: d.path, data: Buffer.from(canon, "utf8") }], manifest: manifestState, stateDir: sd, log });
    manifestState = nm;
    scheduleManifest();
    d.text = canon; d.version = r.version | 0; d.ranges = r.ranges; d.unknown = false;
    d.conflicted = result.conflicts.length > 0;
    d.diverged = result.kept.length > 0;
    log(`${d.path}: loaded its Overleaf copy (${summarize(result)})`);
    return true;
  }

  async function stillConflicted(p) {
    return (await readConflictRecords(sd)).some((c) => c.path === p);
  }

  async function pushOnce(d) {
    if (d.unknown && !(await adopt(d))) {
      log(`⚠ not pushing ${d.path}: its Overleaf copy couldn't be loaded yet (will retry)`);
      return;
    }
    if (d.conflicted) {
      if (await stillConflicted(d.path)) {
        log(`⚠ not pushing ${d.path}: it has an unresolved conflict — run \`leafsync resolve\``);
        return;
      }
      d.conflicted = false; // resolved in another process
    }
    const next = await readText(d.abs);
    if (next === null || next === d.text) return;
    const sw = selfWrites.get(d.abs);
    if (sw && sw.until > Date.now() && sw.hash === hashText(next)) {
      // This is a file WE wrote (an older Overleaf state) — never push it back.
      await writeDoc(d, d.text);
      log(`${d.path}: ignored a stale write of our own (restored the current text)`);
      return;
    }
    const ops = computeOps(d.text, next);
    if (!ops.length) return;
    const hits = classifyCommentHits(ops, d.ranges);
    if (hits.collapsed.length || hits.trimmed.length) {
      log(`${d.path}: edit touches ${hits.collapsed.length + hits.trimmed.length} comment anchor(s) — ${hits.collapsed.length} will be re-anchored, ${hits.trimmed.length} keep their remaining text`);
    }
    if (!push) { log(`local→OL STAGED: ${d.path} ${ops.length} op(s) — run \`watch --push\` to submit`); return; }

    echo.markSubmitted(d.docId, ops);
    const sentAt = d.version | 0;
    const { version: confirmed } = await io.submitOps(d.docId, ops, sentAt);
    const conflicts = detectCommentConflicts(ops, d.ranges);
    const plan = conflicts.length ? planReanchors(ops, conflicts, next) : [];
    d.ranges = transformRanges(d.ranges, ops, next, plan); // keep later overlap checks honest
    selfWrites.delete(d.abs);
    d.text = next;
    // Applied AT the version we sent -> nothing came in between: d.text is exact.
    // Otherwise (or unknown) the server transformed our op over edits we hadn't
    // seen, so Overleaf != d.text — re-read it once the push loop is done.
    const exact = typeof confirmed === "number" && confirmed === sentAt;
    let v = Math.max(sentAt, typeof confirmed === "number" ? confirmed : sentAt) + 1;
    for (const ra of plan) {
      try {
        const { version: cv } = await io.submitOps(d.docId, [{ c: ra.c, p: ra.p, t: ra.t }], v);
        v = Math.max(v, (typeof cv === "number" ? cv : v) + 1);
      } catch (e) {
        log(`re-anchor failed for thread ${ra.t} on ${d.path}: ${e.message}`);
      }
    }
    d.version = v;
    d.diverged = false;
    if (plan.length) log(`re-anchored ${plan.length} comment(s) on ${d.path}`);
    log(`local→OL: ${d.path} ${ops.length} op(s) → v${d.version}`);
    commentDirty.add(d.docId);
    scheduleReport();
    if (exact) markSynced(d); else d.remoteDuringPush = true;
  }

  async function createRemoteDoc(abs) {
    const r = rel(abs);
    if (!push) { log(`local create STAGED: ${r} — run \`watch --push\` to apply`); return; }
    if (creating.has(abs)) return;
    creating.add(abs);
    own.expectPath(abs); // BEFORE the call: its reciveNewDoc echo can beat the response
    try {
      const content = await readText(abs); // read first — what we push must be what you wrote
      if (content === null) return;
      const docId = await io.createDoc(r);
      own.expectId(docId);
      const r0 = await io.joinDoc(docId, { attempts: 3 });
      const base0 = r0 && Array.isArray(r0.lines) ? docText(r0.lines) : "";
      const e = mkEntry({ docId, path: r, abs, text: base0, version: r0 ? r0.version | 0 : 0, ranges: r0 ? r0.ranges : undefined });
      byId.set(docId, e); byPath.set(abs, e);
      const ops = computeOps(base0, content);
      if (ops.length) {
        echo.markSubmitted(docId, ops);
        const { version: c } = await io.submitOps(docId, ops, e.version);
        e.text = content;
        e.version = (typeof c === "number" ? c : e.version) + 1;
      }
      log(`local→OL: created ${r} (${ops.length} content op(s))`);
      // If something blanked the file meanwhile, put the content back; if you
      // edited it meanwhile, push that too.
      const now = await readText(abs);
      if (now !== null && now !== content) {
        if (now === "" || now === base0) { await writeDoc(e, content); log(`${r}: restored content that was blanked during create`); }
        else schedulePush(e);
      }
      markSynced(e);
    } catch (err) {
      log(`create error on ${r}: ${err.message}`);
    } finally {
      creating.delete(abs);
      own.expectPath(abs); // keep recognising late echoes for a while after the call
    }
  }

  function scheduleUpload(abs) {
    const st = binBusy.get(abs);
    if (st) { st.again = true; return st.p; }
    const s = { again: false };
    binBusy.set(abs, s);
    s.p = track((async () => {
      try { do { s.again = false; await uploadOnce(abs); } while (s.again); } finally { binBusy.delete(abs); }
    })());
    return s.p;
  }

  async function uploadOnce(abs) {
    const r = rel(abs);
    if (!existsSync(abs)) return;
    const buf = await readFile(abs);
    const h = sha256(buf);
    if (h === (binHash.get(abs) ?? manifestState[r])) return; // bytes Overleaf already has (dedupes double events)
    if (!push) { log(`local change STAGED: ${r} (binary) — run \`watch --push\``); return; }
    const known = binByPath.get(abs);
    own.expectPath(abs);
    if (known) own.expectId(known.fileId); // the replace's delete half is OURS
    try {
      const { id } = await io.uploadBinary(r, buf);
      own.expectId(id);
      own.expectPath(abs);
      if (known && known.fileId !== id) binById.delete(known.fileId);
      const ent = { fileId: id, path: r, abs };
      binByPath.set(abs, ent); binById.set(id, ent);
      await markBinSynced(r, buf);
      log(`local→OL: uploaded ${r} (binary)`);
    } catch (e) {
      log(`binary upload error on ${r}: ${e.message}`);
    }
  }

  async function deleteRemote(abs, binary) {
    const r = rel(abs);
    if (binary) {
      const known = binByPath.get(abs);
      if (!known) return;
      if (!push) { log(`local delete STAGED: ${r} (binary) — run \`watch --push\``); return; }
      own.expectId(known.fileId);
      try {
        await io.deleteEntity("file", known.fileId);
        binByPath.delete(abs); binById.delete(known.fileId);
        delete manifestState[r]; scheduleManifest();
        log(`local→OL: deleted ${r} (binary)`);
      } catch (e) { log(`binary delete error on ${r}: ${e.message}`); }
      return;
    }
    const d = byPath.get(abs);
    if (!d) return;
    if (!push) { log(`local delete STAGED: ${r} — run \`watch --push\` to apply`); return; }
    own.expectId(d.docId);
    try {
      await io.deleteEntity("doc", d.docId);
      byId.delete(d.docId); byPath.delete(abs);
      delete manifestState[r]; scheduleManifest();
      log(`local→OL: deleted ${r}`);
    } catch (e) { log(`delete error on ${r}: ${e.message}`); }
  }

  async function deleteRemoteFolder(abs) {
    const r = rel(abs);
    const fid = folders.map.get(r);
    if (!fid) return; // unknown, or already removed with a parent
    if (!push) { log(`local folder delete STAGED: ${r}/ — run \`watch --push\``); return; }
    own.expectId(fid);
    for (const e of byId.values()) if (e.path.startsWith(r + "/")) own.expectId(e.docId);
    for (const b of binByPath.values()) if (b.path.startsWith(r + "/")) own.expectId(b.fileId);
    try {
      await io.deleteEntity("folder", fid);
      for (const [p, f] of [...folders.map]) if (p === r || p.startsWith(r + "/")) { folders.map.delete(p); folderPathById.delete(f); }
      for (const e of [...byId.values()]) if (e.path.startsWith(r + "/")) { byId.delete(e.docId); byPath.delete(e.abs); }
      for (const b of [...binByPath.values()]) if (b.path.startsWith(r + "/")) { binByPath.delete(b.abs); binById.delete(b.fileId); }
      log(`local→OL: deleted folder ${r}/`);
    } catch (e) { log(`folder delete error on ${r}: ${e.message}`); }
  }

  /** From the file watcher: { type: add|change|unlink|unlinkDir, path: abs, binary }. */
  function onLocal({ type, path: abs, binary }) {
    return track((async () => {
      if (isIgnored(rel(abs))) return;
      if (type === "unlinkDir") return deleteRemoteFolder(abs);
      if (type === "unlink") {
        // Editors and image tools save by writing a temp file and renaming it over
        // the original: unlink + add. Treating that as delete + create would destroy
        // the doc's comments and history on Overleaf. Wait, then decide.
        await sleep(o.unlinkDelayMs);
        if (existsSync(abs)) {
          if (binary) return scheduleUpload(abs);
          const d = byPath.get(abs);
          return d ? schedulePush(d) : createRemoteDoc(abs);
        }
        return deleteRemote(abs, binary);
      }
      if (binary) return scheduleUpload(abs);
      const d = byPath.get(abs);
      if (d) return schedulePush(d);
      if (type === "add") return createRemoteDoc(abs);
    })());
  }

  // ------------------------------------------------------- OL -> local tree
  const resolveNewPath = (parentFolderId, name) => {
    const parent = folderPathById.get(parentFolderId) || "";
    return parent ? `${parent}/${name}` : name;
  };

  function onTreeNew({ kind, parentFolderId, id, name }) {
    return track((async () => {
      try {
        const r = resolveNewPath(parentFolderId, name);
        if (isIgnored(r)) return;
        const abs = path.join(mirrorDir, r);
        // our own create / upload echo (it can arrive before the call returns)
        if (own.isOwnId(id) || own.isOwnPath(abs) || creating.has(abs) || byId.has(id) || binById.has(id)) return;
        if (kind !== "doc") {
          const buf = await io.downloadBinary(id);
          if (buf == null) { log(`OL→local: new binary ${r} — download failed (run \`pull\`)`); return; }
          const prev = binByPath.get(abs);
          const ent = { fileId: id, path: r, abs };
          binByPath.set(abs, ent); binById.set(id, ent);
          // A remote replace may arrive as "new" before its "delete": drop the old
          // id so that delete can't remove the file we're about to write.
          if (prev && prev.fileId !== id) binById.delete(prev.fileId);
          if (existsSync(abs)) {
            const local = await readFile(abs);
            if (!local.equals(buf)) {
              const known = binHash.get(abs) ?? manifestState[r];
              if (!(known && sha256(local) === known)) {
                log(`⚠ ${r}: a new version appeared on Overleaf, but your local file changed too — kept local`);
                return;
              }
              fsGuard.markWrite(abs);
              await writeFile(abs, buf); // untouched locally: take Overleaf's new bytes
            }
          } else {
            fsGuard.markWrite(abs);
            await mkdir(path.dirname(abs), { recursive: true });
            await writeFile(abs, buf);
          }
          await markBinSynced(r, buf);
          log(`OL→local: new binary ${r}`);
          return;
        }
        const j = await io.joinDoc(id, { attempts: 3 });
        const olText = j && Array.isArray(j.lines) ? docText(j.lines) : null;
        const e = mkEntry({ docId: id, path: r, abs, text: olText, version: j ? j.version | 0 : 0, ranges: j ? j.ranges : undefined, unknown: olText === null });
        byId.set(id, e); byPath.set(abs, e);
        const local = await readText(abs);
        if (local !== null) {
          // NEVER let a remote "new doc" overwrite a file that exists locally.
          if (olText === null || local === olText) { if (olText !== null) markSynced(e); return; }
          if (olText === "") {
            log(`OL→local: ${r} appeared on Overleaf empty but exists locally — kept your file${push ? " and pushing it" : ""}`);
            if (push) schedulePush(e); else e.diverged = true;
            return;
          }
          e.diverged = true;
          log(`⚠ ${r}: created on Overleaf, but a different local file already exists — kept yours; check it with \`leafsync review\``);
          return;
        }
        if (olText === null) { log(`OL→local: new doc ${r} — couldn't read it yet (will retry)`); return; }
        await writeDoc(e, olText);
        markSynced(e);
        log(`OL→local: new doc ${r}`);
      } catch (err) { log(`OL→local new-entity error: ${err.message}`); }
    })());
  }

  function onTreeNewFolder({ parentFolderId, id, name }) {
    return track((async () => {
      try {
        const r = resolveNewPath(parentFolderId, name);
        folders.map.set(r, id);
        folderPathById.set(id, r);
        if (own.isOwnId(id)) return;
        await mkdir(path.join(mirrorDir, r), { recursive: true });
        log(`OL→local: new folder ${r}/`);
      } catch (e) { log(`OL→local new-folder error: ${e.message}`); }
    })());
  }

  async function moveFolderSubtree(oldPath, newPath) {
    const under = (p) => p === oldPath || p.startsWith(oldPath + "/");
    const remap = (p) => newPath + p.slice(oldPath.length);
    for (const d of byId.values()) if (under(d.path)) { fsGuard.markWrite(d.abs); fsGuard.markWrite(path.join(mirrorDir, remap(d.path))); }
    for (const b of binByPath.values()) if (under(b.path)) { fsGuard.markWrite(b.abs); fsGuard.markWrite(path.join(mirrorDir, remap(b.path))); }
    fsGuard.markWrite(path.join(mirrorDir, oldPath)); fsGuard.markWrite(path.join(mirrorDir, newPath));
    for (const [p] of folders.map) if (under(p)) { fsGuard.markWrite(path.join(mirrorDir, p)); fsGuard.markWrite(path.join(mirrorDir, remap(p))); }
    await mkdir(path.dirname(path.join(mirrorDir, newPath)), { recursive: true });
    await rename(path.join(mirrorDir, oldPath), path.join(mirrorDir, newPath)).catch(() => {});
    for (const d of [...byId.values()]) if (under(d.path)) {
      const np = remap(d.path); await migrate(d.path, np);
      byPath.delete(d.abs); d.path = np; d.abs = path.join(mirrorDir, np); byPath.set(d.abs, d);
    }
    for (const b of [...binByPath.values()]) if (under(b.path)) {
      const np = remap(b.path); await migrate(b.path, np);
      binByPath.delete(b.abs); b.path = np; b.abs = path.join(mirrorDir, np); binByPath.set(b.abs, b);
    }
    for (const [p, fid] of [...folders.map]) if (under(p)) { folders.map.delete(p); const np = remap(p); folders.map.set(np, fid); folderPathById.set(fid, np); }
  }

  async function moveFileLocally(entry, isBin, newRel) {
    const abs = path.join(mirrorDir, newRel);
    fsGuard.markWrite(entry.abs); fsGuard.markWrite(abs);
    await mkdir(path.dirname(abs), { recursive: true });
    await rename(entry.abs, abs).catch(async () => {
      if (!isBin && entry.text != null) { await writeFile(abs, entry.text, "utf8"); await rm(entry.abs, { force: true }); }
    });
    await migrate(entry.path, newRel);
    const map = isBin ? binByPath : byPath;
    map.delete(entry.abs); entry.path = newRel; entry.abs = abs; map.set(abs, entry);
  }

  function onTreeRename({ id, name }) {
    return track((async () => {
      const renameTo = (oldRel) => { const dir = path.dirname(oldRel); return dir === "." ? name : `${dir}/${name}`; };
      try {
        const d = byId.get(id);
        if (d) { await moveFileLocally(d, false, renameTo(d.path)); log(`OL→local: renamed → ${d.path}`); return; }
        const b = binById.get(id);
        if (b) { await moveFileLocally(b, true, renameTo(b.path)); log(`OL→local: renamed binary → ${b.path}`); return; }
        const oldPath = folderPathById.get(id);
        if (oldPath != null) {
          const parent = path.dirname(oldPath);
          const newPath = parent === "." ? name : `${parent}/${name}`;
          await moveFolderSubtree(oldPath, newPath);
          log(`OL→local: renamed folder ${oldPath}/ → ${newPath}/`);
        }
      } catch (e) { log(`OL→local rename error: ${e.message}`); }
    })());
  }

  function onTreeMove({ id, destFolderId }) {
    return track((async () => {
      const destDir = folderPathById.get(destFolderId) || "";
      const into = (oldRel) => (destDir ? `${destDir}/${path.basename(oldRel)}` : path.basename(oldRel));
      try {
        const d = byId.get(id);
        if (d) { await moveFileLocally(d, false, into(d.path)); log(`OL→local: moved → ${d.path}`); return; }
        const b = binById.get(id);
        if (b) { await moveFileLocally(b, true, into(b.path)); log(`OL→local: moved binary → ${b.path}`); return; }
        const oldPath = folderPathById.get(id);
        if (oldPath != null) {
          const newPath = destDir ? `${destDir}/${path.basename(oldPath)}` : path.basename(oldPath);
          await moveFolderSubtree(oldPath, newPath);
          log(`OL→local: moved folder ${oldPath}/ → ${newPath}/`);
        }
      } catch (e) { log(`OL→local move error: ${e.message}`); }
    })());
  }

  function onTreeRemove({ id }) {
    return track((async () => {
      const d = byId.get(id);
      if (d) {
        byId.delete(id); byPath.delete(d.abs);
        if (own.isOwnId(id)) return; // the echo of our own delete
        try {
          const local = await readText(d.abs);
          if (local !== null) {
            // in sync = equals what we know Overleaf had; for a doc we never loaded,
            // compare with the last-synced base instead (no base -> assume edited)
            const known = d.text != null ? local === d.text
              : manifestState[d.path] !== undefined && hashText(local) === manifestState[d.path];
            if (!known) {
              log(`⚠ ${d.path} was deleted on Overleaf, but you have local edits — kept the local file (no longer synced)`);
              return;
            }
          }
          fsGuard.markWrite(d.abs);
          await rm(d.abs, { force: true });
          delete manifestState[d.path]; scheduleManifest();
          log(`OL→local: deleted ${d.path}`);
        } catch (e) { log(`OL→local delete error: ${e.message}`); }
        return;
      }
      const bin = binById.get(id);
      if (bin) {
        binById.delete(id);
        // Our own re-upload: Overleaf replaced the old file (delete + create). The
        // local file IS the new version — never delete it (field bug #1b).
        if (own.isOwnId(id) || own.isOwnPath(bin.abs) || binBusy.has(bin.abs)) return;
        if (binByPath.get(bin.abs) === bin) binByPath.delete(bin.abs);
        try {
          if (existsSync(bin.abs)) {
            const known = binHash.get(bin.abs) ?? manifestState[bin.path];
            if (known && sha256(await readFile(bin.abs)) !== known) {
              log(`⚠ ${bin.path} was deleted on Overleaf, but it changed locally — kept the local file`);
              return;
            }
          }
          fsGuard.markWrite(bin.abs);
          await rm(bin.abs, { force: true });
          delete manifestState[bin.path]; scheduleManifest();
          log(`OL→local: deleted ${bin.path} (binary)`);
        } catch (e) { log(`OL→local delete-binary error: ${e.message}`); }
        return;
      }
      const folderPath = folderPathById.get(id);
      if (folderPath == null) return;
      const under = (p) => p === folderPath || p.startsWith(folderPath + "/");
      try {
        const ours = own.isOwnId(id);
        if (!ours) {
          fsGuard.markWrite(path.join(mirrorDir, folderPath));
          for (const [p] of folders.map) if (under(p)) fsGuard.markWrite(path.join(mirrorDir, p));
          await rm(path.join(mirrorDir, folderPath), { recursive: true, force: true });
        }
        for (const [p, fid] of [...folders.map]) if (under(p)) { folders.map.delete(p); folderPathById.delete(fid); }
        for (const e of [...byId.values()]) if (under(e.path)) { byId.delete(e.docId); byPath.delete(e.abs); }
        for (const b of [...binByPath.values()]) if (under(b.path)) { binByPath.delete(b.abs); binById.delete(b.fileId); }
        if (!ours) log(`OL→local: deleted folder ${folderPath}/`);
      } catch (e) { log(`OL→local delete-folder error: ${e.message}`); }
    })());
  }

  // ------------------------------------------------------- comment report
  let reportGen = 0;
  function scheduleReport(delay = o.reportDelayMs) {
    const g = ++reportGen;
    return track(sleep(delay).then(() => (g === reportGen ? rebuildReport() : null)));
  }

  async function rebuildReport() {
    for (const docId of [...commentDirty]) {
      const d = byId.get(docId);
      if (!d) { commentDirty.delete(docId); continue; }
      if (d.busy || d.unknown) continue; // next round
      const r = await io.joinDoc(d.docId, { attempts: 1 });
      if (!r || !Array.isArray(r.lines)) continue;
      const rv = r.version | 0;
      if (rv < (d.version | 0)) continue; // stale replica (replication lag): next round
      commentDirty.delete(docId);
      // Newer than we know: we missed live edits. Catch up (merging local edits)
      // instead of silently taking the text — that used to make the next save
      // revert the missed edits.
      if (rv > (d.version | 0) && !d.diverged && !d.conflicted) await catchUpFrom(d, r, "caught up (missed live edits)");
      else d.ranges = r.ranges;
    }
    const threads = await io.fetchThreads();
    const docs = [...byId.values()].filter((d) => !d.unknown && d.text != null).map((d) => ({ path: d.path, text: d.text, ranges: d.ranges }));
    const incomplete = [...byId.values()].filter((d) => d.unknown).map((d) => d.path);
    try { await writeReportSafe(sd, docs, threads, { incomplete }); } catch { /* best-effort */ }
  }

  /** Try again to load docs whose Overleaf copy couldn't be read (the push path adopts first). */
  function adoptUnknown() {
    const ds = [...byId.values()].filter((d) => d.unknown);
    return Promise.all(ds.map((d) => schedulePush(d)));
  }

  return {
    load, onRemoteEdit, onLocal, onTreeNew, onTreeNewFolder, onTreeRename, onTreeMove, onTreeRemove,
    rebuildReport, scheduleReport, adoptUnknown, schedulePush,
    fsGuard,
    /** Resolve once every queued handler/timer has settled (tests + shutdown). */
    async idle() { while (pending.size) await Promise.allSettled([...pending]); },
    async flush() { await writeManifest(sd, manifestState).catch(() => {}); },
    state: { byId, byPath, binByPath, binById, folders, folderPathById, get manifest() { return manifestState; } },
  };
}
