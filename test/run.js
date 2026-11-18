// run.js — stdlib-only unit tests for the PURE logic (no browser, no deps).
// Run: node test/run.js
import assert from "node:assert/strict";
import { parseFrame, decodeApplyOtUpdate, decodeJoinDoc, findRanges } from "../src/socketio.js";
import { offsetToLineCol, applyOps, opApplies, opHitsRange, docText, sliceAt } from "../src/ot.js";
import { buildReport, extractComments } from "../src/comments.js";
import { computeOps, computeEdits, detectCommentConflicts, planReanchors, classifyCommentHits, transformRanges, nearestWord } from "../src/writeback.js";
import { EditEchoGuard, FsSyncGuard } from "../src/loopguard.js";
import { parseProjectUrl } from "../src/config.js";
import { processProjectStructure } from "../src/mirror.js";
import { unzip, stripCommonRoot } from "../src/unzip.js";
import { reconcile, sha256 } from "../src/reconcile.js";
import { ensureParentFolder } from "../src/tree.js";
import { parseDaemonCommand } from "../src/daemons.js";
import { merge3, MARK_START, MARK_MID, MARK_END, unifiedDiff } from "../src/merge.js";
import { reviewStatus, renderReview } from "../src/review.js";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { compileIgnore } from "../src/ignore.js";
import os from "node:os";
import path from "node:path";

let pass = 0;
const t = (name, fn) => { fn(); pass++; console.log(`  ok  ${name}`); };

// --- socketio frame parsing ---
t("parseFrame legacy event", () => {
  const f = parseFrame('5:::{"name":"applyOtUpdate","args":["doc1",{"op":[{"i":"x","p":2}],"v":7}]}');
  assert.equal(f.type, "event");
  assert.equal(f.name, "applyOtUpdate");
  const ot = decodeApplyOtUpdate(f.args);
  assert.equal(ot.docId, "doc1");
  assert.equal(ot.version, 7);
  assert.equal(ot.op[0].i, "x");
});
t("parseFrame legacy ack (joinDoc body)", () => {
  const f = parseFrame('6:::12+[null,["line one","line two"],3,{"comments":[]}]');
  assert.equal(f.type, "ack");
  assert.equal(f.ack, 12);
  const jd = decodeJoinDoc(f.args);
  assert.deepEqual(jd.lines, ["line one", "line two"]);
  assert.equal(jd.version, 3);
});
t("decodeJoinDoc finds ranges at www's index 4 (6-element ack)", () => {
  // www.overleaf.com: [null, lines, version, changes[], ranges{comments}, otType]
  const body = [null, ["a", "\\section{Method}"], 4, [],
    { comments: [{ id: "t1", op: { c: "\\section{Method}", p: 2, t: "t1" } }], changes: [] },
    "sharejs-text-ot"];
  const jd = decodeJoinDoc(body);
  assert.deepEqual(jd.lines, ["a", "\\section{Method}"]);
  assert.equal(jd.version, 4);
  assert.equal(jd.ranges.comments.length, 1);
  assert.equal(jd.ranges.comments[0].op.c, "\\section{Method}");
});
t("decodeJoinDoc still finds classic index-3 ranges", () => {
  const jd = decodeJoinDoc([null, ["x"], 3, { comments: [{ op: { p: 0, c: "x", t: "t" } }] }]);
  assert.equal(jd.ranges.comments.length, 1);
});
t("findRanges ignores empty arrays/objects, returns null when none", () => {
  assert.equal(findRanges([null, ["x"], 1, [], {}, "ot"]), null);
});
t("parseFrame engine.io v2 event", () => {
  const f = parseFrame('42["applyOtUpdate",["d2",{"op":[{"d":"z","p":0}],"v":1}]]');
  assert.equal(f.type, "event");
  assert.equal(f.name, "applyOtUpdate");
});
t("parseFrame heartbeats", () => {
  assert.equal(parseFrame("2::").type, "heartbeat");
  assert.equal(parseFrame("2").type, "heartbeat");
});

// --- ot helpers ---
t("offsetToLineCol", () => {
  const text = "abc\ndefg\nhi";
  assert.deepEqual(offsetToLineCol(text, 0), { line: 1, col: 1 });
  assert.deepEqual(offsetToLineCol(text, 4), { line: 2, col: 1 }); // 'd'
  assert.deepEqual(offsetToLineCol(text, 9), { line: 3, col: 1 }); // 'h'
});
t("applyOps insert+delete", () => {
  assert.equal(applyOps("hello", [{ i: "X", p: 0 }]), "Xhello");
  assert.equal(applyOps("hello", [{ d: "he", p: 0 }]), "llo");
});
t("opHitsRange detects overlap only for deletes inside range", () => {
  assert.equal(opHitsRange({ d: "ll", p: 2 }, 2, 3), true);   // delete inside [2,5)
  assert.equal(opHitsRange({ d: "h", p: 0 }, 2, 3), false);   // delete before range
  assert.equal(opHitsRange({ i: "x", p: 3 }, 2, 3), false);   // insert never collapses
});
t("docText/sliceAt", () => {
  assert.equal(docText(["a", "b"]), "a\nb");
  assert.equal(sliceAt("hello world", 6, 5), "world");
});

// --- comments report (the headline) ---
t("buildReport maps a comment to file:line with thread messages", () => {
  const text = "Intro line.\nWe improve accuracy here.\nDone.";
  const offset = text.indexOf("accuracy");
  const docs = [{
    path: "methods.tex", text,
    ranges: { comments: [{ id: "c1", op: { p: offset, c: "accuracy", t: "thr1" } }] },
  }];
  const threads = { thr1: { messages: [{ user: { first_name: "Rev", last_name: "Iewer" }, content: "needs a citation", timestamp: 1700000000000 }], resolved: false } };
  const { entries, markdown } = buildReport(docs, threads);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].file, "methods.tex");
  assert.equal(entries[0].line, 2);
  assert.equal(entries[0].quoted, "accuracy");
  assert.equal(entries[0].resolved, false);
  assert.equal(entries[0].messages[0].author, "Rev Iewer");
  assert.match(markdown, /methods\.tex:2/);
  assert.match(markdown, /needs a citation/);
});
t("extractComments tolerates resolved + missing thread", () => {
  const docs = [{ path: "a.tex", text: "xxxxxxxx", ranges: { comments: [{ op: { p: 1, c: "xx", t: "T" } }] } }];
  const { entries } = buildReport(docs, { T: { resolved_at: 123, messages: [] } });
  assert.equal(entries[0].resolved, true);
  assert.equal(entries[0].messages.length, 0);
});

// --- writeback diff + conflict ---
t("computeOps is minimal (changed middle only)", () => {
  const ops = computeOps("the quick brown fox", "the slow brown fox");
  // only "quick" -> "slow" region changes
  assert.ok(ops.some((o) => o.d === "quick"));
  assert.ok(ops.some((o) => o.i === "slow"));
});
t("computeOps no-op when equal", () => {
  assert.deepEqual(computeOps("same", "same"), []);
});
t("detectCommentConflicts flags edit over a commented span", () => {
  const text = "we improve accuracy here";
  const ranges = { comments: [{ op: { p: text.indexOf("accuracy"), c: "accuracy", t: "t" } }] };
  const overlapping = computeOps(text, text.replace("accuracy", "speed"));
  const safe = computeOps(text, text.replace("here", "now"));
  assert.ok(detectCommentConflicts(overlapping, ranges).length >= 1);
  assert.equal(detectCommentConflicts(safe, ranges).length, 0);
});
t("planReanchors re-attaches a thread to the replacement text", () => {
  const text = "we improve accuracy here";
  const ranges = { comments: [{ op: { p: text.indexOf("accuracy"), c: "accuracy", t: "thr1" } }] };
  const next = text.replace("accuracy", "speed");
  const ops = computeOps(text, next);
  const plan = planReanchors(ops, detectCommentConflicts(ops, ranges), next);
  assert.equal(plan.length, 1);
  assert.equal(plan[0].t, "thr1");
  assert.equal(plan[0].c, "speed");              // anchor to the replacement
  assert.equal(next.slice(plan[0].p, plan[0].p + plan[0].c.length), "speed"); // position valid
});
t("planReanchors handles pure deletion (anchor to a survivor char)", () => {
  const text = "alpha BETA gamma";
  const ranges = { comments: [{ op: { p: text.indexOf("BETA"), c: "BETA", t: "t2" } }] };
  const next = text.replace("BETA ", ""); // delete the commented word
  const ops = computeOps(text, next);
  const plan = planReanchors(ops, detectCommentConflicts(ops, ranges), next);
  assert.equal(plan.length, 1);
  assert.ok(plan[0].c.length >= 1);
  assert.equal(next.slice(plan[0].p, plan[0].p + plan[0].c.length), plan[0].c);
});

// --- field bug #7: one save must not become one op spanning every edit ---
t("computeOps: two distant edits -> two small ops, text between untouched", () => {
  const old = "We study ALPHA here.\nThe COMMENTED sentence stays.\nFinally BETA ends.\n";
  const next = old.replace("ALPHA", "GAMMA").replace("BETA", "DELTA");
  const ops = computeOps(old, next);
  assert.equal(applyOps(old, ops), next);
  // no delete may cover the sentence between the two edits
  const s = old.indexOf("COMMENTED"), e = s + "COMMENTED".length;
  for (const o of ops) if (o.d) assert.ok(o.p + o.d.length <= s || o.p >= e, `op ${JSON.stringify(o)} hits the middle`);
  const ranges = { comments: [{ op: { p: s, c: "COMMENTED", t: "mid" } }] };
  assert.equal(detectCommentConflicts(ops, ranges).length, 0);
  assert.equal(ops.filter((o) => o.d).length, 2); // ALPHA and BETA, separately
});
t("computeOps: fuzz — applying the ops always reproduces the new text", () => {
  let seed = 42;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const words = ["alpha", "β", "—", "\\cite{x}", "{", "}", " ", "  ", "\n", "\n\n", "Ježek", "ok", "%", "x", ""];
  const gen = (n) => Array.from({ length: n }, () => words[rnd(words.length)]).join("");
  for (let k = 0; k < 300; k++) {
    const old = gen(rnd(40));
    let next = old;
    for (let m = rnd(4); m >= 0; m--) {
      const p = rnd(next.length + 1), q = Math.min(next.length, p + rnd(12));
      next = next.slice(0, p) + gen(rnd(4)) + next.slice(q);
    }
    if (rnd(5) === 0) next = next.endsWith("\n") ? next.slice(0, -1) : next + "\n"; // EOF flips
    const ops = computeOps(old, next);
    assert.equal(applyOps(old, ops), next, `case ${k}: ${JSON.stringify(old)} -> ${JSON.stringify(next)}`);
    if (old === next) assert.equal(ops.length, 0);
  }
});
t("computeEdits: np is the edit's position in the NEW text", () => {
  const old = "a b c d e", next = "a XX c d YYY e";
  for (const e of computeEdits(old, next)) assert.equal(next.slice(e.np, e.np + e.i.length), e.i);
});
t("planReanchors: comment only PARTLY edited is not re-anchored (no duplicate)", () => {
  const text = "we report foo bar baz today";
  const s = text.indexOf("foo bar baz");
  const ranges = { comments: [{ op: { p: s, c: "foo bar baz", t: "keep" } }] };
  const next = text.replace("bar", "qux"); // one word inside the anchor
  const ops = computeOps(text, next);
  const hits = detectCommentConflicts(ops, ranges);
  assert.ok(hits.length >= 1);                                     // it IS touched…
  assert.equal(classifyCommentHits(ops, ranges).trimmed.length, 1); // …but survives
  assert.deepEqual(planReanchors(ops, hits, next), []);            // so no re-anchor
});
t("planReanchors: fully replaced anchor re-attaches to the replacement only", () => {
  const text = "intro. We improve accuracy a lot. outro";
  const ranges = { comments: [{ op: { p: text.indexOf("accuracy"), c: "accuracy", t: "t1" } }] };
  const next = text.replace("accuracy", "speed").replace("outro", "the end");
  const ops = computeOps(text, next);
  const plan = planReanchors(ops, detectCommentConflicts(ops, ranges), next);
  assert.equal(plan.length, 1);
  assert.equal(plan[0].c, "speed");                                // not "speed … the end"
  assert.equal(next.slice(plan[0].p, plan[0].p + plan[0].c.length), "speed");
});
t("planReanchors: pure deletion anchors to a whole neighbouring word", () => {
  const text = "the Frozen LVLMs work";
  const ranges = { comments: [{ op: { p: text.indexOf("Frozen"), c: "Frozen", t: "t3" } }] };
  const next = "the LVLMs work";
  const ops = computeOps(text, next);
  const plan = planReanchors(ops, detectCommentConflicts(ops, ranges), next);
  assert.equal(plan.length, 1);
  assert.ok(/^\p{L}+$/u.test(plan[0].c) && plan[0].c.length > 1, `anchor ${JSON.stringify(plan[0].c)}`);
  assert.equal(next.slice(plan[0].p, plan[0].p + plan[0].c.length), plan[0].c);
});
t("nearestWord prefers the word on the same line", () => {
  assert.deepEqual(nearestWord("abc\n  def ghi", 5), { c: "def", p: 6 });
  assert.equal(nearestWord("", 0), null);
});
t("transformRanges: shifts, grows, collapses + re-anchors after our own push", () => {
  const text = "AA keep BB drop CC";
  const ranges = { comments: [
    { id: "k", op: { p: text.indexOf("keep"), c: "keep", t: "k" } },
    { id: "d", op: { p: text.indexOf("drop"), c: "drop", t: "d" } },
  ] };
  const next = "ZZZZ AA keep BB new CC";
  const ops = computeOps(text, next);
  const plan = planReanchors(ops, detectCommentConflicts(ops, ranges), next);
  const out = transformRanges(ranges, ops, next, plan);
  const byT = Object.fromEntries(out.comments.map((c) => [c.op.t, c.op]));
  assert.equal(next.slice(byT.k.p, byT.k.p + byT.k.c.length), "keep"); // shifted, intact
  assert.equal(byT.k.c, "keep");
  assert.equal(byT.d.c, "new");                                        // re-anchored
  assert.equal(next.slice(byT.d.p, byT.d.p + 3), "new");
  assert.equal(out.comments.length, 2);                                // no duplicates
});

// --- field bug #2: auto-merge must keep the EOF newline ---
t("merge3 keeps the trailing newline on a clean auto-merge", () => {
  const base = "\\begin{document}\nA\nB\n\\end{document}\n";
  const local = "\\begin{document}\nA2\nB\n\\end{document}\n";
  const incoming = "\\begin{document}\nA\nB2\n\\end{document}\n";
  const r = merge3(base, local, incoming);
  assert.equal(r.clean, true);
  assert.equal(r.text, "\\begin{document}\nA2\nB2\n\\end{document}\n");
});
t("merge3 keeps the newline on fast paths, and honours a side that changed it", () => {
  assert.equal(merge3("a\n", "a\n", "b\n").text, "b\n");     // only incoming changed
  assert.equal(merge3("a\n", "b\n", "a\n").text, "b\n");     // only local changed
  assert.equal(merge3("a\nx\n", "a\nx", "b\nx\n").text, "b\nx"); // local dropped the EOF \n on purpose
  assert.equal(merge3("a", "a", "b\n").text, "b\n");         // incoming added it
});

// --- field bug #5: a no-base conflict must be visible to `resolve` ---
await (async () => {
  const { reconcile } = await import("../src/reconcile.js");
  const { listConflicts, resolveAll } = await import("../src/resolve.js");
  const dir = mkdtempSync(path.join(os.tmpdir(), "olphantom-"));
  const sd = path.join(dir, ".overleaf");
  // a doc created during an old watch: never baselined, local blanked by the echo
  writeFileSync(path.join(dir, "new.tex"), "");
  const fig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]);
  writeFileSync(path.join(dir, "fig.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 9, 9]));
  const r = await reconcile({
    mirrorDir: dir, manifest: {}, stateDir: sd,
    entries: [{ name: "new.tex", data: Buffer.from("\\section{Real}\nbody\n") }, { name: "fig.png", data: fig }],
  });
  const cj = await listConflicts(sd);
  t("no-base conflicts land in conflicts.json (kind whole/binary), not the working tree", () => {
    assert.equal(r.result.conflicts.length, 2);
    const byPath = Object.fromEntries(cj.map((c) => [c.path, c]));
    assert.equal(byPath["new.tex"].kind, "whole");
    assert.equal(byPath["new.tex"].emptyLocal, true);
    assert.equal(byPath["fig.png"].kind, "binary");
    assert.equal(existsSync(path.join(dir, "new.tex.overleaf-incoming")), false);
    assert.equal(existsSync(path.join(dir, "fig.png.overleaf-incoming")), false);
    assert.ok(readFileSync(path.join(sd, "CONFLICTS.md"), "utf8").includes("empty"));
  });
  // a later reconcile that only looks at text docs must not erase the binary conflict
  writeFileSync(path.join(dir, "other.tex"), "x\n");
  await reconcile({ mirrorDir: dir, manifest: {}, stateDir: sd, entries: [{ name: "other.tex", data: Buffer.from("x\n") }] });
  const cj2 = await listConflicts(sd);
  t("a partial reconcile keeps conflicts for files it did not process", () => {
    assert.deepEqual(cj2.map((c) => c.path).sort(), ["fig.png", "new.tex"]);
  });
  const res = await resolveAll(sd, dir, "merged"); // binary can't take 'merged'
  t("resolve --merged refuses per file instead of aborting half-way", () => {
    const why = Object.fromEntries(res.failed.map((f) => [f.path, f.reason]));
    assert.match(why["fig.png"], /binary/);
    assert.match(why["new.tex"], /markers still present/); // not hand-merged yet
    assert.deepEqual(res.resolved, []);
  });
  const res2 = await resolveAll(sd, dir, "theirs");
  t("resolve --theirs restores the blanked doc and the binary", () => {
    assert.equal(res2.resolved.length, 2);
    assert.equal(readFileSync(path.join(dir, "new.tex"), "utf8"), "\\section{Real}\nbody\n");
    assert.deepEqual(readFileSync(path.join(dir, "fig.png")), fig);
  });
})();

// --- review #3: encodeRanges widens comment texts like lines — decode them too ---
t("findRanges decodes byte-widened comment anchors (a comment on an em-dash)", () => {
  const widen = (s) => Buffer.from(s, "utf8").toString("latin1");
  const body = [null, [widen("the — end")], 1, [], { comments: [{ op: { p: 4, c: widen("—"), t: "t" } }], changes: [{ op: { i: widen("é"), p: 0 } }] }];
  const r = findRanges(body);
  assert.equal(r.comments[0].op.c, "—");
  assert.equal(r.changes[0].op.i, "é");
  // so deleting just the dash is a FULL collapse -> it gets re-anchored
  const text = "the — end", next = "the  end";
  const ops = computeOps(text, next);
  assert.equal(classifyCommentHits(ops, r).collapsed.length, 1);
});

// --- review #7: a conflict record for a file deleted on Overleaf must clear ---
await (async () => {
  const { reconcile } = await import("../src/reconcile.js");
  const dir = mkdtempSync(path.join(os.tmpdir(), "olstale-"));
  const sd = path.join(dir, ".overleaf");
  mkdirSync(path.join(sd, "conflicts"), { recursive: true });
  writeFileSync(path.join(sd, "conflicts.json"), JSON.stringify([{ path: "gone.png", kind: "binary" }, { path: "kept.png", kind: "binary" }]));
  writeFileSync(path.join(sd, "conflicts", "gone.png.theirs"), "x");
  writeFileSync(path.join(dir, "a.tex"), "a\n");
  await reconcile({ mirrorDir: dir, manifest: {}, stateDir: sd, entries: [{ name: "a.tex", data: Buffer.from("a\n") }], existing: new Set(["a.tex", "kept.png"]) });
  const cj = JSON.parse(readFileSync(path.join(sd, "conflicts.json"), "utf8"));
  t("stale conflict for a file no longer on Overleaf is dropped (others kept)", () => {
    assert.deepEqual(cj.map((c) => c.path), ["kept.png"]);
    assert.equal(existsSync(path.join(sd, "conflicts", "gone.png.theirs")), false);
  });
})();

// --- field bug #3: a partial ranges fetch must not overwrite known comments ---
await (async () => {
  const { buildReport: br, writeReport: wr } = await import("../src/comments.js");
  const prev = [
    { file: "a.tex", line: 1, col: 1, threadId: "t1", quoted: "x", charRange: [0, 1], resolved: false, messages: [{ author: "yj.yu", content: "old", timestamp: null }] },
    { file: "b.tex", line: 3, col: 1, threadId: "t2", quoted: "y", charRange: [9, 10], resolved: false, messages: [{ author: "yj.yu", content: "keep me", timestamp: null }] },
  ];
  const docs = [
    { path: "a.tex", text: "x rest", ranges: { comments: [{ op: { p: 0, c: "x", t: "t1" } }] } },
    { path: "b.tex", text: "whatever", ranges: undefined }, // its joinDoc failed this run
  ];
  const r = br(docs, { t1: { messages: [{ user: { first_name: "Y", last_name: "Yu" }, content: "new" }] } }, { prev, incomplete: ["b.tex"] });
  const noThreads = br(docs, null, { prev, incomplete: ["b.tex"] });
  const dir = mkdtempSync(path.join(os.tmpdir(), "olcm-"));
  await wr(dir, r);
  const meta = JSON.parse(readFileSync(path.join(dir, "comments.meta.json"), "utf8"));
  t("#3 comments of files we couldn't fetch are carried over, and flagged", () => {
    const byT = Object.fromEntries(r.entries.map((e) => [e.threadId, e]));
    assert.equal(r.entries.length, 2);                 // was 1 before: b.tex's thread vanished
    assert.equal(byT.t1.messages[0].content, "new");   // fresh data wins where we have it
    assert.equal(byT.t2.carriedOver, true);
    assert.equal(byT.t2.messages[0].content, "keep me");
    assert.match(r.markdown, /Incomplete/);
    assert.equal(meta.complete, false);
    assert.deepEqual(meta.incompleteFiles, ["b.tex"]);
  });
  t("#3 threads endpoint down: previous messages are kept, not blanked", () => {
    const t1 = noThreads.entries.find((e) => e.threadId === "t1");
    assert.equal(t1.messages[0].content, "old");
    assert.equal(noThreads.threadsOk, false);
  });
})();

// --- field bug #6: `stop` must wait for the watch to exit (and take its browser) ---
await (async () => {
  const { spawn } = await import("node:child_process");
  const { stopDaemon, isAlive } = await import("../src/daemon.js");
  const nap = (ms) => new Promise((r) => setTimeout(r, ms));
  const root = mkdtempSync(path.join(os.tmpdir(), "olstop-"));
  mkdirSync(path.join(root, ".overleaf"));
  const pidf = path.join(root, ".overleaf", "daemon.pid");
  // fake watches: a script named cli.js run as `cli.js watch --project-root <root>`,
  // so `stop` recognises them (it refuses to signal anything that isn't a watch)
  const fake = (name, body) => {
    const d = path.join(root, name);
    mkdirSync(d);
    writeFileSync(path.join(d, "cli.js"), body);
    return (extra = []) => spawn(process.execPath, [path.join(d, "cli.js"), "watch", "--project-root", root, ...extra], { detached: true, stdio: "ignore" });
  };
  // closes slowly after SIGTERM, like a watch shutting Chromium down
  const slow = fake("slow", "process.on('SIGTERM',()=>setTimeout(()=>process.exit(0),900));setInterval(()=>{},1000)")();
  writeFileSync(pidf, JSON.stringify({ pid: slow.pid, startedAt: Date.now() }));
  await nap(300);
  const r1 = await stopDaemon(root);
  t("#6 stop returns only after the watch has exited", () => {
    assert.equal(r1.stopped, true);
    assert.ok(r1.results[0].waitedMs >= 700, `returned after ${r1.results[0].waitedMs}ms`);
    assert.equal(isAlive(slow.pid), false);
    assert.equal(existsSync(pidf), false);
  });
  // ignores SIGTERM and owns a child ("its Chromium"): the whole group goes
  const kidFile = path.join(root, "kid.pid");
  const stuck = fake("stuck",
    "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});" +
    `require('fs').writeFileSync(${JSON.stringify(kidFile)},String(c.pid));process.on('SIGTERM',()=>{});setInterval(()=>{},1000)`)();
  for (let k = 0; k < 50 && !existsSync(kidFile); k++) await nap(50);
  const kid = Number(readFileSync(kidFile, "utf8"));
  writeFileSync(pidf, JSON.stringify({ pid: stuck.pid, startedAt: Date.now() }));
  const r2 = await stopDaemon(root, { graceMs: 600 });
  await nap(200);
  t("#6 a watch that ignores SIGTERM is force-killed together with its child", () => {
    assert.equal(r2.results[0].forced, true);
    assert.equal(isAlive(stuck.pid), false);
    assert.equal(isAlive(kid), false); // no orphaned "Chromium"
  });
  // a stale pid file whose pid now belongs to an unrelated process: hands off
  const bystander = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
  writeFileSync(pidf, JSON.stringify({ pid: bystander.pid, startedAt: Date.now() }));
  await nap(200);
  const r3 = await stopDaemon(root, { graceMs: 300 });
  t("#6 a stale pid file pointing at another process: that process is left alone", () => {
    assert.equal(isAlive(bystander.pid), true);
    assert.match(r3.reason, /stale pid file/);
    assert.equal(existsSync(pidf), false);
  });
  try { process.kill(bystander.pid, "SIGKILL"); } catch { /* */ }
  // nothing recorded alive -> not reported as "stopped"
  writeFileSync(pidf, JSON.stringify({ pid: slow.pid, startedAt: Date.now() })); // long dead
  const r4 = await stopDaemon(root);
  t("#6 a pid file for a dead daemon reports 'already exited', not 'stopped'", () => {
    assert.equal(r4.results.length, 0);
    assert.match(r4.reason, /already exited/);
  });
})();

// --- engine: replay each 11/16-17 field race against a fake Overleaf ---
async function harness({ push = true, server = {}, files = [], skipJoin = [], local = {}, base = {}, opts = {} } = {}) {
  const { createEngine } = await import("../src/engine.js");
  const { writeBaseContent, sha256: h } = await import("../src/reconcile.js");
  const dir = mkdtempSync(path.join(os.tmpdir(), "oleng-"));
  const sd = path.join(dir, ".overleaf");
  mkdirSync(sd, { recursive: true });
  for (const [p, txt] of Object.entries(local)) { mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); writeFileSync(path.join(dir, p), txt); }
  const S = { docs: new Map(), files: new Map(), seq: 1, calls: [], hooks: {} };
  for (const [id, d] of Object.entries(server.docs || {})) S.docs.set(id, { text: d.text, version: d.version ?? 0, ranges: d.ranges || { comments: [] }, path: d.path });
  for (const [id, b] of Object.entries(server.files || {})) S.files.set(id, b);
  const io = {
    joinDoc: async (id) => {
      S.calls.push(["joinDoc", id]);
      if (S.hooks.joinDoc) { const r = await S.hooks.joinDoc(id); if (r !== undefined) return r; }
      const d = S.docs.get(id);
      return d ? { lines: d.text.split("\n"), version: d.version, ranges: d.ranges } : null;
    },
    submitOps: async (id, ops, v) => {
      S.calls.push(["submitOps", id, ops, v]);
      if (S.hooks.beforeApply) await S.hooks.beforeApply(id, ops, v);
      const d = S.docs.get(id);
      const at = d.version; // applied at the CURRENT version (a stale op is transformed)
      d.text = applyOps(d.text, ops.filter((x) => x.i != null || x.d != null));
      d.version++;
      return { version: at };
    },
    createDoc: async (rel) => {
      const id = "doc" + S.seq++;
      S.calls.push(["createDoc", rel, id]);
      S.docs.set(id, { text: "", version: 0, ranges: { comments: [] }, path: rel });
      if (S.hooks.afterCreate) await S.hooks.afterCreate(rel, id);
      return id;
    },
    deleteEntity: async (type, id) => { S.calls.push(["delete", type, id]); S.docs.delete(id); S.files.delete(id); },
    uploadBinary: async (rel, buf) => {
      const id = "file" + S.seq++;
      S.calls.push(["upload", rel, id]);
      S.files.set(id, buf);
      if (S.hooks.duringUpload) await S.hooks.duringUpload(rel, id);
      return { id };
    },
    downloadBinary: async (id) => S.files.get(id) || null,
    fetchThreads: async () => ({}),
  };
  const manifest = {};
  for (const [p, txt] of Object.entries(base)) { const b = Buffer.from(txt); await writeBaseContent(sd, p, b); manifest[p] = h(b); }
  const logs = [];
  const folders = { rootId: "root", map: new Map([["", "root"]]) };
  const engine = createEngine({
    mirrorDir: dir, stateDir: sd, push, log: (m) => logs.push(m), io, manifest, folders,
    opts: { unlinkDelayMs: 30, syncDelayMs: 5, manifestDelayMs: 5, reportDelayMs: 5, catchUpDelayMs: 5, ...opts },
  });
  const rmap = new Map();
  for (const [id, d] of S.docs) if (!skipJoin.includes(id)) rmap.set(id, { lines: d.text.split("\n"), version: d.version, ranges: d.ranges });
  engine.load({
    docs: [...S.docs.entries()].map(([id, d]) => ({ docId: id, path: d.path })), files, rmap,
    diverged: new Set(opts.diverged || []), conflicted: new Set(opts.conflicted || []),
  });
  const abs = (p) => path.join(dir, p);
  return { engine, S, dir, sd, logs, abs, read: (p) => readFileSync(abs(p), "utf8"), submits: () => S.calls.filter((c) => c[0] === "submitOps") };
}

await (async () => {
  // #1a — the reciveNewDoc echo of OUR create arrives mid-create (before the REST
  // call returns, and again while we join the new doc). Old code wrote Overleaf's
  // empty placeholder over the local file, then pushed the blank.
  {
    const H = await harness({ local: { "Tables/main_loco.tex": "\\begin{table}LOCO\\end{table}\n" } });
    H.S.hooks.afterCreate = (rel, id) => H.engine.onTreeNew({ kind: "doc", parentFolderId: "root", id, name: rel });
    H.S.hooks.joinDoc = async (id) => { if (id.startsWith("doc")) await H.engine.onTreeNew({ kind: "doc", parentFolderId: "root", id, name: "Tables/main_loco.tex" }); };
    await H.engine.onLocal({ type: "add", path: H.abs("Tables/main_loco.tex") });
    await H.engine.idle();
    const doc = [...H.S.docs.values()].find((d) => d.path === "Tables/main_loco.tex");
    t("#1a create echo never blanks the new local .tex, and Overleaf gets the content", () => {
      assert.equal(H.read("Tables/main_loco.tex"), "\\begin{table}LOCO\\end{table}\n");
      assert.equal(doc.text, "\\begin{table}LOCO\\end{table}\n");
      assert.ok(!H.logs.some((l) => /OL→local: new doc/.test(l)), H.logs.join("\n"));
    });
  }
  // #1a' — a remote "new doc" for a path that exists locally must never overwrite it
  {
    const H = await harness({ server: { docs: { d9: { path: "notes.tex", text: "", version: 0 } } }, skipJoin: ["d9"], local: { "x.tex": "" } });
    writeFileSync(H.abs("late.tex"), "my local text\n");
    H.S.docs.set("d10", { text: "", version: 0, ranges: { comments: [] }, path: "late.tex" });
    await H.engine.onTreeNew({ kind: "doc", parentFolderId: "root", id: "d10", name: "late.tex" });
    await H.engine.idle();
    t("#1a' remote create of an existing local path keeps (and pushes) the local file", () => {
      assert.equal(H.read("late.tex"), "my local text\n");
      assert.equal(H.S.docs.get("d10").text, "my local text\n");
    });
  }
  // #1b — re-uploading a figure: Overleaf replaces it (delete old id + create new)
  // and broadcasts both BEFORE the upload returns. Old code deleted the local file.
  {
    const oldBytes = Buffer.from("PNG-old"), newBytes = Buffer.from("PNG-new");
    const H = await harness({ server: { files: { f1: oldBytes } }, files: [{ id: "f1", path: "Figures/teaser_v6.pdf" }], local: { "Figures/teaser_v6.pdf": newBytes } });
    H.S.hooks.duringUpload = async (rel, id) => {
      await H.engine.onTreeRemove({ id: "f1" });
      await H.engine.onTreeNew({ kind: "file", parentFolderId: "root", id, name: rel });
    };
    await H.engine.onLocal({ type: "change", path: H.abs("Figures/teaser_v6.pdf"), binary: true });
    await H.engine.idle();
    t("#1b re-uploaded figure stays on disk (the replace's delete echo is ours)", () => {
      assert.ok(existsSync(H.abs("Figures/teaser_v6.pdf")), H.logs.join("\n"));
      assert.deepEqual(readFileSync(H.abs("Figures/teaser_v6.pdf")), newBytes);
    });
    // #1c — one cp fires two change events: upload once
    await H.engine.onLocal({ type: "change", path: H.abs("Figures/teaser_v6.pdf"), binary: true });
    H.engine.onLocal({ type: "change", path: H.abs("Figures/teaser_v6.pdf"), binary: true });
    await H.engine.idle();
    t("#1c duplicate change events for unchanged bytes don't re-upload", () => {
      assert.equal(H.S.calls.filter((c) => c[0] === "upload").length, 1);
    });
  }
  // remote edit arrives WHILE our push is in flight — the server applies theirs
  // first and transforms ours. Old code set d.text to our text (!= Overleaf).
  {
    const H = await harness({
      server: { docs: { d1: { path: "main.tex", text: "AAA\nBBB\n", version: 5 } } },
      local: { "main.tex": "XXX\nBBB\n" }, base: { "main.tex": "AAA\nBBB\n" },
    });
    H.S.hooks.beforeApply = async (id, ops, v) => {
      if (H.S.hooks.fired) return;
      H.S.hooks.fired = true;
      const d = H.S.docs.get(id);
      const remote = [{ i: "CCC\n", p: d.text.length }];
      d.text = applyOps(d.text, remote); d.version++;
      H.engine.onRemoteEdit({ op: remote, version: v }); // broadcast lands mid-push
    };
    await H.engine.onLocal({ type: "change", path: H.abs("main.tex") });
    await H.engine.idle();
    t("remote edit during our push: both land, local == Overleaf afterwards", () => {
      assert.equal(H.S.docs.get("d1").text, "XXX\nBBB\nCCC\n");
      assert.equal(H.read("main.tex"), "XXX\nBBB\nCCC\n");
    });
  }
  // remote edit arrives after you saved but before the watcher noticed:
  // old code wrote Overleaf's text over your unsaved-to-Overleaf edit.
  {
    const H = await harness({
      server: { docs: { d1: { path: "main.tex", text: "AAA\nBBB\n", version: 5 } } },
      local: { "main.tex": "AAA\nBBB\n" }, base: { "main.tex": "AAA\nBBB\n" },
    });
    writeFileSync(H.abs("main.tex"), "AAA\nBBB\nLOCAL\n"); // saved, no watcher event yet
    const d = H.S.docs.get("d1");
    const remote = [{ d: "AAA", p: 0 }, { i: "ZZZ", p: 0 }];
    d.text = applyOps(d.text, remote); d.version++;
    await H.engine.onRemoteEdit({ op: remote, version: 5 });
    await H.engine.idle();
    t("remote edit racing a fresh local save: merged, nothing lost, both sides equal", () => {
      assert.equal(H.read("main.tex"), "ZZZ\nBBB\nLOCAL\n");
      assert.equal(d.text, "ZZZ\nBBB\nLOCAL\n");
    });
  }
  // a doc whose startup joinDoc timed out (ARR26-10/main.tex) was tracked as "":
  // a save would have pushed the WHOLE file as an insert (duplicate content).
  {
    const H = await harness({
      server: { docs: { d1: { path: "ARR26-10/main.tex", text: "long paper\nbody\n", version: 9 } } },
      skipJoin: ["d1"], local: { "ARR26-10/main.tex": "long paper\nbody EDIT\n" }, base: { "ARR26-10/main.tex": "long paper\nbody\n" },
    });
    await H.engine.onLocal({ type: "change", path: H.abs("ARR26-10/main.tex") });
    await H.engine.idle();
    t("doc unknown at startup: loaded first, only the real delta is pushed", () => {
      assert.equal(H.S.docs.get("d1").text, "long paper\nbody EDIT\n");
      const ops = H.submits().flatMap((c) => c[2]);
      assert.ok(!ops.some((x) => x.i && x.i.includes("long paper")), JSON.stringify(ops));
    });
  }
  {
    const H = await harness({
      server: { docs: { d1: { path: "a.tex", text: "orig\n", version: 3 } } },
      skipJoin: ["d1"], local: { "a.tex": "orig edited\n" }, base: { "a.tex": "orig\n" },
    });
    H.S.hooks.joinDoc = async () => null; // still unreachable
    await H.engine.onLocal({ type: "change", path: H.abs("a.tex") });
    await H.engine.idle();
    t("doc still unknown: nothing is pushed against a guessed empty text", () => {
      assert.equal(H.submits().length, 0);
      assert.equal(H.S.docs.get("d1").text, "orig\n");
    });
  }
  // an editor's atomic save (unlink + re-create) is a change, not delete+create
  {
    const H = await harness({
      server: { docs: { d1: { path: "intro.tex", text: "hello\n", version: 1 } } },
      local: { "intro.tex": "hello world\n" }, base: { "intro.tex": "hello\n" },
    });
    const p = H.engine.onLocal({ type: "unlink", path: H.abs("intro.tex") }); // file is back before the delay ends
    await p; await H.engine.idle();
    t("atomic save (unlink+add) pushes an edit — the doc (and its comments) survive", () => {
      assert.ok(!H.S.calls.some((c) => c[0] === "delete"), JSON.stringify(H.S.calls));
      assert.equal(H.S.docs.get("d1").text, "hello world\n");
    });
  }
  // remote delete of a doc you have local edits in: keep the local file
  {
    const H = await harness({ server: { docs: { d1: { path: "w.tex", text: "v1\n", version: 1 } } }, local: { "w.tex": "v1 + unpushed\n" } });
    await H.engine.onTreeRemove({ id: "d1" });
    await H.engine.idle();
    t("remote delete never destroys unpushed local edits", () => {
      assert.equal(H.read("w.tex"), "v1 + unpushed\n");
    });
  }
  // a doc with an unresolved conflict is not pushed over Overleaf's edits
  {
    const H = await harness({
      server: { docs: { d1: { path: "c.tex", text: "theirs\n", version: 2 } } },
      local: { "c.tex": "mine\n" }, opts: { conflicted: ["c.tex"] },
    });
    writeFileSync(path.join(H.sd, "conflicts.json"), JSON.stringify([{ path: "c.tex", kind: "merge" }]));
    await H.engine.onLocal({ type: "change", path: H.abs("c.tex") });
    await H.engine.idle();
    t("unresolved conflict: push is held until `resolve`", () => {
      assert.equal(H.submits().length, 0);
      assert.equal(H.S.docs.get("d1").text, "theirs\n");
    });
  }
  // review #1/#2: a remote edit that CONFLICTS with your local lines must hold the
  // push (it would revert the collaborator) and must not advance the base
  {
    const H = await harness({
      server: { docs: { d1: { path: "m.tex", text: "AAA\nBBB\n", version: 5 } } },
      local: { "m.tex": "AAA\nBBB\n" }, base: { "m.tex": "AAA\nBBB\n" },
    });
    writeFileSync(H.abs("m.tex"), "AAA\nMINE\n"); // your edit, not yet pushed
    const d = H.S.docs.get("d1");
    const remote = [{ d: "BBB", p: 4 }, { i: "THEIRS", p: 4 }];
    d.text = applyOps(d.text, remote); d.version++;
    await H.engine.onRemoteEdit({ op: remote, version: 5 });
    await H.engine.idle();
    await H.engine.onLocal({ type: "change", path: H.abs("m.tex") }); // you save again
    await H.engine.idle();
    const cj = JSON.parse(readFileSync(path.join(H.sd, "conflicts.json"), "utf8"));
    t("live conflict: your file kept, collaborator's edit NOT reverted, conflict recorded", () => {
      assert.equal(H.read("m.tex"), "AAA\nMINE\n");
      assert.equal(d.text, "AAA\nTHEIRS\n");
      assert.equal(H.submits().length, 0);
      assert.deepEqual(cj.map((c) => c.path), ["m.tex"]);
      assert.ok(readFileSync(path.join(H.sd, "conflicts", "m.tex"), "utf8").includes("<<<<<<<"));
    });
    t("live conflict: the base stays at the last agreed text (so `pull`/`resolve` see it)", () => {
      assert.equal(readFileSync(path.join(H.sd, "base", "m.tex"), "utf8"), "AAA\nBBB\n");
    });
  }
  // review #5: a remote delete of a doc we never loaded must still keep local edits
  {
    const H = await harness({
      server: { docs: { d1: { path: "u.tex", text: "v1\n", version: 2 } } },
      skipJoin: ["d1"], local: { "u.tex": "v1 + my edit\n" }, base: { "u.tex": "v1\n" },
    });
    await H.engine.onTreeRemove({ id: "d1" });
    await H.engine.idle();
    t("remote delete of an unloaded doc keeps local edits (compared with the base)", () => {
      assert.equal(H.read("u.tex"), "v1 + my edit\n");
    });
  }
  // our own push must advance the base, so the next startup doesn't see a phantom conflict
  {
    const H = await harness({
      server: { docs: { d1: { path: "b.tex", text: "one\n", version: 1 } } },
      local: { "b.tex": "one two\n" }, base: { "b.tex": "one\n" },
    });
    await H.engine.onLocal({ type: "change", path: H.abs("b.tex") });
    await H.engine.idle();
    t("after a push, base + manifest record the synced text", () => {
      assert.equal(readFileSync(path.join(H.sd, "base", "b.tex"), "utf8"), "one two\n");
      const m = JSON.parse(readFileSync(path.join(H.sd, "manifest.json"), "utf8"));
      assert.equal(m["b.tex"], sha256(Buffer.from("one two\n")));
    });
  }
})();

// --- loop guards ---
t("EditEchoGuard drops our echo once", () => {
  let now = 1000;
  const g = new EditEchoGuard({ ttl: 100, now: () => now });
  const op = [{ i: "x", p: 0 }];
  g.markSubmitted("d", op);
  assert.equal(g.shouldDrop("d", op), true);   // echo dropped
  assert.equal(g.shouldDrop("d", op), false);  // only once
  g.markSubmitted("d", op);
  now += 200;                                   // expired
  assert.equal(g.shouldDrop("d", op), false);
});
t("FsSyncGuard recognises own write", () => {
  const g = new FsSyncGuard();
  g.markWrite("/m/a.tex");
  assert.equal(g.isOwnWrite("/m/a.tex"), true);
  assert.equal(g.isOwnWrite("/m/a.tex"), false);
  assert.equal(g.isOwnWrite("/m/b.tex"), false);
});

// --- config + tree ---
t("parseProjectUrl", () => {
  const r = parseProjectUrl("https://www.overleaf.com/project/0123456789abcdef0123");
  assert.equal(r.deployment, "https://www.overleaf.com");
  assert.equal(r.projectId, "0123456789abcdef0123");
});
t("processProjectStructure BFS", () => {
  const project = { rootFolder: [{
    docs: [{ _id: "d1", name: "main.tex" }],
    fileRefs: [{ _id: "f1", name: "fig.png", hash: "abc" }],
    folders: [{ name: "sections", docs: [{ _id: "d2", name: "intro.tex" }], folders: [], fileRefs: [] }],
  }] };
  const { folders, docs, files } = processProjectStructure(project);
  assert.deepEqual(folders, ["sections"]);
  assert.deepEqual(docs.map((d) => d.path).sort(), ["main.tex", "sections/intro.tex"]);
  assert.equal(files[0].path, "fig.png");
});

// --- zip extraction (content mirror path) ---
t("unzip extracts text + nested deflate entries", () => {
  // fixture: a real zip (m.tex="A\\section{x}\n", d/n.tex="BB\n"), base64.
  const b64 =
    "UEsDBAoAAAAAAPpwxlypTfIWDQAAAA0AAAAFABwAbS50ZXhVVAkAAyerI2onqyNqdXgLAAEE9QEAAAQAAAAAQVxzZWN0aW9ue3h9ClBLAwQKAAAAAAD6cMZcAAAAAAAAAAAAAAAAAgAcAGQvVVQJAAMnqyNqJ6sjanV4CwABBPUBAAAEAAAAAFBLAwQKAAAAAAD6cMZcJUTFrgMAAAADAAAABwAcAGQvbi50ZXhVVAkAAyerI2onqyNqdXgLAAEE9QEAAAQAAAAAQkIKUEsBAh4DCgAAAAAA+nDGXKlN8hYNAAAADQAAAAUAGAAAAAAAAQAAAKSBAAAAAG0udGV4VVQFAAMnqyNqdXgLAAEE9QEAAAQAAAAAUEsBAh4DCgAAAAAA+nDGXAAAAAAAAAAAAAAAAAIAGAAAAAAAAAAQAO1BTAAAAGQvVVQFAAMnqyNqdXgLAAEE9QEAAAQAAAAAUEsBAh4DCgAAAAAA+nDGXCVExa4DAAAAAwAAAAcAGAAAAAAAAQAAAKSBiAAAAGQvbi50ZXhVVAUAAyerI2p1eAsAAQT1AQAABAAAAABQSwUGAAAAAAMAAwDgAAAAzAAAAAAA";
  const entries = stripCommonRoot(unzip(Buffer.from(b64, "base64")));
  const byName = new Map(entries.filter((e) => !e.dir).map((e) => [e.name, e.data.toString("utf8")]));
  assert.equal(byName.get("m.tex"), "A\\section{x}\n");
  assert.equal(byName.get("d/n.tex"), "BB\n");
});
t("unzip throws on non-zip", () => {
  assert.throws(() => unzip(Buffer.from("not a zip at all")), /not a ZIP/);
});

// --- reconcile: pull must never silently overwrite local edits ---
await (async () => {
  const E = (name, s) => ({ name, data: Buffer.from(s) });
  // fresh dir, no baseline -> everything is "created"
  let dir = mkdtempSync(path.join(os.tmpdir(), "olrec-"));
  let r = await reconcile({ mirrorDir: dir, entries: [E("a.tex", "v1"), E("b.tex", "x")], manifest: {} });
  t("reconcile: new files created", () => {
    assert.deepEqual(r.result.created.sort(), ["a.tex", "b.tex"]);
    assert.equal(readFileSync(path.join(dir, "a.tex"), "utf8"), "v1");
  });
  const base = r.manifest;

  // local untouched, remote changed -> fast-forward update
  r = await reconcile({ mirrorDir: dir, entries: [E("a.tex", "v2"), E("b.tex", "x")], manifest: base });
  t("reconcile: untouched local fast-forwards", () => {
    assert.deepEqual(r.result.updated, ["a.tex"]);
    assert.equal(readFileSync(path.join(dir, "a.tex"), "utf8"), "v2");
  });

  // local edited, remote unchanged -> KEEP local (no clobber)
  dir = mkdtempSync(path.join(os.tmpdir(), "olrec-"));
  writeFileSync(path.join(dir, "a.tex"), "BASE");
  const m = { "a.tex": sha256(Buffer.from("BASE")) };
  writeFileSync(path.join(dir, "a.tex"), "MY LOCAL EDIT"); // user edits after baseline
  r = await reconcile({ mirrorDir: dir, entries: [E("a.tex", "BASE")], manifest: m });
  t("reconcile: local edit kept when remote unchanged", () => {
    assert.deepEqual(r.result.kept, ["a.tex"]);
    assert.equal(readFileSync(path.join(dir, "a.tex"), "utf8"), "MY LOCAL EDIT");
  });

  // local edited AND remote changed -> conflict, local kept, incoming stashed
  r = await reconcile({ mirrorDir: dir, entries: [E("a.tex", "REMOTE NEW")], manifest: m });
  t("reconcile: both-changed -> conflict, local preserved, sidecar written", () => {
    assert.equal(r.result.conflicts.length, 1);
    assert.equal(readFileSync(path.join(dir, "a.tex"), "utf8"), "MY LOCAL EDIT");
    assert.equal(readFileSync(path.join(dir, "a.tex.overleaf-incoming"), "utf8"), "REMOTE NEW");
  });

  // --force overwrites regardless
  r = await reconcile({ mirrorDir: dir, entries: [E("a.tex", "FORCED")], manifest: m, force: true });
  t("reconcile: --force clobbers local", () => {
    assert.equal(readFileSync(path.join(dir, "a.tex"), "utf8"), "FORCED");
  });
})();

// --- ensureParentFolder: a bulk add must not double-create a shared new folder ---
// Regression for the soak finding: dropping a whole project in fires many
// concurrent watcher events; several files share a brand-new folder. The naive
// version had each POST createFolder, so all-but-one got a fatal HTTP 400.
await (async () => {
  let folderPosts = 0;
  const created = new Map(); // (parentId/name) -> id, mimics Overleaf's uniqueness
  const fakePage = {
    // stands in for api()'s page.evaluate -> returns {ok,status,data}
    evaluate: async (_fn, arg) => {
      if (arg.method === "POST" && arg.path.endsWith("/folder")) {
        folderPosts++;
        const key = `${arg.body.parent_folder_id}/${arg.body.name}`;
        if (created.has(key)) return { ok: false, status: 400, data: { message: "exists" } };
        const id = "F" + created.size;
        created.set(key, id);
        return { ok: true, status: 200, data: { _id: id } };
      }
      return { ok: true, status: 200, data: {} };
    },
  };
  const folders = { rootId: "root", map: new Map([["", "root"]]) };
  const files = ["sections/a.tex", "sections/b.tex", "sections/c.tex", "sections/d.tex", "sections/e.tex"];
  const ids = await Promise.all(files.map((f) => ensureParentFolder(fakePage, "B", "P", "C", f, folders)));
  t("ensureParentFolder dedupes concurrent bulk-add (no createFolder 400 storm)", () => {
    assert.equal(new Set(ids).size, 1, "all files resolve to the same folder id");
    assert.equal(folderPosts, 1, "the shared folder is created exactly once");
    assert.equal(folders.map.get("sections"), ids[0]);
  });

  // nested shared folder: figures/experiments/* — both levels created once
  folderPosts = 0; created.clear();
  const folders2 = { rootId: "root", map: new Map([["", "root"]]) };
  const nested = ["figures/experiments/x.pdf", "figures/experiments/y.png", "figures/teaser.jpg"];
  await Promise.all(nested.map((f) => ensureParentFolder(fakePage, "B", "P", "C", f, folders2)));
  t("ensureParentFolder creates each nested folder once under concurrency", () => {
    assert.equal(folderPosts, 2, "figures + figures/experiments, one POST each");
    assert.ok(folders2.map.get("figures"));
    assert.ok(folders2.map.get("figures/experiments"));
  });
})();

// --- daemon discovery: identify our own watch processes from a ps command line ---
t("parseDaemonCommand: a leafsync watch daemon (project-root last)", () => {
  const cmd = "/usr/bin/node /Users/x/leafsync/src/cli.js watch --push --project-root /Users/x/paper";
  const d = parseDaemonCommand(cmd);
  assert.equal(d.projectRoot, "/Users/x/paper");
  assert.equal(d.push, true);
  assert.equal(d.interval, null);
});
t("parseDaemonCommand: interval + project-root followed by another flag", () => {
  const cmd = "node /opt/leafsync/src/cli.js watch --interval 120 --project-root /home/u/my paper --mirror sub";
  const d = parseDaemonCommand(cmd);
  assert.equal(d.projectRoot, "/home/u/my paper"); // tolerate spaces, stop at --mirror
  assert.equal(d.interval, 120);
  assert.equal(d.push, false);
});
t("parseDaemonCommand: read-only daemon (no --push)", () => {
  const d = parseDaemonCommand("node /a/src/cli.js watch --project-root /p");
  assert.equal(d.push, false);
  assert.equal(d.projectRoot, "/p");
});
t("parseDaemonCommand: ignores non-watch and non-cli processes", () => {
  assert.equal(parseDaemonCommand("node /a/src/cli.js stop --ls"), null); // not watch
  assert.equal(parseDaemonCommand("node /a/src/cli.js pull --project-root /p"), null);
  assert.equal(parseDaemonCommand("/Applications/Foo.app watch --project-root /p"), null); // not cli.js
  assert.equal(parseDaemonCommand("node /a/src/cli.js watch"), null); // no project-root
  assert.equal(parseDaemonCommand(""), null);
});

// --- remote-edit decode: the three otUpdateApplied / applyOtUpdate shapes ---
t("decodeApplyOtUpdate: client send [docId, {op,v}]", () => {
  const d = decodeApplyOtUpdate(["doc1", { op: [{ i: "x", p: 2 }], v: 7 }]);
  assert.equal(d.docId, "doc1");
  assert.equal(d.version, 7);
  assert.equal(d.op[0].i, "x");
});
t("decodeApplyOtUpdate: server broadcast [{op,v,meta}] (remote edit, NO doc id)", () => {
  // verified live shape — routing must fall back to version, docId is undefined
  const d = decodeApplyOtUpdate([{ op: [{ i: "ZZ", p: 0 }], v: 10, meta: { source: "P.x", user_id: "u" } }]);
  assert.equal(d.docId, undefined);
  assert.equal(d.version, 10);
  assert.deepEqual(d.op, [{ i: "ZZ", p: 0 }]);
  assert.equal(d.meta.source, "P.x");
});
t("decodeApplyOtUpdate: sender ack [{v}] decodes to an empty op (ignored upstream)", () => {
  const d = decodeApplyOtUpdate([{ v: 11 }]);
  assert.equal(d.version, 11);
  assert.deepEqual(d.op, []);
});

// --- opApplies: which doc does a doc-id-less op belong to? ---
t("opApplies: clean insert/delete vs out-of-range / mismatched delete", () => {
  assert.equal(opApplies("hello", [{ i: "X", p: 5 }]), true); // insert at end ok
  assert.equal(opApplies("hello", [{ i: "X", p: 99 }]), false); // OOB
  assert.equal(opApplies("hello", [{ d: "lo", p: 3 }]), true); // matches "lo"
  assert.equal(opApplies("hello", [{ d: "XX", p: 0 }]), false); // text isn't "XX"
  assert.equal(opApplies("ab", [{ i: "Z", p: 0 }, { d: "a", p: 1 }]), true); // sequential
});

// --- echo guard: drop our own edit by op signature alone (broadcast omits docId) ---
t("EditEchoGuard.shouldDropByOp drops our submitted op without a docId", () => {
  const g = new EditEchoGuard({ now: () => 1000 });
  g.markSubmitted("docA", [{ i: "hi", p: 0 }]);
  assert.equal(g.shouldDropByOp([{ i: "hi", p: 0 }]), true); // first time -> drop
  assert.equal(g.shouldDropByOp([{ i: "hi", p: 0 }]), false); // consumed
  assert.equal(g.shouldDropByOp([{ i: "other", p: 0 }]), false);
});

// --- merge3: git-style 3-way line merge ---
const J = (s) => s.join("\n");
t("merge3: only local changed -> take local, clean", () => {
  const r = merge3(J(["a", "b", "c"]), J(["a", "X", "c"]), J(["a", "b", "c"]));
  assert.equal(r.clean, true);
  assert.equal(r.text, J(["a", "X", "c"]));
});
t("merge3: only incoming changed -> take incoming, clean", () => {
  const r = merge3(J(["a", "b", "c"]), J(["a", "b", "c"]), J(["a", "Y", "c"]));
  assert.equal(r.clean, true);
  assert.equal(r.text, J(["a", "Y", "c"]));
});
t("merge3: non-overlapping edits auto-merge cleanly", () => {
  // local edits line 1, incoming edits line 3 — both should land
  const r = merge3(J(["a", "b", "c"]), J(["A", "b", "c"]), J(["a", "b", "C"]));
  assert.equal(r.clean, true);
  assert.equal(r.text, J(["A", "b", "C"]));
});
t("merge3: same region changed differently -> conflict markers", () => {
  const r = merge3(J(["a", "b", "c"]), J(["a", "X", "c"]), J(["a", "Y", "c"]));
  assert.equal(r.clean, false);
  assert.equal(r.conflicts.length, 1);
  assert.deepEqual(r.conflicts[0], { local: ["X"], incoming: ["Y"] });
  assert.ok(r.text.includes(MARK_START) && r.text.includes(MARK_MID) && r.text.includes(MARK_END));
  // local side appears before the divider, incoming after
  assert.ok(r.text.indexOf("X") < r.text.indexOf(MARK_MID));
  assert.ok(r.text.indexOf("Y") > r.text.indexOf(MARK_MID));
});
t("merge3: identical change on both sides -> clean (no conflict)", () => {
  const r = merge3(J(["a", "b"]), J(["a", "Z"]), J(["a", "Z"]));
  assert.equal(r.clean, true);
  assert.equal(r.text, J(["a", "Z"]));
});
t("merge3: trailing-newline-only difference is not a conflict", () => {
  const r = merge3("a\nb", "a\nb\n", "a\nb");
  assert.equal(r.clean, true);
});

// --- reconcile 3-way (base shadow) + resolve + stash (full git-like flow) ---
await (async () => {
  const { reconcile } = await import("../src/reconcile.js");
  const { listConflicts, resolveAll, stashSave, stashPop } = await import("../src/resolve.js");
  const E = (name, s) => ({ name, data: Buffer.from(s) });
  const mk = () => mkdtempSync(path.join(os.tmpdir(), "olm-"));
  // establish a baseline so .overleaf/base + manifest exist
  const setup = async (baseText) => {
    const dir = mk(); const sd = path.join(dir, ".overleaf");
    const r = await reconcile({ mirrorDir: dir, entries: [E("f.tex", baseText)], manifest: {}, stateDir: sd });
    return { dir, sd, manifest: r.manifest };
  };

  // auto-merge: local edits one line, Overleaf another -> both land, clean
  {
    const { dir, sd, manifest } = await setup("L1\nL2\nL3");
    writeFileSync(path.join(dir, "f.tex"), "L1\nLOCAL\nL3");
    const r = await reconcile({ mirrorDir: dir, entries: [E("f.tex", "OL1\nL2\nL3")], manifest, stateDir: sd });
    t("reconcile: 3-way auto-merge of non-overlapping edits", () => {
      assert.deepEqual(r.result.merged, ["f.tex"]);
      assert.equal(readFileSync(path.join(dir, "f.tex"), "utf8"), "OL1\nLOCAL\nL3");
    });
  }

  // true conflict: both edit the SAME line differently
  {
    const { dir, sd, manifest } = await setup("L1\nL2\nL3");
    writeFileSync(path.join(dir, "f.tex"), "L1\nMINE\nL3");
    const r = await reconcile({ mirrorDir: dir, entries: [E("f.tex", "L1\nTHEIRS\nL3")], manifest, stateDir: sd });
    const cj = await listConflicts(sd);
    const markered = readFileSync(path.join(sd, "conflicts", "f.tex"), "utf8");
    const theirs = readFileSync(path.join(sd, "conflicts", "f.tex.theirs"), "utf8");
    t("reconcile: true conflict keeps local live + writes markered sidecar + conflicts.json", () => {
      assert.equal(r.result.conflicts.length, 1);
      assert.equal(readFileSync(path.join(dir, "f.tex"), "utf8"), "L1\nMINE\nL3"); // live keeps YOURS
      assert.deepEqual(cj.map((c) => c.path), ["f.tex"]);
      assert.ok(markered.includes("MINE") && markered.includes("THEIRS") && markered.includes("<<<<<<<"));
      assert.equal(theirs, "L1\nTHEIRS\nL3");
    });
    // resolve --theirs clears it
    const res = await resolveAll(sd, dir, "theirs");
    const after = await listConflicts(sd);
    t("resolve --theirs takes Overleaf's version and clears the conflict", () => {
      assert.deepEqual(res.resolved, ["f.tex"]);
      assert.equal(readFileSync(path.join(dir, "f.tex"), "utf8"), "L1\nTHEIRS\nL3");
      assert.equal(after.length, 0);
    });
  }

  // stash: save local, revert to base, then pop merges onto a (changed) pull
  {
    const { dir, sd, manifest } = await setup("B1\nB2\nB3");
    writeFileSync(path.join(dir, "f.tex"), "B1\nMINE\nB3");
    const saved = await stashSave(sd, dir, manifest);
    const reverted = readFileSync(path.join(dir, "f.tex"), "utf8");
    writeFileSync(path.join(dir, "f.tex"), "OL1\nB2\nB3"); // simulate a pull that changed another line
    const pop = await stashPop(sd, dir);
    t("stash + pop: shelves local, reverts to base, re-applies via 3-way merge", () => {
      assert.deepEqual(saved, ["f.tex"]);
      assert.equal(reverted, "B1\nB2\nB3"); // reverted to base after stash
      assert.deepEqual(pop.popped, ["f.tex"]);
      assert.equal(readFileSync(path.join(dir, "f.tex"), "utf8"), "OL1\nMINE\nB3"); // both changes
    });
  }
})();

// --- .overleafignore matching ---
t("compileIgnore: glob, dir, anchor, segment patterns", () => {
  const ig = compileIgnore("# build junk\n*.aux\nbuild/\n/main.pdf\nfigures/*.png\n");
  assert.equal(ig("paper.aux"), true);          // *.aux at root
  assert.equal(ig("sec/paper.aux"), true);      // *.aux at any depth
  assert.equal(ig("build/x.tex"), true);        // directory pattern
  assert.equal(ig("rebuild/x.tex"), false);     // word boundary, not 'build'
  assert.equal(ig("main.pdf"), true);           // anchored to root
  assert.equal(ig("sub/main.pdf"), false);      // anchored -> not nested
  assert.equal(ig("figures/a.png"), true);
  assert.equal(ig("figures/sub/a.png"), false); // * does not cross '/'
  assert.equal(ig("main.tex"), false);
});
t("compileIgnore: '!' negation (last match wins)", () => {
  const ig = compileIgnore("*.tex\n!keep.tex");
  assert.equal(ig("a.tex"), true);
  assert.equal(ig("keep.tex"), false);
});

// --- pull --dry-run: classify without touching disk ---
await (async () => {
  const { reconcile } = await import("../src/reconcile.js");
  const dir = mkdtempSync(path.join(os.tmpdir(), "oldry-"));
  const sd = path.join(dir, ".overleaf");
  const r = await reconcile({ mirrorDir: dir, entries: [{ name: "new.tex", data: Buffer.from("hi") }], manifest: {}, stateDir: sd, dryRun: true });
  t("reconcile --dry-run classifies but writes nothing", () => {
    assert.deepEqual(r.result.created, ["new.tex"]);
    assert.equal(existsSync(path.join(dir, "new.tex")), false);   // file NOT written
    assert.equal(existsSync(path.join(sd, "base", "new.tex")), false); // base NOT written
  });
})();

// --- unifiedDiff + review classification ---
t("unifiedDiff: hunk with -/+ and a valid @@ header", () => {
  const d = unifiedDiff("a\nb\nc\nd\ne", "a\nb\nX\nd\ne", { aLabel: "old", bLabel: "new" });
  assert.ok(d.includes("--- old") && d.includes("+++ new"));
  assert.ok(d.includes("-c") && d.includes("+X"));
  assert.ok(/@@ -\d+,\d+ \+\d+,\d+ @@/.test(d));
  assert.ok(d.includes(" b") && d.includes(" d")); // context kept
});
t("unifiedDiff: identical -> empty", () => {
  assert.equal(unifiedDiff("a\nb", "a\nb"), "");
});
t("reviewStatus: outgoing / incoming / conflict / insync / differs", () => {
  assert.equal(reviewStatus("base", "MINE", "base"), "outgoing");
  assert.equal(reviewStatus("base", "base", "THEIRS"), "incoming");
  assert.equal(reviewStatus("base", "MINE", "THEIRS"), "conflict");
  assert.equal(reviewStatus("base", "same", "same"), "insync");
  assert.equal(reviewStatus(null, "x", "y"), "differs");
});
t("renderReview: groups + shows outgoing diff (+ = what you'd push)", () => {
  const r = renderReview([
    { path: "a.tex", base: "L1\nL2", local: "L1\nMINE", overleaf: "L1\nL2" }, // outgoing
    { path: "b.tex", base: "L1\nL2", local: "L1\nL2", overleaf: "L1\nTHEIRS" }, // incoming
    { path: "c.tex", base: "x", local: "x", overleaf: "x" }, // insync
  ]);
  assert.ok(r.includes("1 outgoing, 1 incoming, 0 conflict, 1 in sync"));
  assert.ok(r.includes("OUTGOING") && r.includes("a.tex") && r.includes("+MINE"));
  assert.ok(r.includes("INCOMING") && r.includes("+THEIRS"));
});

console.log(`\n${pass} tests passed.`);
