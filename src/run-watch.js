// run-watch.js — `watch`: wire the live Overleaf page + file watcher to the sync
// engine (engine.js), which holds every sync decision and is unit-tested.
//
//   live mode (default): load the project, join every doc (subscribes to live
//     edits + yields the OT base), reconcile it against the mirror like `pull`,
//     then forward CDP events (remote edits, tree changes) and file-watcher
//     events (local edits/creates/deletes) to the engine. local -> Overleaf only
//     with --push; otherwise intended pushes are logged as STAGED.
//   interval mode (--interval N): re-`pull` every N seconds (ZIP, no live socket).

import path from "node:path";
import { readFile } from "node:fs/promises";
import { writeReportSafe } from "./comments.js";
import { docText } from "./ot.js";
import { submitOps } from "./writeback.js";
import { stateDir } from "./config.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runForegroundWatch({ root, cfg, args }) {
  const mirrorDir = path.resolve(root, args.mirror || cfg.mirrorDir || ".");
  const headless = !args.headful;
  const push = !!args.push; // write-back is opt-in
  const sd = stateDir(root);

  const { openProject } = await import("./session.js");
  const { attachCapture } = await import("./cdp.js");
  const { pullProject, collectDocRanges, processProjectStructure, joinOneDoc, captureProjectTree } = await import("./mirror.js");
  const { reconcile, readManifest, writeManifest } = await import("./reconcile.js");
  const { injectedHook } = await import("./inject.js");
  const { watchMirror } = await import("./watcher.js");
  const { getCsrf, folderIdMap, ensureParentFolder, createDoc, deleteEntity, uploadFile, downloadFileB64, fetchThreads } = await import("./tree.js");
  const { acquireLock } = await import("./daemon.js");
  const { createEngine } = await import("./engine.js");

  // Single-instance lock — refuse to start if another watch already drives this
  // project (prevents foreground+background double-applying). Released on exit.
  let releaseLock;
  try {
    releaseLock = acquireLock(root, { mode: args.interval ? "interval" : "live", push });
  } catch (e) {
    log(e.message);
    return;
  }

  const { browser, context, page } = await openProject(root, cfg, { headless });
  // Install the socket hook + capture BEFORE the page (re)loads so we can both
  // send joinDoc/applyOtUpdate and receive the connect handshake.
  await page.addInitScript(injectedHook);
  const cap = await attachCapture(context, page);
  const base = cfg.deployment;
  const pid = cfg.projectId;

  // ------------------------------------------------------------ interval mode
  // Periodic full ZIP re-pull (no live socket). The ZIP endpoint rate-limits
  // frequent downloads, so clamp to a sane minimum.
  if (args.interval) {
    const MIN = 30;
    const secs = Math.max(MIN, args.interval | 0);
    if ((args.interval | 0) < MIN) {
      log(`--interval ${args.interval}s is too low (the ZIP endpoint rate-limits and 500s); clamped to ${MIN}s. For low-latency sync, drop --interval to use live mode.`);
    }
    // The ZIP has no comment ranges: rebuilding the report from it wiped every
    // comment each tick. Refresh comments with real ranges every ~5 minutes and
    // leave the report alone in between.
    const commentEvery = Math.max(1, Math.round(300 / secs));
    let tick = 0, running = false;
    const once = async () => {
      const { docs } = await pullProject({ page, cap, deployment: base, projectId: pid, mirrorDir, stateDir: sd, force: args.force, log });
      if (tick++ % commentEvery === 0) {
        const rmap = await collectDocRanges(page, docs, { log: () => {} });
        for (const d of docs) {
          const r = rmap.get(d.docId);
          if (r) { d.ranges = r.ranges; if (Array.isArray(r.lines)) d.text = docText(r.lines); }
        }
        const rep = await writeReportSafe(sd, docs, await fetchThreads(page, base, pid), { incomplete: rmap.failed || [] });
        if (rep.incomplete.length) log(`comment report: ${rep.incomplete.length} doc(s) not fetched this round — their comments were carried over`);
      }
      return docs.length;
    };
    await once();
    log(`interval mode: re-pull every ${secs}s (Ctrl-C to stop)`);
    const timer = setInterval(async () => {
      if (running) return; // previous round still going
      running = true;
      try { log(`re-pulled ${await once()} docs`); }
      catch (e) { log(`pull error: ${e.message} — live mode (drop --interval) avoids the rate-limited ZIP endpoint`); }
      finally { running = false; }
    }, secs * 1000);
    installShutdown({ releaseLock, browser, cleanup: () => clearInterval(timer) });
    return keepAlive();
  }

  // ---------------------------------------------------------------- live mode
  const project = await captureProjectTree(page, cap, { log });
  const { loadIgnore } = await import("./ignore.js");
  const isIgnored = await loadIgnore(mirrorDir);
  const { docs: docsRaw, files: filesRaw } = processProjectStructure(project);
  const docs = docsRaw.filter((d) => !isIgnored(d.path));
  const files = filesRaw.filter((f) => !isIgnored(f.path));
  const nIgnored = (docsRaw.length - docs.length) + (filesRaw.length - files.length);
  if (nIgnored) log(`.overleafignore: skipping ${nIgnored} file(s)`);

  // Join every doc: subscribes us to its live edits and yields the canonical
  // text + version + ranges (the OT base). Not the ZIP — it lags the live doc.
  const rmap = await collectDocRanges(page, docs, { log });
  if (rmap.failed.length) {
    log(`⚠ ${rmap.failed.length} doc(s) couldn't be loaded yet and won't sync until they are (retrying in the background): ${rmap.failed.slice(0, 5).join(", ")}${rmap.failed.length > 5 ? ", …" : ""}`);
  }

  // Reconcile the canonical text against the mirror + base, exactly like `pull`:
  // local edits are never clobbered; untouched files fast-forward.
  const manifest = await readManifest(sd);
  const known = (d) => rmap.get(d.docId) && Array.isArray(rmap.get(d.docId).lines);
  const entries = docs.filter(known).map((d) => ({ name: d.path, data: Buffer.from(docText(rmap.get(d.docId).lines), "utf8") }));
  const existing = new Set([...docsRaw.map((d) => d.path), ...filesRaw.map((f) => f.path)]);
  const { result: sync, manifest: nextManifest } = await reconcile({ mirrorDir, entries, manifest, force: args.force, log, stateDir: sd, existing });
  await writeManifest(sd, nextManifest);
  if (sync.merged.length) log(`auto-merged ${sync.merged.length} file(s) (both sides changed, no overlap)${push ? " — pushing the merge" : ""}`);
  const conflicted = new Set(sync.conflicts.map((c) => c.path));
  if (conflicted.size) {
    log(`⚠ ${conflicted.size} conflict(s): ${[...conflicted].slice(0, 5).join(", ")}${conflicted.size > 5 ? ", …" : ""} — see .overleaf/CONFLICTS.md and run \`leafsync resolve\` (sync is paused for them)`);
  }
  // Local edits Overleaf doesn't have. A trailing-whitespace-only difference
  // isn't treated as divergence: the engine merges it (keeping the side that
  // changed the EOF) on the next edit, or right away with --push.
  const diverged = new Set();
  const converge = new Set(sync.merged);
  for (const p of sync.kept) {
    const d = docs.find((x) => x.path === p);
    const local = await readFile(path.join(mirrorDir, p), "utf8").catch(() => null);
    const canon = d && known(d) ? docText(rmap.get(d.docId).lines) : null;
    if (canon != null && local != null && local.replace(/\s+$/, "") === canon.replace(/\s+$/, "")) converge.add(p);
    else diverged.add(p);
  }
  for (const p of diverged) {
    log(`⚠ ${p}: local copy differs from Overleaf — OL→local paused for it${push ? " (it will push when you next save it)" : "; run `pull` to reconcile, or use --push"}`);
  }

  // Overleaf I/O for the engine (REST calls need the page's CSRF token).
  const folders = folderIdMap(project);
  let csrf = await getCsrf(page).catch(() => null);
  const token = async () => (csrf ||= await getCsrf(page));
  const io = {
    joinDoc: (docId, o = {}) => joinOneDoc(page, docId, o),
    submitOps: (docId, ops, v) => submitOps(page, docId, ops, v),
    createDoc: async (rel) => {
      const t = await token();
      const parentId = await ensureParentFolder(page, base, pid, t, rel, folders);
      return createDoc(page, base, pid, t, path.basename(rel), parentId);
    },
    deleteEntity: async (type, id) => deleteEntity(page, base, pid, await token(), type, id),
    uploadBinary: async (rel, buf) => {
      const t = await token();
      const parentId = await ensureParentFolder(page, base, pid, t, rel, folders);
      return uploadFile(page, base, pid, t, path.basename(rel), parentId, buf.toString("base64"));
    },
    downloadBinary: async (fileId) => {
      const b64 = await downloadFileB64(page, base, pid, fileId);
      return b64 == null ? null : Buffer.from(b64, "base64");
    },
    fetchThreads: () => fetchThreads(page, base, pid),
  };

  const engine = createEngine({ mirrorDir, stateDir: sd, push, log, io, manifest: nextManifest, folders, isIgnored });
  engine.load({ docs, files, rmap, diverged, conflicted });
  await engine.rebuildReport(); // comment report (carries over docs we couldn't load)
  log(`watching ${engine.state.byId.size} docs under ${mirrorDir} — ${push ? "PUSH ENABLED (local→Overleaf)" : "read-only (use --push to enable write-back)"}`);

  cap.on("remoteEdit", (e) => engine.onRemoteEdit(e));
  cap.on("treeNew", (e) => engine.onTreeNew(e));
  cap.on("treeNewFolder", (e) => engine.onTreeNewFolder(e));
  cap.on("treeRename", (e) => engine.onTreeRename(e));
  cap.on("treeMove", (e) => engine.onTreeMove(e));
  cap.on("treeRemove", (e) => engine.onTreeRemove(e));
  const watcher = await watchMirror(mirrorDir, engine.fsGuard, (ev) => engine.onLocal(ev), { isIgnored });

  // Send startup auto-merges / EOF-only differences now instead of on the next save.
  if (push) for (const d of engine.state.byId.values()) if (converge.has(d.path)) engine.schedulePush(d);

  // Replies/resolves only touch the threads endpoint; re-read them periodically.
  // Docs that couldn't be loaded are retried soon, then every minute.
  const reportTimer = setInterval(() => engine.rebuildReport().catch(() => {}), 30_000);
  const adoptTimer = setInterval(() => engine.adoptUnknown(), 60_000);
  if (rmap.failed.length) setTimeout(() => engine.adoptUnknown(), 10_000).unref();

  installShutdown({
    releaseLock, browser,
    cleanup: async () => {
      clearInterval(reportTimer);
      clearInterval(adoptTimer);
      await watcher.close().catch(() => {});
      await Promise.race([engine.idle(), sleep(8000)]); // let an in-flight push land
      await engine.flush();
    },
  });
  return keepAlive();
}

/** SIGINT/SIGTERM (`stop` sends SIGTERM): clean up, close the browser, exit. */
function installShutdown({ releaseLock, browser, cleanup }) {
  let shuttingDown = false;
  const shutdown = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`stopping (${sig})…`);
    try { await cleanup(); } catch { /* ignore */ }
    try { releaseLock && releaseLock(); } catch { /* ignore */ }
    await Promise.race([browser.close().catch(() => {}), sleep(5000)]);
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("exit", () => { try { releaseLock && releaseLock(); } catch { /* ignore */ } });
}

function keepAlive() {
  return new Promise(() => {});
}

function log(msg) {
  // include the pid so lines are attributable when several daemons run / logs merge
  process.stdout.write(`[leafsync(${process.pid}) ${new Date().toISOString().slice(11, 19)}] ${msg}\n`);
}
