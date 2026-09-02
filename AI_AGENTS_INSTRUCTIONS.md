# Working on the Multihog Fork

## Repository structure

This repository is a SillyTavern fork with Multihog integrated under:

`public/scripts/extensions/multihog/`

Git remotes have distinct purposes:

- `origin` — the Multihog SillyTavern fork.
- `upstream` — upstream SillyTavern; read-only.
- `framework` — the standalone live Multihog framework; read-only.

The standalone framework has unrelated Git history and stores extension files at its repository root. Do not merge or cherry-pick `framework/main` directly into this repository. Inspect its commits and port relevant changes into `public/scripts/extensions/multihog/`.

The standalone framework still contains the obsolete persistence architecture. Never copy persistence-related changes blindly.

## Framework synchronization

This clone may contain these local Git commands:

- `git framework-fetch` — fetch the live framework.
- `git framework-updates` — list live commits after the synchronization marker.
- `git framework-stat` — summarize pending live changes.
- `git framework-diff` — inspect their aggregate patch.
- `git framework-mark` — mark the entire current live head as incorporated.

The synchronization marker is `refs/framework/synced`.

Never advance it until every intervening commit has been reviewed and either ported or intentionally rejected. To mark a specific commit instead of the current head:

`git update-ref --create-reflog refs/framework/synced <commit>`

If the remote is missing, recreate it as read-only:

`git remote add framework https://github.com/MultihogAurelius/SillyTavern-MultihogDnDFramework.git`

`git config remote.framework.pushurl DISABLED`

Review live commits individually with `git show <commit>`. Port their functional and prompt changes manually, adapting paths and retaining this fork’s SQLite architecture.

## Storage architecture

This fork is migrating to one per-user SQLite authority. Inspect the current implementation and tests before assuming every Stage 1C item is complete.

Preserve these rules:

- SQLite is the sole live authority for Multihog state, chats, lorebooks, scopes, and bounded histories.
- Native JSONL chat files and `worlds/*.json` lorebooks are generated compatibility projections, not writable authorities.
- Do not restore full-state persistence through `settings.json`, IndexedDB checkpoints, A/B files, localStorage recovery records, or competing “richest state wins” logic.
- Browser storage may hold approved UI state and unacknowledged chat mutation envelopes, but never acknowledged campaign snapshots.
- Do not reintroduce `chatStates`, `_persistence`, projection ownership stamps, memo timestamps, snapshot histories, or old recovery heuristics.
- Keep receipts, histories, transcripts, WAL growth, and backups bounded.
- Preserve unknown JSON fields and extension metadata when normalizing or projecting records.

## Chat identity and safety

A chat’s immutable UUID is its identity. Its display name is mutable metadata.

- Never use filenames, display names, timestamps, array indexes, or slugs as chat identity.
- Renaming a chat must not rekey campaign state, lore scopes, vectors, maps, portraits, prompts, branches, or Companion state.
- Copies and branches receive new chat and message UUIDs.
- Existing chat writes require a chat ID, expected revision, mutation ID, and valid load token.
- Revision conflicts fail closed with `409`; never introduce last-write-wins behavior.
- A failed chat load must never become an empty loaded chat.
- Never create or save a greeting after a load failure.
- Emptying or permanently deleting a chat requires an explicit operation.
- Preserve pending mutations until acknowledged or explicitly reviewed.

The central safety invariant is: an older, delayed, failed, or misdirected save must never overwrite a newer chat.

## Startup ordering

Native settings and Multihog state finish bootstrapping at different times.

Early Multihog startup mutations must be coalesced into the latest in-memory snapshot and drained only after both documents are ready. Do not:

- Call the database write barrier before startup readiness.
- Treat ordinary startup deferral as a database failure.
- Await readiness from inside extension initialization if doing so would prevent native settings from reaching readiness.
- Drop the pending snapshot after a genuine write failure.

The shared readiness notification must release queued work exactly once.

## SQLite and projection rules

- Use `node:sqlite`; do not add `better-sqlite3`.
- Use foreign keys, WAL, defensive mode, a busy timeout, bounded journals, and the configured durability level.
- Serialize writes per user and use explicit `BEGIN IMMEDIATE`, `COMMIT`, and `ROLLBACK`.
- Do not place asynchronous yield points inside database transactions.
- Keep immutable IDs immutable and never reuse allocated numeric lore IDs.
- Maintain FTS through database triggers and provide integrity verification/rebuild paths.
- Write projections atomically after authoritative commits.
- Retain dirty flags and deletion tombstones until projection reconciliation succeeds.
- Projection failure may degrade compatibility output but must not replace or roll back authoritative SQLite data.

## Working practices

- Preserve unrelated user changes in a dirty worktree.
- Do not run the destructive user reset unless the user explicitly requests it with the required confirmation.
- Back up and verify databases before migrations.
- Do not silently discard malformed or ambiguous legacy data; record it as a migration issue or recovery artifact.
- Prefer focused commits with clear messages.
- Do not push unless explicitly requested.
- Server-side changes require a server restart for live testing. Client-only changes normally require a hard browser refresh.

## Validation

For Multihog extension changes, run:

`cd public/scripts/extensions/multihog`

`npm test`

Run ESLint on every changed JavaScript file. For storage changes, also run the relevant app-state, lorebook, chat repository, projection, migration, and recovery tests.

Before committing, verify:

- `git diff --check`
- The intended tests pass.
- The working tree contains no accidental database, backup, projection, user-data, or framework-export files.
- No retired persistence authority or filename-based chat identity has been reintroduced.