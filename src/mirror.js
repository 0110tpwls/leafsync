// mirror.js — turn an Overleaf project tree into local files.
//
// processProjectStructure() is PURE (unit-tested). pullProject() drives the
// live page: it captures the project tree from the joinProjectResponse frame
// (via CDP) and downloads ALL content in one authenticated "Download as ZIP"
// request, then extracts it to the mirror dir. (The docstore REST route 404s on
// www.overleaf.com and per-doc socket joinDoc can't be sent from a passive CDP
// sniff, so the ZIP is the robust content path.) Comment RANGES are not in the
// ZIP and still need the socket joinDoc — tracked as a follow-up.

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { unzip, stripCommonRoot } from "./unzip.js";
import { findRanges } from "./socketio.js";
import { reconcile, readManifest, writeManifest, summarize } from "./reconcile.js";
import { loadIgnore } from "./ignore.js";
import { downloadFileB64 } from "./tree.js";
import { docText } from "./ot.js";

/**
 * BFS Overleaf's project.rootFolder into flat lists.
 * Returns { folders:[path], docs:[{docId,path,name}], files:[{hash,path,name}] }.
 * The leading "rootFolder/" is not part of Overleaf paths; we build from names.
 */
export function processProjectStructure(project) {
  const folders = [];
  const docs = [];
  const files = [];
  const root = (project && project.rootFolder && project.rootFolder[0]) || project.rootFolder || {};
  const walk = (folder, prefix) => {
    for (const f of folder.folders || []) {
      const p = prefix ? `${prefix}/${f.name}` : f.name;
      folders.push(p);
      walk(f, p);
    }
    for (const d of folder.docs || []) {
      docs.push({ docId: d._id, name: d.name, path: prefix ? `${prefix}/${d.name}` : d.name });
    }
    for (const file of folder.fileRefs || folder.files || []) {
      files.push({
        id: file._id,
        hash: file.hash,
        name: file.name,
        path: prefix ? `${prefix}/${file.name}` : file.name,
      });
    }
  };
  walk(root, "");
  return { folders, docs, files };
}

/**
 * Pull the whole project to `mirrorDir`. Reconciles against a baseline manifest
 * (in `stateDir`) so local edits are never silently overwritten — see
 * reconcile.js. `force` restores clobber-everything behaviour.
 * @returns { docs:[{ docId, path, text, ranges }], sync } where sync is the
 *          reconcile result (created/updated/kept/conflicts).
 */
export async function pullProject({ page, cap, deployment, projectId, mirrorDir, stateDir = null, force = false, log = () => {}, dryRun = false, noZip = false }) {
  // (Re)load the editor and capture the project tree from its handshake —
  // retrying with a fresh reload, since the socket sometimes connects without us
  // seeing the frame (field bug: "no joinProjectResponse captured in 30s").
  log("loading project (joinProjectResponse)…");
  const project = await captureProjectTree(page, cap, { log });
  const { folders, docs, files } = processProjectStructure(project);
  log(`project tree: ${docs.length} docs, ${files.length} binary files, ${folders.length} folders`);

  for (const dir of folders) {
    await mkdir(path.join(mirrorDir, dir), { recursive: true });
  }
  await mkdir(mirrorDir, { recursive: true });

  // Content via the authenticated "Download as ZIP" endpoint: one request for
  // the whole project. The docstore REST route 404s on www and per-doc socket
  // joinDoc can't be sent from a passive CDP sniff, so the ZIP is the robust
  // path for the mirror. (Comment RANGES still need joinDoc — see note below.)
  const t0 = Date.now();
  const zipUrl = `${deployment}/project/${projectId}/download/zip`;
  const fetchZip = () =>
    page.evaluate(async ({ url, ms }) => {
      try {
        // timeout: a stalled ZIP request used to hang `pull` forever
        const r = await fetch(url, { credentials: "include", signal: AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined });
        if (!r.ok) return { ok: false, status: r.status };
        const ab = await r.arrayBuffer();
        // base64-encode in the page to ship binary back over CDP safely.
        let bin = "";
        const bytes = new Uint8Array(ab);
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return { ok: true, status: r.status, b64: btoa(bin), bytes: bytes.length };
      } catch (e) {
        return { ok: false, status: 0, error: String((e && e.message) || e) };
      }
    }, { url: zipUrl, ms: ZIP_TIMEOUT_MS });

  // The download/zip endpoint is occasionally flaky (transient 500); retry.
  // --no-zip skips it entirely and goes straight to the socket fallback.
  let zipB64 = null;
  if (!noZip) {
    log("downloading project ZIP…");
    for (let attempt = 1; attempt <= 3; attempt++) {
      zipB64 = await fetchZip();
      if (zipB64 && zipB64.ok) break;
      const why = zipB64 && zipB64.error ? (/abort|timeout/i.test(zipB64.error) ? `no response in ${ZIP_TIMEOUT_MS / 1000}s` : zipB64.error) : `status ${zipB64 ? zipB64.status : "n/a"}`;
      log(`ZIP download attempt ${attempt} failed (${why})${attempt < 3 ? " — retrying…" : ""}`);
      if (attempt < 3) await page.waitForTimeout(1500).catch(() => {});
    }
  }
  let fileEntries;
  if (zipB64 && zipB64.ok) {
    log(`ZIP ${(zipB64.bytes / 1024).toFixed(0)} KB downloaded (${Date.now() - t0}ms); extracting…`);
    fileEntries = stripCommonRoot(unzip(Buffer.from(zipB64.b64, "base64"))).filter((e) => !e.dir);
  } else {
    // ZIP endpoint down (it sometimes 500s under load) or skipped. Fall back to
    // fetching content per entity over the socket — the same path review/watch
    // use — so a flaky ZIP never hard-fails the pull.
    log(noZip
      ? "fetching content per-document over the socket (--no-zip)…"
      : `ZIP download failed (status ${zipB64 ? zipB64.status : "n/a"}) — falling back to per-document fetch over the socket…`);
    fileEntries = await fetchEntriesViaSocket(page, deployment, projectId, docs, files, log);
    if (!fileEntries.length && docs.length + files.length > 0) {
      throw new Error(`could not fetch content via ZIP (status ${zipB64 ? zipB64.status : "n/a"}) or the socket — the session may be expired; re-run \`link\`.`);
    }
  }
  const byName = new Map(fileEntries.map((e) => [e.name, e.data]));

  // .overleafignore: drop ignored paths from the sync (both report + reconcile).
  const isIgnored = await loadIgnore(mirrorDir);
  const nIgnored = fileEntries.filter((e) => isIgnored(e.name)).length;
  if (nIgnored) log(`.overleafignore: skipping ${nIgnored} file(s)`);
  fileEntries = fileEntries.filter((e) => !isIgnored(e.name));

  // Reconcile against the baseline manifest instead of clobbering: local edits
  // are kept, true conflicts are stashed as <file>.overleaf-incoming. The state
  // dir defaults to mirrorDir/.overleaf when not given.
  const sd = stateDir || path.join(mirrorDir, ".overleaf");
  const manifest = await readManifest(sd);
  const { result: sync, manifest: nextManifest } = await reconcile({
    mirrorDir, entries: fileEntries, manifest, force, log, stateDir: sd, dryRun,
    existing: new Set([...docs.map((d) => d.path), ...files.map((f) => f.path)]),
  });
  if (!dryRun) await writeManifest(sd, nextManifest);
  log(`${dryRun ? "would mirror" : "mirror"}: ${summarize(sync)}`);
  if (sync.merged.length) log(`  auto-merged ${sync.merged.length} file(s) (both sides changed, no overlap): ${sync.merged.slice(0, 5).join(", ")}`);
  for (const c of sync.conflicts) log(`  ⚠ conflict: ${c.path} (changed locally AND on Overleaf) → kept local; ${c.conflictFile ? "markers in .overleaf/conflicts/, run `leafsync resolve`" : "Overleaf version at " + path.basename(c.incoming)}`);
  if (sync.kept.length) log(`  kept ${sync.kept.length} local edit(s): ${sync.kept.slice(0, 5).join(", ")}${sync.kept.length > 5 ? "…" : ""}`);

  // Build text-doc results (feed the comment report). Match ZIP entries to the
  // project tree's docs by path; ranges are not in the ZIP (pending joinDoc).
  const docResults = [];
  for (const doc of docs) {
    if (isIgnored(doc.path)) continue;
    const data = byName.get(doc.path) || matchBySuffix(byName, doc.path);
    const text = data ? data.toString("utf8") : "";
    if (!data) log(`⚠ ${doc.path}: not found in ZIP (kept empty)`);
    docResults.push({ docId: doc.docId, path: doc.path, text, ranges: undefined });
  }
  const missingBinaries = files.filter((f) => !byName.has(f.path) && !matchBySuffix(byName, f.path));
  if (missingBinaries.length) log(`note: ${missingBinaries.length} binary file(s) from the tree weren't in the ZIP`);

  return { docs: docResults, sync };
}

const ZIP_TIMEOUT_MS = 180_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function socketReady(page) {
  return page.evaluate(() => !!(window.__olsyncReady && window.__olsyncReady())).catch(() => false);
}

/** Wait (up to `ms`) for the hooked socket to be open — it reconnects on its own. */
export async function waitSocketReady(page, ms = 15000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await socketReady(page)) return true;
    await sleep(250);
  }
  return socketReady(page);
}

/** A non-alarming reason for a failed joinDoc (no "Error:"/"timeout" for log scrapers). */
function joinFailReason(e, ms) {
  const m = String((e && e.message) || e);
  if (/timeout/i.test(m)) return `no reply within ${Math.round(ms / 1000)}s`;
  if (/socket not ready/i.test(m)) return "socket reconnecting";
  return m.replace(/^page\.evaluate:\s*/i, "").replace(/^Error:\s*/i, "");
}

/** One joinDoc over the hooked socket, bounded by `ms`. Throws on failure. */
async function joinDocOnce(page, docId, opts, ms) {
  return page.evaluate(
    async ({ docId, o, t }) =>
      Promise.race([
        window.__olsyncRequest("joinDoc", [docId, o]),
        new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), t)),
      ]),
    { docId, o: opts, t: ms }
  );
}

/**
 * (Re)load the editor page and capture the project tree from its handshake,
 * retrying with another reload if the frame never shows up.
 */
export async function captureProjectTree(page, cap, { log = () => {}, attempts = 3, timeout = 25000 } = {}) {
  for (let a = 1; a <= attempts; a++) {
    cap.lastProject = null;
    const got = waitFor(cap, "project", timeout).catch(() => null); // listen BEFORE reloading
    await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
    const project = (await got) || cap.lastProject;
    if (project) return project;
    if (a < attempts) log(`project tree not received (load ${a}/${attempts}) — reloading…`);
  }
  throw new Error(
    `no joinProjectResponse captured after ${attempts} page loads — the session may have ` +
    "expired (re-run `link`), or run with --debug-frames to inspect the socket frames."
  );
}

/**
 * For each text doc, send joinDoc over the app's socket (via the injected hook)
 * to retrieve its lines + ranges (comments/tracked-changes). Returns a Map
 * docId -> { lines, version, ranges }; `map.failed` lists the paths that could
 * NOT be fetched, so callers carry their comments over instead of dropping them.
 *
 * Each doc gets `attempts` tries with a growing timeout (big docs can take longer
 * than 8s), and a dropped socket is waited out instead of failing every doc after
 * it (field bug: a pull saved 15 of 70 threads with no error).
 */
export async function collectDocRanges(page, docs, { log = () => {}, timeout = 8000, attempts = 3, skip = new Map(), historyOT = false, debug = null } = {}) {
  const out = new Map();
  out.failed = [];
  const todo = docs.filter((d) => !skip.has(d.docId));
  if (!(await waitSocketReady(page, 15000))) {
    log("comment sync: socket hook not active — comment ranges unavailable this run (content mirror is unaffected)");
    out.failed = todo.map((d) => d.path);
    return out;
  }

  // Classic encodeRanges (no supportsHistoryOT) — the historyOT variant appears
  // to omit comment ranges from the joinDoc ack on www.
  const opts = historyOT ? { encodeRanges: true, supportsHistoryOT: true } : { encodeRanges: true };
  const dbg = []; // per-doc {path, resLen, ranges} for diagnosis
  let i = 0, withComments = 0, streak = 0;
  for (const doc of docs) {
    i++;
    if (skip.has(doc.docId)) continue;
    let res = null, why = "";
    for (let a = 1; a <= attempts && res == null; a++) {
      if (!(await socketReady(page))) await waitSocketReady(page, 15000);
      const ms = timeout * a;
      try {
        res = await joinDocOnce(page, doc.docId, opts, ms);
      } catch (e) {
        why = joinFailReason(e, ms);
        if (a < attempts) {
          log(`[ranges ${i}/${docs.length}] ${doc.path}: ${why} — retrying (${a}/${attempts - 1})`);
          await sleep(1000 * a);
        }
      }
    }
    if (res == null) {
      out.failed.push(doc.path);
      log(`[ranges ${i}/${docs.length}] ${doc.path}: skipped after ${attempts} tries (${why}) — comments for it are carried over`);
      if (++streak >= 5 && !(await waitSocketReady(page, 15000))) {
        for (const d of docs.slice(i)) if (!skip.has(d.docId)) out.failed.push(d.path);
        log("comment sync: socket stayed down — remaining docs skipped");
        break;
      }
      continue;
    }
    streak = 0;
    // www ack shape: [null, lines, version, changes, ranges{comments}, otType];
    // ranges isn't at a fixed index, so scan for it.
    const lines = Array.isArray(res) ? res[1] : null;
    const version = Array.isArray(res) ? res[2] : null;
    const ranges = findRanges(res);
    out.set(doc.docId, { lines, version, ranges });
    if (debug) {
      // Dump the full ack with the (huge) lines array summarized, so the real
      // 6-element shape — and where comments live — is visible.
      const els = Array.isArray(res)
        ? res.map((e, idx) => (idx === 1 && Array.isArray(e) ? `<lines:${e.length}>` : e))
        : res;
      dbg.push({ path: doc.path, resLen: Array.isArray(res) ? res.length : -1, els });
    }
    const nc = ranges && Array.isArray(ranges.comments) ? ranges.comments.length : 0;
    if (nc) {
      withComments++;
      log(`[ranges ${i}/${docs.length}] ${doc.path}: ${nc} comment(s)`);
    }
  }
  log(`ranges: ${withComments} doc(s) with comments of ${docs.length}${out.failed.length ? `; ${out.failed.length} not fetched` : ""}`);
  if (debug && dbg.length) {
    try {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(debug, JSON.stringify(dbg, null, 2));
      log(`wrote per-doc ranges debug (${dbg.length} docs) to ${debug}`);
    } catch (e) {
      /* ignore */
    }
  }
  return out;
}

/**
 * Re-join a single doc over the hooked socket to refresh its base text, version,
 * and ranges (used by watch to recover after a rejected push). Returns
 * { lines, version, ranges } or null.
 */
export async function joinOneDoc(page, docId, { timeout = 8000, attempts = 2 } = {}) {
  for (let a = 1; a <= attempts; a++) {
    try {
      if (!(await socketReady(page))) await waitSocketReady(page, 10000);
      const res = await joinDocOnce(page, docId, { encodeRanges: true }, timeout * a);
      if (Array.isArray(res)) return { lines: res[1], version: res[2], ranges: findRanges(res) };
    } catch {
      /* retry */
    }
    if (a < attempts) await sleep(800 * a);
  }
  return null;
}

/**
 * Fallback content fetch when the ZIP endpoint is down: text docs via joinDoc
 * (the injected socket hook), binaries via /project/{id}/file/{id}. Returns the
 * same shape as the ZIP file entries: [{ name, data:Buffer }].
 */
async function fetchEntriesViaSocket(page, deployment, projectId, docs, files, log) {
  const entries = [];
  let okDocs = 0, okBins = 0, failed = 0;
  for (const d of docs) {
    const r = await joinOneDoc(page, d.docId);
    if (r && Array.isArray(r.lines)) { entries.push({ name: d.path, data: Buffer.from(docText(r.lines), "utf8") }); okDocs++; }
    else { failed++; log(`  fallback: ${d.path} — joinDoc returned no content`); }
  }
  for (const f of files) {
    if (!f.id) { failed++; continue; }
    const b64 = await downloadFileB64(page, deployment, projectId, f.id);
    if (b64 != null) { entries.push({ name: f.path, data: Buffer.from(b64, "base64") }); okBins++; }
    else { failed++; log(`  fallback: ${f.path} — file download failed`); }
  }
  log(`socket fallback: ${okDocs} doc(s) + ${okBins} binary file(s)${failed ? `, ${failed} failed` : ""}`);
  return entries;
}

/** Fall back to matching a tree path against a ZIP entry by path suffix. */
function matchBySuffix(byName, p) {
  for (const [name, data] of byName) {
    if (name === p || name.endsWith("/" + p) || p.endsWith("/" + name)) return data;
  }
  return null;
}

function waitFor(emitter, event, timeout) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${event} timeout`)), timeout);
    emitter.once(event, (v) => {
      clearTimeout(t);
      resolve(v);
    });
  });
}
