---
name: overleaf-sync
description: Link a local folder to a live Overleaf project and (1) mirror it locally, (2) surface Overleaf reviewer comments + tracked changes as a local sidecar report (.overleaf/COMMENTS.md), and (3) optionally keep the two in sync. Drives a real Chromium via Playwright as the authenticated session host (no browser extension, no passwords). Use when the user invokes /leafsync:overleaf-sync or asks to "sync with Overleaf", "see Overleaf comments locally", "pull my Overleaf project", or "link this folder to Overleaf". Opt-in dependencies (Node + Playwright); write-back is still experimental; review Overleaf's Terms of Service before use.
argument-hint: "link <project-url> | pull | comments | watch [--background --interval N] | status | stop | unlink"
allowed-tools: Bash Read AskUserQuestion Glob
---

# Overleaf ⇄ local sync (EXPERIMENTAL)

This is an **experimental** feature that connects a local folder to a live
Overleaf project. Its headline use is **seeing Overleaf reviewer comments locally**
while you edit in Claude Code — comments live in Overleaf's OT/ranges layer, so
Git and local tooling normally can't see them. It works by running Overleaf's own
web app inside a Playwright-controlled Chromium that holds your authenticated
session, and reading the project's own WebSocket traffic (no browser extension).

> ⚠️ **Before using.** This drives an automated browser against your live Overleaf
> account. Review Overleaf's Terms of Service first, especially for
> institutional/paid accounts. Default to the visible (`--headful`) browser if you
> want to watch what it does. Your session cookies are stored under `.overleaf/`
> (gitignored, `chmod 600`) — treat that folder as a secret.

## One-time setup (opt-in dependencies)

leafsync needs Node ≥18 + Playwright + a Chromium download. One command does it all:

```bash
cd "${CLAUDE_PLUGIN_ROOT}"
./setup.sh                         # node check + npm install + chromium (~150 MB, one time)
```

(Equivalently: `npm run setup`.) Check Node is present first (`node --version`,
needs ≥18). If the user hasn't run setup, the live commands print the exact setup
line — surface it and stop.

## Commands

Dispatch everything to the bundled CLI (resolve via `${CLAUDE_PLUGIN_ROOT}`; run in
the user's project directory so `.overleaf/` and the mirror land there):

```bash
CLI="${CLAUDE_PLUGIN_ROOT}/src/cli.js"
node "$CLI" <command> [options] --project-root "$(pwd)"
```

| Command | What it does |
| --- | --- |
| `link <project-url>` | Opens a **headful** browser to log in once; saves the session + records the project. Ask the user for their `https://www.overleaf.com/project/<id>` URL. |
| `pull [--force] [--dry-run]` | Mirrors the Overleaf project to the local folder **and** writes the comment report. Read-only toward Overleaf. **Safe, git-style 3-way merge:** against a shadow base (`.overleaf/base/`, the last-synced Overleaf content) it auto-merges edits that don't overlap, keeps untouched files fast-forwarding, and on a true overlap **keeps your local file live** (so it still compiles) while writing git-style conflict markers to `.overleaf/conflicts/<file>` + a summary in `.overleaf/CONFLICTS.md`. Files with no merge base yet and binaries are recorded the same way (in `conflicts.json`, so `resolve` sees them — nothing is written into your working tree any more; older `<file>.overleaf-incoming` sidecars are still honoured by `resolve` and removed). The EOF newline is merged like any other change, never dropped. `--force` takes Overleaf's version wholesale (discards local). **`--dry-run` previews** the create/fast-forward/auto-merge/keep/conflict plan and writes nothing. |
| `resolve [--ours\|--theirs\|--merged]` | Resolve merge conflicts. **No flag → interactive**, per file: `(o)urs` keeps your version, `(t)heirs` takes Overleaf's, `(e)dit` opens the marked-up file in `$EDITOR` to hand-merge. A flag resolves **all** conflicts the same way (works when piped). Reads `.overleaf/conflicts.json`. |
| `stash` / `stash pop` | `stash` shelves your local changes and reverts the files to base so you can `pull` cleanly; `stash pop` re-applies them on top via a 3-way merge (conflicts handled as above). Like `git stash`. |
| `review [path] [--stat]` | **Read-only `git diff`-style preview** of local vs Overleaf *right now*, grouped **outgoing** (your edits that would push), **incoming** (Overleaf changes you'd pull), and **conflict** (both sides). Unified diffs (`--- overleaf` / `+++ local`); `--stat` shows just filenames; `[path]` reviews one file. Fetches Overleaf content over the socket (no ZIP), writes nothing. Run it before `watch --push` to see exactly what you'd send. |
| `comments` | Refreshes just the comment report (`.overleaf/COMMENTS.md` + `comments.json`). If some docs' comment ranges can't be fetched, their previous comments are **carried over** (never silently dropped), `COMMENTS.md` says so at the top, and `.overleaf/comments.meta.json` has `"complete": false` + the file list — check it before comparing thread counts. |
| `watch [--push] [--background] [--interval N] [--headful]` | Live sync (loop-guarded). **OL→local is on and solid.** **local→Overleaf write-back is opt-in via `--push`** — validated end-to-end on a throwaway project (clean single-op append, correct version tracking, no loop) but still **experimental** on real projects; default is read-only. In live mode the base text comes from `joinDoc` (not the ZIP) and is reconciled against the manifest, so a diverged local file is flagged and OL→local is paused for it until a save pushes it. See **Sync modes**. |
| `status` / `stop` | Background-daemon state for this project / stop it. `stop` **waits until the process has exited** (SIGTERM, then a group kill that takes its Chromium if it hangs), and also stops stray `watch` processes for the same folder that lost their pid file. |
| `stop --ls` | List **all** running leafsync watch daemons on the machine (every project), with each one's pid, uptime, push-vs-read-only, project id/URL, and folder. Use this to find orphans left by crashed sessions. |
| `stop --rm <pid> [<pid> …]` | Gracefully stop the chosen daemon(s) by pid (`--rm all` stops every one). SIGTERM first so each closes its Chromium + releases its lock, SIGKILL fallback, and clears the stale pid file. Only ever acts on processes confirmed to be leafsync daemons. |
| `unlink` | Forget the saved session + config for this project. |

After `pull`/`comments`, **Read `.overleaf/COMMENTS.md`** and present the open
comments to the user, grouped by file, each as `file.tex:line` with the quoted span
and the thread — then offer to act on them (e.g. add the requested citation).

**`.overleafignore`** (optional, at the mirror root): gitignore-style patterns for
files to keep OUT of the sync in both directions (not pulled, not pushed, not
mirrored). Good for LaTeX build junk — e.g. `*.aux`, `*.log`, `*.synctex.gz`,
`build/`, or local-only notes. Supports `*`/`**`/`?`/`[...]`, `/`-anchoring,
trailing-`/` directories, and `!` negation.

## Sync modes (`watch`)

- **Foreground (default)** — runs in this session; stops when Claude Code closes.
- **`--background`** — detaches and keeps syncing after the session ends (until
  `stop`). Records a PID in `.overleaf/daemon.pid`, logs to `.overleaf/daemon.log`.
- **`--background --interval N`** — periodic polling every `N` seconds instead of a
  hot live socket: lower steady overhead, at the cost of up to `N` seconds of drift.

Explain the trade-off when the user asks to run in the background: live = minimal
divergence at constant cost; interval = cheaper but a small drift window; foreground
= nothing left running afterward. Only one daemon per project (PID lock).

## Current implementation status (phased)

- **Active now:** `link`, `pull`, `comments`, and the **OL→local** direction of
  `watch` — remote content edits applied to the mirror, **plus full tree changes**:
  docs and **folders** created / renamed / deleted / moved on Overleaf (a folder
  rename/move relabels its whole subtree locally), and **binary files** (figures)
  created/deleted on Overleaf are mirrored locally (downloaded via
  `/project/{id}/file/{id}`), all fs-guarded so they don't loop back. `watch`
  defaults to read-only.
- **Active with `--push` (experimental, validated end-to-end on a throwaway
  project):** **local→Overleaf write-back** — content edits as minimal OT ops,
  **file create/delete** (`POST /project/{id}/doc`, `DELETE …`, nested folders
  auto-created via `POST …/folder`), **binary upload/delete** (figures, via
  `POST …/upload` with a `name` form field), and **comment re-anchoring** (below).
  A **rename** arrives from the watcher as delete+create, so the new doc gets the
  content but comments on the old doc don't carry over. (An editor's *atomic save* —
  write a temp file, rename it over the original — is recognised and pushed as an
  edit, not a delete+create.)
  - **Own-echo safety:** our own creates/uploads/deletes come back as tree broadcasts,
    often before the REST call returns. They are recognised and ignored, and a remote
    "new doc" never overwrites an existing local file — so a new `.tex` is never
    blanked and a re-uploaded figure is never deleted locally (the 2026-11 field bugs).
    Duplicate watcher events for unchanged bytes don't re-upload.
  - **Version handling:** each doc's version is tracked from the `otUpdateApplied`
    stream. When the server *transforms* our op over edits we hadn't seen (or we can't
    tell), the doc is re-read afterwards instead of assuming our text is Overleaf's; a
    remote edit that lands while our push is in flight, or before the watcher has seen
    your save, is 3-way merged into the file instead of overwriting it.
  - **Docs that fail to load at startup** (joinDoc timeout) are never pushed against
    a guessed empty text; they're loaded (and reconciled) before their first push and
    retried in the background.
  - **Base stays current:** pushes and applied remote edits advance `.overleaf/base` +
    the manifest, so the next startup doesn't see phantom conflicts.
  - **Unresolved conflicts block the push** of that file until `leafsync resolve`.
  - **Note on verification lag:** Overleaf's backend can show brief cross-session
    **replication lag** — a fresh `pull`/`joinDoc` immediately after a push may show
    the old state for a few seconds even though the op applied (the OT confirmation
    is authoritative). This is why a `pull` right after editing can briefly report a
    file as `kept`/diverged; it converges.
- **Gaps left:** a *local* doc rename/move reaches us from the watcher as
  unlink+add, so it becomes delete+create on Overleaf (content carries; comments on
  the renamed doc don't) — move docs with Overleaf's own move API instead.
  Real-project soak is the remaining confidence step.

## How comments are preserved (re-anchoring)

Overleaf comments are anchored to character ranges, not stored in the `.tex`.

- **One save = several small ops, not one big span.** A save is diffed line by line,
  then word by word inside each changed block, and every changed region becomes its
  own op. So two edits far apart no longer produce one delete covering everything in
  between (which used to wipe the comments sitting there) — text between edits is
  never touched. Words are diffed whole (never trimmed mid-word), so a comment on a
  word that changes is either fully replaced or untouched, never shrunk to a stub.
- **Re-anchor only what would be lost.** If an edit deletes a comment's *entire*
  anchor, Overleaf drops the range, so the tool re-attaches the thread (same
  `threadId`, comment op `{c, p, t}`) to the replacement text of that edit — or, for a
  pure deletion, to the nearest whole word. If only *part* of an anchor is edited,
  Overleaf keeps the rest and nothing is re-anchored (that used to create duplicate
  anchors).
- **Offsets stay current.** After each push the doc's comment offsets are carried
  through the ops (and re-read from Overleaf a few seconds later), so later saves are
  checked against the right positions rather than the ones from watch startup.

The manual "one comment-free step at a time, back to front" push procedure is no
longer needed for edits *around* comments; an edit that rewrites a commented
passage still re-anchors the thread to the new text.

## Troubleshooting a slow or empty pull

If `pull` is slow and writes 0-byte files, each doc is timing out waiting for a
`joinDoc` frame we never captured. Run with diagnostics:

```bash
node "$CLI" pull --verbose --project-root "$(pwd)"        # per-step progress + bytes/doc
node "$CLI" pull --debug-frames --project-root "$(pwd)"   # dump raw WS frames -> .overleaf/frames.log
node "$CLI" pull --timeout 15 --project-root "$(pwd)"     # first per-doc joinDoc wait (s); retries grow it
node "$CLI" pull --max-time 600 --project-root "$(pwd)"   # hard ceiling (default 900s)
```

`pull`, `comments` and `review` print `still working (Ns) — last step: …` to stderr
after 30 s without output, and give up cleanly past `--max-time` (exit 124) naming
the step they were stuck on — every network wait also has its own timeout, so a
silent multi-minute hang shouldn't happen any more. A doc whose `joinDoc` doesn't
answer is retried with a longer wait, logged as `no reply within Ns — retrying`, and
reported as `skipped after 3 tries` (no "Error"/"timeout" wording for scripts to
trip on); its comments are carried over.

How the read path works now: the **project tree** is captured from the
`joinProjectResponse` WebSocket frame (CDP, after a reload), and **all content** is
pulled in ONE authenticated request to the "Download as ZIP" endpoint
(`/project/{id}/download/zip`), then extracted locally. This sidesteps both the
file-tree DOM (files in collapsed folders have no node — the original 0-byte cause)
and the docstore REST route (which 404s on www.overleaf.com).

**ZIP fallback:** the ZIP endpoint sometimes 500s (it rate-limits / chokes under
load). When it fails after retries, `pull` automatically **falls back to fetching
content per-document over the socket** — `joinDoc` for text docs, `/project/{id}/
file/{id}` for binaries (byte-identical) — so a flaky ZIP never hard-fails the pull.
Force this path with `pull --no-zip` if your project's ZIP endpoint is persistently
broken.

`--verbose` prints `downloading project ZIP…`, the ZIP size, and `extracted N
files`. Common causes if it still fails:
- **`no joinProjectResponse captured after 3 page loads`** — the page is reloaded
  and retried automatically first; if all loads fail the session has most likely
  expired (re-run `link`). Otherwise `frames.log` shows the real Socket.IO shape so
  `socketio.js parseFrame()` can be extended.
- **`ZIP download failed (status …)`** — handled automatically now: `pull` falls
  back to a per-document socket fetch and continues. If the fallback ALSO yields
  nothing the session is likely expired — re-run `link`. Use `--no-zip` to skip the
  ZIP attempt entirely.
- **`comment sync: socket hook not active`** — the injected WebSocket wrapper
  (`inject.js`) didn't capture the app's socket, so ranges couldn't be fetched. The
  content mirror is still fine. Check `--debug-frames`: www.overleaf.com uses legacy
  Socket.IO 0.9 (`5:::` / `6:::<seq>+`), which both `socketio.js` and `inject.js`
  target; a framing change would show here.
- **comments still `0` but the hook is active** — the doc genuinely has no comments,
  or the live `ranges.comments` shape differs from `{op:{p,c,t}}`; `extractComments`
  is tolerant of key variants but report a sample range object if needed.

Comment ranges are fetched by sending `joinDoc` over the app's own socket (via the
`inject.js` hook), not from the ZIP — `--verbose` logs `[ranges i/N] file: K comment(s)`.

## Notes for the assistant

- Always run with `--project-root "$(pwd)"` so state is scoped to the user's project.
- For `link`, you must ask the user for the project URL; never guess it.
- If a command reports an expired session, tell the user to re-run `link`.
- **Removing daemons safely:** to stop background daemons, first run `stop --ls`
  (no `--project-root` needed — it scans the whole machine) and **present the list
  to the user**, calling out any in **PUSH** mode (those write to Overleaf) and any
  on a project they may not have meant to leave running. Let the **user choose**
  which to stop (e.g. via AskUserQuestion), then run `stop --rm <pid> …` with their
  selection. Never `--rm all` or stop a daemon on the user's behalf without an
  explicit choice — a daemon may be one they intentionally left running.
- Treat `.overleaf/` as secret; never print `storageState.json` contents.
- leafsync is its own opt-in plugin/program (Node + Playwright); it is independent
  of latex-sentinel. Run `./setup.sh` once before any live command.
