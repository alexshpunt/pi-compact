# pi-compact

The agent tool `compact({ summary, fresh? })` creates a checkpoint. The package also trims invisible session history after compaction and provides the manual `/session-surgery` command, migrated from [pi-session-surgery](https://github.com/alexshpunt/pi-session-surgery).

At a meaningful milestone, the working agent writes a summary of what is needed to continue the current task and calls the tool directly. Pi saves that text as a compaction entry and continues from it, without a separate summarization request. The summary should include the goal, current state, next actions, decisions and important task-specific facts that cannot be recovered; it should leave out generic instructions already available in project files, skills or other infrastructure.

The compaction takes effect before the next response, even when messages are queued. A newer call replaces a summary that is still pending. The compaction replaces older conversation context with the supplied summary and retains a recent tail. The tail uses Pi's `compaction.keepRecentTokens` setting, including model-specific overrides, and keeps tool calls with their results. Retention is approximate and may keep less than the configured budget at a safe message boundary. With `fresh: true`, no old tail is kept; messages queued after the call are still delivered. After compaction, invisible older history is removed from the session file as described below. If the run has already settled, the next request receives an extension-authored continuation. An aborted run or a session switch discards pending work.

The checkpoint runs through Pi's native compaction lifecycle. Other extensions receive `session_before_compact` and can cancel it; successful compactions deliver `session_compact` with the exact new saved entry. The event reason is `threshold` at a live turn boundary and `manual` when the run has already settled. Pi awaits those hooks before the task continues. The native progress state and cancellation controls remain active.

The extension uses a reversible adapter around SDK methods and Pi's private next-response boundary. Native preparation uses an operation-local planning budget so short sessions reach the supplied-summary hook. The retained tail still uses the original resolved settings. For retain-none, an inert custom entry provides a valid boundary without adding a model message. No installed Pi files are changed.

The tool pauses Pi's automatic compaction, including overflow recovery, from the tool call until the checkpoint finishes or is cancelled. The pause applies within the current Pi process and does not change saved settings. Pi resumes its configured behavior before the next turn. Unlike native manual compaction, this tool does not check whether the context is large enough. The tool is model-only; call it directly, by itself.

Context usage reminders are provided by pi-meta-harness.

The model-only `context_usage` tool reports estimated tokens, window size, remaining capacity and the last compaction with the number of messages since it. When usage is unavailable, the result says so.

## Session history

With Pi Agent IDE 2, a Codemode script can `read` the current session at `session:live` and the entries that compaction removed at `session:archive`. Both are read-only. `read("session:")` shows the paths of the two files and how to select lines of a large session.

## Session trimming

After a successful compaction, the extension rewrites the session file in place, removing history hidden by the checkpoint while preserving the active branch's model context and extension state. The session keeps its file and ID. Only the active continuation remains live; other branches and their exclusive ancestors move to the archive. `/tree` and `/fork` cannot reach archived branches until a separate restore exists. Validation or concurrent changes prevent an unsafe rewrite. Original removed or changed entries are appended, unchanged, to `X.archive.jsonl` beside session `X.jsonl` before replacement. Do not write to the same session from multiple Pi processes.

### Extension checkpoints

Extensions can opt in to trimming their old state records. After a successful compaction and immediately before taking its trim snapshot, pi-compact emits `pi-compact:prepare-checkpoints` on `pi.events` with `{ ctx, compactionId, archivesOtherBranches: true }`. The flag means that the following trim keeps only the active branch live and moves every other branch to the archive. If the field is absent, participants must assume that other branches remain live. The event is synchronous: a participant must synchronously write a `custom` entry using `pi.appendEntry("pi-compact:checkpoint", data)` before its handler returns. Async work is not awaited. There is no request when automatic trimming is disabled.

Version 1 checkpoint data has this shape:

```ts
{
  version: 1,
  owner: "my-extension",       // stable, nonempty extension identifier
  types: ["my-extension:event"], // customType values owned by this extension
  covers: ["entry-id-1", "entry-id-2"], // exact existing record IDs
  state: { /* JSON-serializable state at this checkpoint */ },
}
```

The extension is responsible for serializing complete state and for restoring it on session start or tree changes: load its checkpoint on the relevant branch, then replay later records. `covers` must list only its own `custom` or `custom_message` records on the checkpoint's active branch that precede the checkpoint. A checkpoint is a promise that its state replaces every listed record for **all** consumers of those records. Do not opt in if another extension still needs those raw records. Compute `covers` from the current branch each time; records removed by an earlier trim no longer exist. The checkpoint may include state gathered from all branches, but only active-branch records can be covered.

Pi-compact validates the complete declaration before using any coverage. It retains records in the visible model tail. Covered active-branch records can be removed even when an archived branch shares them. Unknown versions, malformed declarations, absent IDs, foreign types and records after the checkpoint grant no coverage. An owner's latest valid v1 checkpoint on the active branch supersedes its earlier checkpoints, which move to the archive. Extensions with no valid checkpoint keep their state records under the existing retention policy. The archive retains original lines even for entries rewritten only to reconnect the tree.

A minimal synchronous handler looks like this (replace `snapshotState` with the extension's own state reconstruction):

```ts
pi.events.on("pi-compact:prepare-checkpoints", ({ ctx }) => {
  const branch = ctx.sessionManager.getBranch();
  const records = branch.filter((entry) =>
    entry.type === "custom" && entry.customType === "my-extension:event");
  pi.appendEntry("pi-compact:checkpoint", {
    version: 1,
    owner: "my-extension",
    types: ["my-extension:event"],
    covers: records.map((entry) => entry.id),
    state: snapshotState(branch),
  });
});
```

The protocol does not authenticate ownership: extensions run with the same process privileges. An extension must not claim another extension's records. State must be JSON serializable and must not rely on asynchronous operations during the event. Pi's event bus catches handler errors; once an extension writes a checkpoint, it is treated as committed even if the handler later throws. Build and validate the entire state first, and append the checkpoint only as the final commit step.

The manual `/session-surgery` command previews a more aggressive rewrite and asks for confirmation. It creates a replacement session without tool history and removes the old file after switching. Its `X.archive.jsonl` contains the original entries and any earlier archived history.

Automatic trimming is enabled by default. Configure it in `~/.pi/agent/extensions/session-surgery.json` or, for a trusted project, `<project>/.pi/session-surgery.json`; project settings take precedence. Existing pi-session-surgery settings continue to work. Herdr Settings exposes this setting under Compact. Configuration is read when a session starts, and nothing is trimmed before that: an SDK host that never calls `session.bindExtensions()` gets no automatic trimming.

```json
{
  "autoAfterCompaction": false
}
```

Invalid configuration disables automatic trimming for that session.

## Install

From a local checkout:

```bash
pi install /absolute/path/to/pi-compact
```

Reload Pi after installation. For a single invocation:

```bash
pi -e /absolute/path/to/pi-compact
```

## Development
CI runs the `Tests` check on pull requests and pushes to `main`.

```bash
npm install --ignore-scripts --legacy-peer-deps
npm rebuild node-pty
npm test
```

The tests run real Pi processes with scripted model responses. No provider credentials or paid inference are needed. Use a Pi version that supports model-only tools, `terminate`, `agent_settled`, and native compaction lifecycle events. To check an installed version explicitly, run `PI_COMPACT_TEST_PI=/absolute/path/to/pi npm test`.
