---
name: baton
description: Use when starting or ending a coding session, switching between AI coding agents (Claude Code, Codex, Cursor, Windsurf, Antigravity, OpenCode, Hermes), approaching a context limit, or working in a repository with HANDOFF.md or .baton/ state.
---

# Baton — Cross-Agent Session Handoff

Keep work moving across sessions and AI coding agents via one shared on-disk relay baton (`.baton/baton.json`, `.baton/ledger.jsonl`, `HANDOFF.md`, and `CLAUDE.md ⇄ AGENTS.md`).

## Execution Mode

1. **Prefer native MCP tools** when `baton_pick_up`, `baton_pass`, `baton_status`, `baton_log`, `baton_history`, and `baton_init` are registered.
2. **Zero-config fallback:** If native MCP tools are unavailable, run the bundled zero-dependency CLI right next to this skill (Node >= 18):

```bash
node <skill-dir>/scripts/baton.mjs <command> [options]
```

Both modes share the exact same `.baton/` and `HANDOFF.md` files.

## Session Protocol

1. **Session start:** Before editing files, if `.baton/baton.json` or `HANDOFF.md` exists, pick up the baton:
   - MCP: `baton_pick_up`
   - CLI: `node <skill-dir>/scripts/baton.mjs pick-up --agent <your-agent-name>`
2. **Mid-task milestones:** Append crash-safe breadcrumbs:
   - MCP: `baton_log { note }`
   - CLI: `node <skill-dir>/scripts/baton.mjs log "<milestone>" --agent <your-agent-name>`
3. **Before stopping (done, blocked, or context limit):** Pass the baton with a concrete `handoffNote` naming the exact stop point, verified state, and first next step:
   - MCP: `baton_pass { task, goal, status, handoffNote, done, next, openQuestions, watchOut, files }`
   - CLI:
     ```bash
     node <skill-dir>/scripts/baton.mjs pass --agent <agent> --task "<title>" \
       --status in_progress --note "<exact stop point & first next step>" \
       --done "<completed>" --next "<next step>" --watch-out "<gotcha>" \
       --file "path/to/file — why it matters"
     ```
4. **New repo setup:** Initialize `.baton/` and symlink `CLAUDE.md ⇄ AGENTS.md`:
   - MCP: `baton_init` / CLI: `node <skill-dir>/scripts/baton.mjs init --agent <agent>`

## Optional: Register Native MCP Tools

Auto-wire `baton_*` MCP tools into detected local agents (Claude Code, Codex, Cursor, Windsurf, Antigravity, Gemini CLI, OpenCode, Claude Desktop):

```bash
node <skill-dir>/scripts/baton.mjs install --dry-run
node <skill-dir>/scripts/baton.mjs install
```

Or via npx: `npx -y github:timurabi3/baton-mcp-agent-handoff install`.

## Quick Reference

| MCP Tool | CLI | Behavior |
|---|---|---|
| `baton_status` | `status` | One-glance summary or "no baton". |
| `baton_pick_up` | `pick-up` | Full `HANDOFF.md` + ledger tail; logs `pick_up`. |
| `baton_pass` | `pass` | Updates `baton.json`, rewrites `HANDOFF.md`, logs `pass`. |
| `baton_log` | `log` | Appends a breadcrumb to `ledger.jsonl`. |
| `baton_history` | `history` | Prints recent ledger entries (`--limit N`). |
| `baton_init` | `init` | Creates `.baton/` and bridges `CLAUDE.md ⇄ AGENTS.md`. |

- **Append across passes:** `done`, `watchOut`.
- **Replace on pass (when provided):** `next`, `openQuestions`, `files`.
- Full schema & conformance: `references/protocol.md`.

## Common Mistakes

- **Hand-editing `HANDOFF.md` mid-task:** `pass` overwrites it from `.baton/baton.json`. Always update via `pass`.
- **Vague `handoffNote`:** Name the exact stop point, test result, and next command/file.
- **Omitting `--agent` / `BATON_AGENT`:** Tag every leg (`claude-code`, `codex`, `cursor`, `antigravity`, `opencode`, `hermes`).
