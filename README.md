# omp-workbench

A session workbench for [omp](https://omp.sh): an all-project session browser, guarded automation, rewind, thinking controls, and safety gates in one extension.

## Features

- **Agents view** — `←` or `Alt+A` on an empty composer, or `/sessions-view`. Browse by directory or state, fold groups, pin, rename, archive and restore. Recent and indexed rows appear first. The last selected session and workspace are remembered across launches.
- **History** — `h` reads the selected conversation without attaching. `/` searches user and assistant text across listed sessions, including messages before compaction. Press `?` in the session list for keys.
- **Composer shortcuts** — `Shift+Tab` cycles Yolo → Auto → Plan; `Shift+↑` / `Shift+↓` changes the thinking level; `Esc Esc` opens rewind on an empty idle composer.
- **Auto mode** — branch-aware approvals for shell commands and edits, a `readonly` lock, and recent decisions in `/auto-mode history`.
- **Rewind** — `/checkpoint` or `Esc Esc` opens the prompt list without waiting for all file comparisons. When restoring code and conversation together, a file restore error stops the conversation rewind. Review any files already restored before retrying. Backups live under `~/.omp/agent/file-history/`.
- **Diagnostics** — `/workbench doctor` checks the host version and capabilities, mode visibility, key bindings and classifier availability. It does not call the model or test remote quota.
- **Thinking preview** — thinking streams while the turn is active and folds afterward; the final reply carries a short `↳` preview.
- **Safety layers** — destructive shell command denial, protected credential-path writes, and tool-output secret redaction. `/policy` shows counters.

## Install

From a checkout:

```sh
omp plugin link /path/to/omp-workbench
```

Then restart omp.

The package entry is `index.ts` and declares its extension in `package.json`:

```json
{
  "omp": {
    "extensions": ["./index.ts"]
  }
}
```

## Development

Requires Node.js 24+. The tests use `node:test` and run straight from TypeScript:

```sh
npm test
```

## Configuration

Recommended keybindings:

```yaml
# ~/.omp/agent/keybindings.yml
app.plan.toggle: Alt+Shift+P
app.thinking.cycle: []
app.message.dequeue: Alt+Up
```

Let the workbench own the double-Escape gesture:

```yaml
# ~/.omp/agent/config.yml
doubleEscapeAction: none
```

In Tern, the native composer bar is separate from the terminal status line. Keep `mode` for Plan and add `status` for Auto, Yolo, and Read-only, especially if `statusLine.showHookStatus` is off. If you already have a custom bar, add those items to your existing list.

```yaml
composer:
  bar: [mode, status, path, git, pr, collab, stream, cost]
```

To also keep earlier messages visible in omp's own live transcript, turn off **Collapse Compacted History** under `/settings` → Appearance (`display.collapseCompacted: false`). This affects display only, not the model context. The history reader does not depend on it.

### Archive and undo

`Ctrl+X` stops the active run first, without leaving the list. On an idle session it archives immediately. Archiving the open session starts a fresh session. A session held by another process cannot be archived. Backups include the transcript and its adjacent artifact directory; a copy failure stops deletion. A partially failed deletion can leave a recovery copy in Trash. Restore refuses conflicting files rather than overwriting newer work.

The default retention is **20** archives. Set `OMP_WORKBENCH_ARCHIVE_LIMIT` to a positive integer before starting omp to change it. A successful archive removes the oldest backups over that limit. Use `r` to restore a specific session, or `u`, `Ctrl+R` or `/undo-archive` for the latest one.

### Classifier

Auto mode uses the `guard` model role for its classifier. Pin a fast model when the default is too slow:

```yaml
modelRoles:
  guard: <provider>/<fast-model>
```

### Auto mode configuration

Create `~/.omp/agent/auto-mode.json` (or override the path via `OMP_AUTO_MODE_CONFIG`) to teach auto mode about your trusted directories, SSH hosts, and environment:

```json
{
  "trustedPaths": ["~/.omp/agent/omp-workbench", "~/.agents/skills"],
  "trustedSshHosts": ["4090-*"],
  "allowCommands": ["docker ps*"],
  "notes": "4090-* are my own GPU servers (account hqg); checking GPUs and running training jobs there are routine."
}
```

- `trustedPaths` — local directories treated like the workspace for file edits (`/` and `~` itself are ignored; credential paths in `policy.ts` stay blocked).
- `trustedSshHosts` — host glob patterns; read-only `ssh` commands to matching hosts skip the classifier (just like local read-only commands).
- `allowCommands` — glob patterns matched per simple command in `bash` (e.g. `"docker ps*"`).
- `notes` — short user-authored background passed to the classifier alongside the workspace, trusted paths/hosts, compaction summary, earlier user messages of the session (first message always kept), latest instruction (including `/skill:...` invocations), `ask` answers, prior agent replies, and recent agent activity.

#### What skips the classifier

Before any classifier model call, auto mode allows commands deterministically in this order (while `guard.ts` and `policy.ts` still hard-block destructive shell patterns and protected credential paths):

1. Read-only commands and diagnostics (`ls`, `cat`, `git status`, `ping`, `nc -z`, `iw`, `nmcli`, `curl -sI`, `python3 -c 'import ...'`, read-only `ssh`, etc.).
2. Commands matching `allowCommands`.
3. Remote commands (`ssh`, `expect`, `scp`, `rsync`, etc.) targeting `trustedSshHosts`, hosts named by the user in their own messages or approved `ask` forms, or hosts already approved earlier in the session.
4. Workspace-local or `trustedPaths` / `/tmp` changes with an actual change request. Asking “有什么可以优化？” is not permission to edit. “继续” refers to the current task, not blanket approval. Explicit read-only requests take precedence.
5. Targets already approved for this branch. Changing branches invalidates approval caches.

The classifier must return a valid decision. A malformed reply, timeout or unavailable classifier does not grant permission. `/auto-mode history` shows recent, in-memory decisions rather than storing another copy of your commands.

The Rewind list shows tracked changes **per turn**, from that prompt's checkpoint to the next one (or the working tree for the newest turn). These are snapshot differences, not a log of who edited a file. Press `Enter` to review the **full rewind** against the current workspace before confirming: this includes changes from later turns, even when the selected turn itself made no edits. Use `←` / `→` to page through affected files. `Esc` cancels.

Rewind uses `~/.omp/agent/better-pi-rewind.json` for its escape window:

```json
{
  "activeRunEscapePresses": 1,
  "escapeWindowMs": 1500
}
```

## Commands and keys

| Action | Key / command |
|---|---|
| Open agents view | `←` / `Alt+A` / `/sessions-view` |
| Attach / open selected session | `Enter` / `→` |
| Preview selected session | `Space` |
| Read complete conversation / search all listed conversations | `h` / `/` |
| Search within the reader, find older / newer occurrence | `/`, then `n` / `N` |
| Scroll the reader | `↑` / `↓`, `PgUp` / `PgDn`, `Home` / `End` |
| Filter metadata, including words starting with shortcut keys | `Ctrl+F`, then type |
| Toggle pin / rename | `p` / `F2` |
| Fold or expand group / change grouping | `Tab` / `t` |
| Show session keys | `?` |
| New session | `n` in agents view |
| Archive session immediately (stops running current session first) | `Ctrl+X` in agents view |
| Undo last archive | `u` / `Ctrl+R` in agents view, or `/undo-archive` |
| Trash | `r`, then `↑` / `↓` and `Enter` to restore |
| Cycle mode | `Shift+Tab` |
| Open rewind | `Esc Esc` / `/checkpoint` |
| Cycle thinking level | `Shift+↑` / `Shift+↓` |
| Auto mode controls / recent decisions | `/auto-mode` / `/auto-mode history` |
| Check configuration | `/workbench doctor` |
| Policy counters | `/policy` |

In full-text search, press `Enter` to search and `Enter` again to read a hit. Results show the newest matching message per session. `Esc` returns one level; `Ctrl+C` exits the reader. The reader shows message text, not hidden reasoning or raw tool outputs.

## Safety

The tool gate runs deterministic checks before any classifier call:

1. destructive shell patterns
2. protected credential paths
3. read-only or pending-plan locks
4. instruction veto
5. classifier verdict

Redaction is applied to tool results before they reach the model or persisted transcript. This is defense in depth, not a sandbox: shell commands still run with the user's ambient permissions once allowed.

## Limitations

- Auto mode depends on a classifier model; if it is unavailable, guarded actions are refused rather than silently allowed.
- Rewind restores files tracked through edit/write checkpointing. Changes made only by arbitrary shell commands or external editors are not tracked.
- The agents view is a local session browser. Other sessions are not backed by a background process supervisor.

## Source layout

```text
index.ts            extension entry and gate order
src/agents-view.ts  fullscreen session browser
src/session-list.ts workspace layout and last selection
src/session-reader.ts read-only history and search UI
src/transcript.ts   paged session text
src/doctor.ts       configuration diagnostics
src/agents-format.ts pure formatting helpers
src/archive-store.ts archive backup & undo history
src/input-router.ts composer key routing
src/auto-config.ts  trusted paths, SSH hosts, and env notes config
src/auto-mode.ts    classifier and mode state
src/classifier.ts   classifier protocol
src/intent.ts       session intent and context extraction
src/policy.ts       protected paths and policy counters
src/guard.ts        destructive shell denial
src/redact.ts       tool-output secret redaction
src/thinking.ts     thinking-level controls and preview
src/rewind/         file checkpoint and restore
src/session-files.ts session transcript helpers
src/tool-input.ts   shared tool argument parsing
src/shell.ts        shell command parsing
test/               unit tests
```
