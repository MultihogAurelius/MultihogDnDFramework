# Stage 1D live acceptance checkpoints

These are observed checkpoints, not a claim that Stage 1D is complete.

## 2026-10-22: configured-provider turns and reload

- Client source checkpoint: `460ab87a7`. The server process was started at
  `3b6e55367`; backend implementation did not change between these checkpoints.
- Interface: the existing in-app browser at `http://127.0.0.1:8000/`.
- Provider/model: configured Main API, OpenRouter / `google/gemini-3.5-flash-lite`.
- Paid testing and modification of installation data were explicitly authorized.
  No credits were purchased and no billing configuration was changed.

An initial send was rejected before generation because an assigned saved profile
was unavailable. Its draft remained visible. The Connections UI correctly showed
the unavailable ID; no fallback was introduced. For testing, State Tracker was
explicitly set to Main API and its connection setup was applied to the other nine
features through the normal UI. These global test choices remain in place.

Two short Narrator turns were then submitted through the normal Send control:

| Run | Result | Required-job outcome |
| --- | --- | --- |
| `c9d37ff7-6c85-4adc-93cc-1e91a5726299` | Finalized | 13 jobs succeeded, each on its first attempt |
| `6f59b926-8032-4489-bf09-05d9dc2e36fe` | Finalized | 13 jobs succeeded, each on its first attempt |

The browser was reloaded between turns. The acknowledged first reply and its
footer reappeared, the next turn started without a stale/failed barrier, and
console warnings/errors since each successful test checkpoint were empty.

SQLite output inspection distinguishes actual work from successful skips:

- State Tracker executed on both turns and reported no durable memo change.
- Map Updater committed a change on the first turn and a no-op on the second.
- Lorebook Agent was not due on the first turn and committed lore changes on the
  second turn.
- World Progression was disabled; its successful job is not live model coverage.
- Map Evolution recorded a baseline / was not due, not a live evolution pass.

The test chat retained eight distinct message identities after the two turns,
at revision 10. No required job remained pending. SQLite quick_check returned ok
and foreign-key violations were zero. Both live chats had clean projections;
the tested projection matched revision 10. Lore projections and deletion
tombstones were also clear. Ten recycled chats retain dirty flags on their
deleted rows; these are not pending live-chat projections.

Local screenshot artifact: `data/stage1d-provider-verified.png` (not committed).

### Still unproven by this checkpoint

- Smooth per-batch streaming timing; observing generating and final UI is not a
  frame-by-frame streaming measurement.
- Real-provider World Progression, due Evolution, image generation and every
  provider-specific option.
- Live restart during generation, manual failure/waiver paths, historical/pruned
  variants and comprehensive cross-feature corruption/growth acceptance.
- Native prompt-source pending-save barriers were still missing at this earlier
  checkpoint. The implementation and live check below supersede that limitation.

The broader flat-state/read-facade and runtime-controller retirement also remains
open. Existing automated tests do not replace these remaining live requirements.

## 2026-10-22: native prompt-source save barrier

Core now registers its native settings scheduler as a required source barrier.
Profile resolution and new Narrator, manual-agent and utility requests await
scheduled edits and the revisioned native write queue. No pending native edit
means no extra settings snapshot/save. Existing server-owned runs/retries retain
their frozen inputs rather than adopting later browser edits.

The scheduler coalesces changes during an acknowledgement wait, serializes
concurrent flushes and retains save failures as a generation blocker. The queue
also waits for a new immediate drain started as a prior drain settles, and cannot
report a failed unacknowledged write as clean. Request envelopes are detached
before waiting; navigation during the barrier cannot redirect dispatch.

### Live observation

The current persona description was edited through Persona Management to include
`NATIVE-BARRIER-20261022`, then Send was clicked immediately without waiting for
the native debounce. The short Narrator turn queued successfully.

- Run: `04b354d4-793e-4a00-afc4-6dac5b867d28`.
- Native revision before the edit: **659**.
- Native revision at queueing and initial post-turn inspection: **660**.
- Frozen prompt `nativeSettingsRevision`: **660**, containing the marker.
- Finalized; all 13 jobs succeeded on their first attempt, no required pending
  work remained, and client warnings/errors for the test interval were empty.
- A subsequent reload retained the committed reply and started cleanly with the
  final queue-drain implementation. Native revision after reload was 663; this
  is separate from the observed single save for the edit-and-send sequence.
- SQLite quick_check returned ok and foreign-key violations were zero.

The persona description edit remains in place under the disposable-data testing
authorization. Local screenshot: `data/stage1d-native-source-verified.png`.
The earlier provider/fault/growth limitations still apply; this is not completion
of Stage 1D.

Final automated verification: core Jest **98 suites / 1,738 tests passed**;
Multihog Vitest **198 files / 1,396 tests passed**. Changed runtime modules pass
Node syntax checks, and the patch passes whitespace validation.

## 2026-10-22: acknowledged Lorebook activity controller

The activity controller no longer reads the mutable settings facade or runtime
globals. Its cadence display reads only the owning global, campaign-config and
scheduler fields for the loaded immutable chat. Global-only startup performs no
campaign read. Router rendering and manifest refresh are injected explicitly.

Active-key collapse is now read/written solely through the existing browser-local
UI key, including subsequent router renders. It is no longer hydrated into the
settings facade or supplied as a factory configuration field.

History controls serialize clicks, reject stale-view history publication, catch
redo failures, and unlock a newly loaded view when an old mutation finishes.
Refresh failures always clear the spinner and restore the control.

Live IAB checks: reload, open Lorebook Agent, expand keys, refresh, collapse keys,
reload and reopen. The collapse choice survived, cadence/history controls
rendered, and warnings/errors since the first reload were empty. No paid request
or lore history mutation was needed for this UI checkpoint. Screenshot:
`data/stage1d-agent-activity-verified.png`.

This does not verify the legacy lore history mutation transport as revisioned or
idempotent. That server/client contract, remaining router-view state coupling,
broader facade retirement and the earlier live/fault/growth gates remain open.

Final verification: full core **98 suites / 1,738 tests passed**, full browser
**199 files / 1,406 tests passed**; changed runtime modules pass syntax checks
and the patch passes whitespace validation.

## 2026-10-22: revisioned first-party lore history

Implementation commits: `74dfced7e` and `040f34960` (local/unpushed).

History list requires an explicit scope and returns an opaque inspected revision
covering the history cursor, scope revision and attached-book revisions. Undo,
redo and clear require that revision and a mutation ID. Stale/unrevisioned writes
fail closed; retries return the stored receipt rather than advancing again.
Receipts contain compact history metadata, not scope logs or lore payloads.

The transaction validates affected entry/book pictures and changed scope leaves.
Independent later scope fields survive. Deleting an entry removes its references;
the cleanup leaves are retained for redo. A changed affected leaf, unrelated new
entry in a book about to be removed, foreign book association, unfinished required
jobs or unfinished Companion work rejects the operation. Projection replacement
and deletion failures reconcile through idempotent retries. History expansion
cannot exceed the existing 16 MB per-user undo budget.

The panel imports the owning controller directly. Old router wrappers and
unrevisioned repository undo/redo/clear methods are deleted. Inspections capture
immutable chat/scope/view identity, drain owned writes, retain a failed request's
exact retry envelope and adopt acknowledged component state through the store.
Global-only startup does not request history or log a false load warning.

### Live evidence

- Deployed `040f34960`, production Node server PID 31640, after validating the
  previous server identity, healthy database and idle jobs before restarting.
- The first attempted undo of older history 27 correctly rejected: that pass
  changed the keyword pool and a later scan changed the same field. No history
  cursor or scope revision was advanced by the rejected request.
- A fresh authorized real-provider manual Lorebook Agent pass, run
  `4362ae6c-029a-43ea-b16c-a07f7c10b029`, finalized with one succeeded job and one
  attempt. It created history 28 and changed activation, not a new chat turn.
- UI undo displayed `[-1]` and NPC activation changed 2/3 to 3/3. UI redo displayed
  `[LIVE]` and restored 2/3. Scope revisions were 13 → 14 → 15; history 28 is
  applied again. The two stored history receipts are 1,097 and 1,096 bytes.
- Final-build startup and the successful pass/undo/redo interval have no console
  warnings/errors. SQLite quick_check is ok, foreign-key violations are zero and
  lore projections are clean. Chat messages were not changed by this test.
- Reload after redo reopened the same campaign at `[LIVE]`, NPC activation 2/3,
  with redo disabled and no new console warnings/errors.
- Screenshots: `data/stage1d-lore-undo-verified.png` and
  `data/stage1d-lore-redo-verified.png` (local artifacts, not committed).

The legacy active-key renderer still displays `0t` despite four authoritative
active IDs. Catalog counts and history acknowledgements reflect SQLite correctly;
the remaining router-view read-facade cutover must fix that separate rendering
gap. This checkpoint does not close the broader provider/fault/growth or Stage 1D
acceptance gates.

Final automated verification: core **99 suites / 1,753 tests passed**, browser
**200 files / 1,417 tests passed**, plus the affected repository/manual/world
history fixtures rerun through the sole revisioned intent protocol. Coverage
includes stale races, lost-ack retry identity, pre-commit rollback, failed
projection publication/deletion and corrupt-primary recovery of acknowledged
undo and its receipt. Syntax/whitespace checks pass.
