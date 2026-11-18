// comments.js — turn Overleaf doc ranges + thread messages into the local
// sidecar comment report (.overleaf/comments.json + COMMENTS.md).
//
// buildReport() is PURE (no fs) so it is unit-tested with synthetic payloads.
// writeReport() persists it. This is the headline "see Overleaf comments
// locally" feature; comments are READ-ONLY here (surfaced, never posted back).

import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { docText, offsetToLineCol, sliceAt } from "./ot.js";

/**
 * Extract comment anchors from a joinDoc `ranges` object.
 * Overleaf's RangesTracker shape: ranges.comments = [{ id, op:{ p, c, t } }]
 *   p = char offset, c = commented text, t = thread id.
 * Tolerant of missing fields and alternate key names.
 */
export function extractComments(ranges) {
  const out = [];
  const list = (ranges && (ranges.comments || ranges.comment)) || [];
  for (const c of list) {
    const op = c.op || c;
    const threadId = op.t || c.t || c.thread_id || c.id;
    const offset = op.p ?? c.p ?? 0;
    const quoted = op.c ?? c.c ?? "";
    out.push({
      threadId,
      offset,
      length: typeof quoted === "string" ? quoted.length : op.length || 0,
      quoted: typeof quoted === "string" ? quoted : "",
    });
  }
  return out;
}

/**
 * Build the report.
 * @param docs    [{ path, lines?|text?, ranges }]
 * @param threads { [threadId]: { messages:[{user,content,timestamp}], resolved, resolved_at } }
 *                or null when the threads endpoint couldn't be read this run
 * @param opts.prev        the previous report's entries (comments.json)
 * @param opts.incomplete  paths whose comment ranges could NOT be fetched this run:
 *                         their previous entries are carried over instead of being
 *                         silently dropped (field bug: a pull saved 15 of 70 threads)
 * @returns { entries, markdown, incomplete, threadsOk }
 */
export function buildReport(docs, threads = {}, { prev = [], incomplete = [] } = {}) {
  const threadsOk = threads != null;
  const missing = new Set(incomplete);
  const prevByThread = new Map((prev || []).map((e) => [e.threadId, e]));
  const entries = [];
  for (const doc of docs || []) {
    if (missing.has(doc.path)) continue; // carried over below
    const text = doc.text != null ? doc.text : docText(doc.lines);
    for (const c of extractComments(doc.ranges)) {
      const { line, col } = offsetToLineCol(text, c.offset);
      const quoted = c.quoted || sliceAt(text, c.offset, c.length);
      const thread = threadsOk ? threads[c.threadId] : null;
      const before = prevByThread.get(c.threadId);
      let messages, resolved;
      if (thread) {
        messages = (thread.messages || []).map((m) => ({
          author: authorOf(m),
          content: (m.content || "").trim(),
          timestamp: m.timestamp || m.created_at || null,
        }));
        resolved = !!(thread.resolved || thread.resolved_at);
      } else if (before) {
        // threads endpoint down (or this thread missing from it): keep what we knew
        messages = before.messages || [];
        resolved = !!before.resolved;
      } else {
        messages = [];
        resolved = false;
      }
      entries.push({
        file: doc.path,
        line,
        col,
        threadId: c.threadId,
        quoted,
        charRange: [c.offset, c.offset + c.length],
        resolved,
        messages,
      });
    }
  }
  for (const e of prev || []) if (missing.has(e.file)) entries.push({ ...e, carriedOver: true });
  entries.sort((a, b) =>
    a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1
  );
  const inc = [...missing].sort();
  return { entries, markdown: renderMarkdown(entries, { incomplete: inc, threadsOk }), incomplete: inc, threadsOk };
}

function authorOf(m) {
  const u = m.user || m.author || {};
  const name = [u.first_name, u.last_name].filter(Boolean).join(" ").trim();
  return name || u.name || u.email || "unknown";
}

function renderMarkdown(entries, { incomplete = [], threadsOk = true } = {}) {
  const open = entries.filter((e) => !e.resolved);
  const resolved = entries.filter((e) => e.resolved);
  const lines = [];
  lines.push("# Overleaf comments");
  lines.push("");
  if (incomplete.length) {
    lines.push(
      `> ⚠ **Incomplete:** comment ranges could not be fetched for ${incomplete.length} file(s) ` +
        `this run (${incomplete.slice(0, 8).join(", ")}${incomplete.length > 8 ? ", …" : ""}). ` +
        "Their comments below are carried over from the previous report. Run `leafsync comments` to retry."
    );
    lines.push("");
  }
  if (!threadsOk) {
    lines.push("> ⚠ The threads endpoint could not be read; messages are from the previous report.");
    lines.push("");
  }
  lines.push(
    `${entries.length} comment${entries.length === 1 ? "" : "s"} — ` +
      `${open.length} open, ${resolved.length} resolved. ` +
      "Read-only mirror of the live Overleaf project; edit in Overleaf to reply/resolve."
  );
  lines.push("");
  const section = (title, list) => {
    if (!list.length) return;
    lines.push(`## ${title}`);
    lines.push("");
    for (const e of list) {
      lines.push(`### ${e.file}:${e.line}${e.resolved ? "  ✓ resolved" : ""}`);
      if (e.quoted) lines.push("> " + e.quoted.replace(/\n/g, "\n> "));
      lines.push("");
      if (e.messages.length === 0) {
        lines.push("_(no thread messages captured)_");
      } else {
        for (const m of e.messages) {
          const when = m.timestamp ? ` _(${formatTs(m.timestamp)})_` : "";
          lines.push(`- **${m.author}**${when}: ${m.content}`);
        }
      }
      lines.push("");
    }
  };
  section("Open", open);
  section("Resolved", resolved);
  return lines.join("\n") + "\n";
}

function formatTs(ts) {
  const n = typeof ts === "number" ? ts : Date.parse(ts);
  if (!Number.isFinite(n)) return String(ts);
  return new Date(n).toISOString().replace("T", " ").slice(0, 16);
}

/**
 * Persist the report next to the project's .overleaf/ state dir. Also writes
 * comments.meta.json ({ complete, incompleteFiles, threadsOk, count, generatedAt })
 * so scripts can tell a partial snapshot from a real one; comments.json keeps its
 * plain-array shape.
 */
export async function writeReport(stateDir, report) {
  await writeFile(
    path.join(stateDir, "comments.json"),
    JSON.stringify(report.entries, null, 2) + "\n",
    "utf8"
  );
  await writeFile(path.join(stateDir, "COMMENTS.md"), report.markdown, "utf8");
  const incompleteFiles = report.incomplete || [];
  const threadsOk = report.threadsOk !== false;
  await writeFile(
    path.join(stateDir, "comments.meta.json"),
    JSON.stringify({
      complete: incompleteFiles.length === 0 && threadsOk,
      incompleteFiles,
      threadsOk,
      count: report.entries.length,
      generatedAt: new Date().toISOString(),
    }, null, 2) + "\n",
    "utf8"
  );
}

/** The previous report's entries (comments.json), or [] if there is none. */
export async function readPrevReport(stateDir) {
  try {
    const j = JSON.parse(await readFile(path.join(stateDir, "comments.json"), "utf8"));
    return Array.isArray(j) ? j : [];
  } catch {
    return [];
  }
}

/** Build from fresh data + carry-over for what couldn't be fetched, then write. */
export async function writeReportSafe(stateDir, docs, threads, { incomplete = [] } = {}) {
  const prev = await readPrevReport(stateDir);
  const report = buildReport(docs, threads, { prev, incomplete });
  await writeReport(stateDir, report);
  return report;
}
