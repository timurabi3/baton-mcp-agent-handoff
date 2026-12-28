# The Baton Protocol v0.1

An open, agent-neutral convention for handing off in-progress work between AI coding agents (and between sessions of the same agent). Plain JSON, JSONL, and Markdown on disk — readable by any MCP client, CLI script, or human.

## On-disk layout (per project root)

```text
<root>/
  HANDOFF.md              # human/agent-readable mirror of current baton
  CLAUDE.md ⇄ AGENTS.md   # one real file, one symlink (shared instructions)
  .baton/
    baton.json            # structured current state (the live baton)
    ledger.jsonl          # append-only event history
```

## `baton.json` schema

| field | type | merge rule | meaning |
|---|---|---|---|
| `task` | string | preserve if omitted | short title |
| `goal` | string | preserve if omitted | overall objective |
| `status` | `in_progress\|blocked\|done` | preserve if omitted | current state |
| `handoffNote` | string | required each pass | **where it stopped and why** (the load-bearing field) |
| `done` | string[] | **append** | completed items across passes |
| `next` | string[] | **replace** | concrete next steps |
| `openQuestions` | string[] | **replace** | decisions still pending |
| `watchOut` | string[] | **append** | gotchas learned across passes |
| `files` | string[] | **replace** | key files as `path — why it matters` |
| `lastAgent` | string | auto | who passed last (`BATON_AGENT`) |
| `updatedAt` | ISO 8601 | auto | last pass timestamp |
| `passCount` | int | auto-increment | number of passes (relay legs) |

## `ledger.jsonl` entry

```json
{"t":"2026-07-11T14:02:00Z","agent":"claude-code","event":"pass","pass":3,"note":"..."}
```

`event` ∈ `init | pick_up | log | pass`.

## Conformance

A conformant client:
1. Calls `baton_pick_up` (or reads `HANDOFF.md`) before acting when a baton exists.
2. Calls `baton_pass` with a non-empty `handoffNote` before ending a work session.
3. Tags itself via `BATON_AGENT` or `--agent`.

## Parallel writers and recovery

Baton 0.2.1 serializes passes with `.baton/.pass.lock`. Wait for the recorded
writer to finish. If it has stopped, back up the state, mirror, ledger, lock
and any `.baton-write-*` folders before reconciling revisions and moving the
abandoned lock. Each file is replaced atomically. An abrupt stop may leave the
three files at different revisions. A new pass preserves invalid JSON or an
existing standalone handoff in `.baton/recovery-*`.
