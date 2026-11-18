// daemon.js — sync-mode lifecycle for `watch` (plan: "Sync modes & scheduling").
//
//   foreground (default)        : runs in this process; dies with the CC session
//   --background                : re-spawn detached; survives session end
//   --background --interval N   : detached + periodic polling (lower overhead)
//
// A per-project PID lock (.overleaf/daemon.pid) prevents two daemons driving the
// same project and double-applying edits.

import { spawn, execFileSync } from "node:child_process";
import path from "node:path";
import { writeFile, readFile, rm } from "node:fs/promises";
import { existsSync, openSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { statePath } from "./config.js";

export function pidFile(projectRoot) {
  return statePath(projectRoot, "daemon.pid");
}

export async function readDaemon(projectRoot) {
  const p = pidFile(projectRoot);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(await readFile(p, "utf8"));
  } catch {
    return null;
  }
}

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Re-spawn this CLI detached in foreground mode, recording the child PID. */
export async function spawnBackground(projectRoot, cliPath, argv) {
  const existing = await readDaemon(projectRoot);
  if (existing && isAlive(existing.pid)) {
    throw new Error(`a watch daemon is already running (pid ${existing.pid}); run \`stop\` first.`);
  }
  const logPath = statePath(projectRoot, "daemon.log");
  const out = openSync(logPath, "w"); // fresh log per daemon start (then appends)
  // Strip --background so the child runs the actual foreground loop.
  const childArgs = argv.filter((a) => a !== "--background");
  const child = spawn(process.execPath, [cliPath, ...childArgs], {
    detached: true,
    stdio: ["ignore", out, out],
  });
  child.unref();
  await writeFile(
    pidFile(projectRoot),
    JSON.stringify({ pid: child.pid, startedAt: Date.now(), argv: childArgs }, null, 2),
    "utf8"
  );
  return child.pid;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll until `pid` is gone (true) or `ms` elapses (false). */
export async function waitForExit(pid, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!isAlive(pid)) return true;
    await sleep(100);
  }
  return !isAlive(pid);
}

/**
 * Stop a watch process and WAIT for it: SIGTERM (it closes its Chromium and
 * releases its lock), then — if it hasn't exited within `graceMs` — SIGKILL its
 * whole process group (a --background daemon leads its own group, so this takes
 * the browser with it). Field bug: `stop` used to signal and return at once, so
 * the process (and sometimes a zombie) outlived the command.
 */
export async function terminate(pid, { graceMs = 15000, killMs = 3000 } = {}) {
  const t0 = Date.now();
  if (!isAlive(pid)) return { stopped: true, forced: false, waitedMs: 0 };
  try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
  if (await waitForExit(pid, graceMs)) return { stopped: true, forced: false, waitedMs: Date.now() - t0 };
  try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* */ } }
  const ok = await waitForExit(pid, killMs);
  return { stopped: ok, forced: true, waitedMs: Date.now() - t0 };
}

/**
 * Stop every watch driving `projectRoot`: the one in the pid file, plus any
 * stray `cli.js watch` for the same folder that lost its pid file. The pid file
 * is removed only once nothing is left alive.
 * Returns { stopped, results:[{pid, stopped, forced, waitedMs, stray?}] } or
 * { stopped:false, reason } when there was nothing to stop.
 */
/** Is `pid` running a leafsync `watch`? (a stale pid file may point at a reused pid) */
export function looksLikeWatch(pid) {
  try {
    const args = execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return /\bcli\.js\b/.test(args) && /\bwatch\b/.test(args);
  } catch {
    return false;
  }
}

export async function stopDaemon(projectRoot, opts = {}) {
  const results = [];
  const d = await readDaemon(projectRoot);
  let reason = d ? "recorded daemon already exited" : "no daemon recorded";
  if (d && d.pid && d.pid !== process.pid && isAlive(d.pid)) {
    // Never signal (let alone group-kill) a pid that isn't actually our watch.
    if (looksLikeWatch(d.pid)) results.push({ pid: d.pid, ...(await terminate(d.pid, opts)) });
    else reason = `stale pid file (pid ${d.pid} now belongs to another process — left alone)`;
  }
  try {
    const { discoverDaemons } = await import("./daemons.js"); // lazy: avoids a load-time import cycle
    const { daemons } = await discoverDaemons();
    for (const x of daemons) {
      if (x.pid === process.pid || results.some((r) => r.pid === x.pid)) continue;
      if (path.resolve(x.projectRoot) !== path.resolve(projectRoot)) continue;
      results.push({ pid: x.pid, stray: true, ...(await terminate(x.pid, opts)) });
    }
  } catch { /* process scan is best-effort */ }
  const alive = results.filter((r) => !r.stopped);
  if (!alive.length) await rm(pidFile(projectRoot), { force: true });
  if (!results.length) return { stopped: false, reason, results };
  return { stopped: alive.length === 0, results };
}

export async function clearLock(projectRoot) {
  await rm(pidFile(projectRoot), { force: true });
}

/**
 * Single-instance lock for the process that actually runs the watch loop
 * (foreground OR the detached child). Refuses if a DIFFERENT live watch holds it.
 * Returns a release() that removes the lock (sync-safe for exit handlers).
 */
export function acquireLock(projectRoot, info = {}) {
  const p = pidFile(projectRoot);
  if (existsSync(p)) {
    let prev = null;
    try { prev = JSON.parse(readFileSync(p, "utf8")); } catch { /* stale/corrupt */ }
    if (prev && prev.pid && prev.pid !== process.pid && isAlive(prev.pid)) {
      throw new Error(`a watch is already running (pid ${prev.pid}); run \`overleaf-sync stop\` first.`);
    }
  }
  const startedAt = info.startedAt || Date.now();
  writeFileSync(p, JSON.stringify({ pid: process.pid, startedAt, ...info }, null, 2), "utf8");
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try { rmSync(p, { force: true }); } catch { /* ignore */ }
  };
}
