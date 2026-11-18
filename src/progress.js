// progress.js — heartbeat + watchdog for one-shot commands (pull / comments / review).
//
// Field bug: `pull --dry-run` sat silent for 8+ minutes. Every network wait now
// has its own timeout, but as a backstop: if nothing has been logged for a
// while, say what step we're on; and past a hard ceiling, exit cleanly with that
// step instead of hanging forever.

let last = { msg: "starting", at: Date.now() };
const started = Date.now();
const aborters = [];

/** Record the current step (call from the command's log function). */
export function step(msg) {
  last = { msg: String(msg), at: Date.now() };
}

/** Register cleanup to run if the watchdog fires (e.g. close the browser). */
export function onAbort(fn) {
  aborters.push(fn);
}

/** Every `everyMs` of silence, print "still working … last step: X" to stderr. */
export function startHeartbeat({ everyMs = 30_000, label = "leafsync" } = {}) {
  const t = setInterval(() => {
    if (Date.now() - last.at < everyMs) return;
    const secs = Math.round((Date.now() - started) / 1000);
    process.stderr.write(`${label}: still working (${secs}s) — last step: ${last.msg}\n`);
  }, everyMs);
  t.unref();
  return () => clearInterval(t);
}

/** After `seconds`, report the stuck step, run cleanup, and exit 124. */
export function startWatchdog(seconds, { label = "leafsync" } = {}) {
  if (!seconds || !(seconds > 0)) return () => {};
  const t = setTimeout(async () => {
    process.stderr.write(
      `${label}: gave up after ${seconds}s — stuck at: ${last.msg}\n` +
        `  re-run with --verbose; if it repeats, the session may have expired (re-run \`link\`).\n`
    );
    await Promise.race([
      Promise.allSettled(aborters.map((f) => Promise.resolve().then(f))),
      new Promise((r) => setTimeout(r, 5000)),
    ]);
    process.exit(124);
  }, seconds * 1000);
  t.unref();
  return () => clearTimeout(t);
}
