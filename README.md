<!-- banner -->
<p align="center">
  <img src="assets/banner.svg" alt="Baton — continues where you left off" width="100%">
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-a78bfa.svg?style=flat-square"></a>
  <img alt="Node >= 18" src="https://img.shields.io/badge/node-%E2%89%A518-3c873a.svg?style=flat-square&logo=node.js&logoColor=white">
  <img alt="Dependencies: zero" src="https://img.shields.io/badge/dependencies-0-22d3ee.svg?style=flat-square">
  <img alt="Protocol: MCP + Agent Skill" src="https://img.shields.io/badge/protocol-MCP%20%2B%20skills.sh-818cf8.svg?style=flat-square">
  <img alt="Works with Claude Code, Codex, Cursor, Antigravity" src="https://img.shields.io/badge/agents-Claude%20Code%20%C2%B7%20Codex%20%C2%B7%20Cursor%20%C2%B7%20Antigravity-c4b5fd.svg?style=flat-square">
  <img alt="PRs welcome" src="https://img.shields.io/badge/PRs-welcome-brightgreen.svg?style=flat-square">
</p>

<h1 align="center">🏃 Baton</h1>
<p align="center"><b>The relay baton for your AI coding agents — one-line Agent Skill + zero-dependency MCP server for Claude Code ⇄ Codex handoff.</b><br>
When one agent runs out of context and stops, the next one picks up exactly where it left off — even if it's a different agent.</p>

<p align="center">
  <img width="850" alt="Baton in action" src="https://github.com/user-attachments/assets/f07193a3-701a-4698-80f4-eeb23be7ea3e">
</p>

---

Baton is a tiny, **zero-dependency** [skills.sh](https://skills.sh) Agent Skill and [MCP](https://modelcontextprotocol.io) server that gives your agents a shared, on-disk **handoff baton**. One `.baton/` folder per project becomes the shared brain that survives the death of any single session.

Works with **Claude Code**, **Codex**, **Cursor**, **Windsurf**, **Antigravity**, **OpenCode**, **Gemini CLI**, **Hermes**, and any MCP-capable client. Website: **[batonprotocol.top](https://batonprotocol.top/)**.

## Install (one-liner)

Install the Baton skill across your AI coding agents via **[skills.sh](https://skills.sh)**:

```bash
npx skills add timurabi3/baton-mcp-agent-handoff
```

That's it — the skill ships with a zero-dependency bundled CLI (`skills/baton/scripts/baton.mjs`), so your agents can immediately pick up and pass batons with zero manual config editing.

### Optional: auto-register the native MCP server

Want native `baton_*` MCP tools wired automatically into Claude Code, Codex, Cursor, Windsurf, Antigravity, Gemini CLI, OpenCode, and Claude Desktop? Run:

```bash
npx -y github:timurabi3/baton-mcp-agent-handoff install
```

*(Preview changes first with `--dry-run`, pick specific clients with `--agent claude-code,codex`, or cleanly remove with `--uninstall`.)*

<details>
<summary><b>Manual MCP config (Claude Code, Codex, Antigravity, Cursor, Hermes)</b></summary>

#### Claude Code
```bash
claude mcp add baton -e BATON_AGENT=claude-code -- npx -y github:timurabi3/baton-mcp-agent-handoff
```

#### Codex — `~/.codex/config.toml`
```toml
[mcp_servers.baton]
command = "npx"
args = ["-y", "github:timurabi3/baton-mcp-agent-handoff"]
env = { BATON_AGENT = "codex" }
```

#### Antigravity / Cursor — `mcp_config.json` / `~/.cursor/mcp.json`
```json
{
  "mcpServers": {
    "baton": {
      "command": "npx",
      "args": ["-y", "github:timurabi3/baton-mcp-agent-handoff"],
      "env": { "BATON_AGENT": "antigravity" }
    }
  }
}
```

#### Hermes — `~/.hermes/config.yaml`
```yaml
mcp_servers:
  baton:
    command: npx
    args: ["-y", "github:timurabi3/baton-mcp-agent-handoff"]
    env:
      BATON_AGENT: hermes
```

</details>

## The problem

Two agents on the same repo still can't hand off work:

- **Instructions are siloed.** Claude Code auto-reads `CLAUDE.md`; Codex auto-reads `AGENTS.md`. Point both at one folder and one of them starts blind.
- **Session state is private and lossy.** Claude stores transcripts in `~/.claude/…`, Codex in `~/.codex/…`. Neither reads the other's, and replaying a raw transcript is expensive and lossy. The *intent* — which step you're on, what you just learned, why you stopped — lives in the context window and **dies when the session ends.**

So "let Codex continue what Claude started" fails: the second agent sees the files, but not the plan.

## The fix

Baton writes the **intent to disk** in a format both sides read:

| File | What it holds |
|---|---|
| `HANDOFF.md` | Human- and agent-readable "where we stopped / what's next." |
| `.baton/baton.json` | Structured live state — done, next, open questions, gotchas, key files. |
| `.baton/ledger.jsonl` | Append-only history. Crash-resilient: breadcrumbs survive even if an agent dies mid-task. |

`baton_init` also bridges `CLAUDE.md` ⇄ `AGENTS.md` with a symlink, so both agents load the *same* instructions instead of one starting blind.

## The relay in practice

<p align="center">
  <img src="assets/handoff-demo.gif" alt="Claude Code passes the baton after hitting its context limit; a fresh Codex session picks it up with the plan, next steps and gotchas intact" width="100%">
</p>
<p align="center"><sub>A real run against <code>server.mjs</code>: one agent stops mid-task, a fresh agent picks up the plan exactly where it stopped.</sub></p>

```text
Claude Code ──(hits context limit)──▶ baton_pass { handoffNote, next, watchOut }
                                          │  writes .baton/ + HANDOFF.md
Codex       ──(fresh session)────────▶ baton_pick_up  ◀── reads it, continues
```

`BATON_AGENT` tags each pass, so the ledger reads like a relay log:

```text
14:02 [claude-code] pass: moved 25 project folders; venvs for ayra-caller/cashclaw need rebuild
14:05 [codex]       pick_up
14:31 [codex]       pass: rebuilt venvs, wired both agents
```

## Tools & CLI

| MCP Tool | CLI subcommand | When to call it |
|---|---|---|
| `baton_status` | `status` | Session start — is there a baton here? |
| `baton_pick_up` | `pick-up` | **Continue where the last agent left off.** Returns the full handoff + recent ledger. |
| `baton_pass` | `pass` | Stopping — record where you left off (merges state, rewrites `HANDOFF.md`). |
| `baton_log` | `log` | Drop a mid-task progress breadcrumb. |
| `baton_history` | `history` | Read the recent ledger. |
| `baton_init` | `init` | Create `.baton/` and bridge `CLAUDE.md` ⇄ `AGENTS.md`. |
| — | `install` | Auto-register the Baton MCP server in detected local agents. |

## Design notes

- **Zero dependencies.** MCP stdio JSON-RPC 2.0, the standalone skill CLI, and the multi-agent MCP auto-installer are implemented purely with Node.js built-ins — fast, offline-friendly, and auditable.
- **stdout is protocol-only** in MCP mode; all logs go to stderr.
- Storage is per-project (`.baton/` under the project root; override with `BATON_PROJECT`).
- The full on-disk contract lives in [`PROTOCOL.md`](PROTOCOL.md) — an open, agent-neutral convention, not something private to one vendor.

## Good to know

- Each pass merges the previous state under a per-project lock. All agents writing to the same project should use Baton 0.2.1 or later. Reload older MCP processes after upgrading and refresh any standalone skill copies.
- If the previous JSON is invalid or only a human handoff exists, the next pass saves the original under a private `.baton/recovery-*` directory. See [recovery after an interruption](PROTOCOL.md#recovery-after-an-interruption).
- An unrelated package named `baton-mcp` exists on npm. Install via `npx skills add timurabi3/baton-mcp-agent-handoff` or `npx -y github:timurabi3/baton-mcp-agent-handoff install`.

## License

MIT © [Timur Oral](https://github.com/timurabi3)
