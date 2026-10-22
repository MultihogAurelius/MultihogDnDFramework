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
- Native prompt-source pending-save barriers. Core submission currently drains
  Multihog writes, but the native settings debounce/save queue is not yet drained
  by that boundary. This remains an implementation gate, not just a testing gap.

The broader flat-state/read-facade and runtime-controller retirement also remains
open. Existing automated tests do not replace these remaining live requirements.
