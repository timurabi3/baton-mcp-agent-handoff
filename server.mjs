#!/usr/bin/env node
// Baton — an MCP relay baton so one AI agent continues exactly where another stopped.
// Zero dependencies. Speaks MCP over stdio: newline-delimited JSON-RPC 2.0.
// Also supports CLI subcommands (`install`, `status`, `pick-up`, `pass`, `log`, `history`, `init`, `--help`).
// RULE: in MCP stdio mode, stdout carries protocol only. All logs go to stderr.

import {
  SERVER_NAME,
  SERVER_VERSION,
  PROTOCOL_VERSION,
  REPO_SLUG,
  NPX_SPEC,
  defaultAgent,
  log,
  batonStatus,
  batonPickUp,
  batonPass,
  batonLog,
  batonHistory,
  batonInit,
  runCli,
} from "./skills/baton/scripts/baton.mjs";

// If invoked with CLI arguments (e.g. `npx -y github:timurabi3/baton-mcp-agent-handoff install`),
// run the CLI instead of starting the stdio MCP server.
const cliArgs = process.argv.slice(2);
if (cliArgs.length > 0 && cliArgs[0] !== "--stdio") {
  try {
    process.exitCode = runCli(cliArgs);
  } catch (e) {
    process.stderr.write(`Error: ${e.message}\n`);
    process.exitCode = 1;
  }
} else {
  startMcpStdioServer();
}

function text(s) { return { content: [{ type: "text", text: s }] }; }

function startMcpStdioServer() {
  const AGENT = defaultAgent();

  const TOOLS = {
    baton_status: {
      description: "Check if a baton (handoff state) exists for this project and get a one-glance summary. Call this at session start.",
      inputSchema: { type: "object", properties: { project: { type: "string", description: "Project root path (default: cwd)" } } },
      handler(args) { return text(batonStatus(args)); },
    },
    baton_pick_up: {
      description: "PICK UP THE BATON. Returns the full current handoff state + recent history so you continue exactly where the previous agent (or session) stopped. Call this before doing any work if a baton might exist.",
      inputSchema: { type: "object", properties: { project: { type: "string" } } },
      handler(args) { return text(batonPickUp(args, AGENT)); },
    },
    baton_pass: {
      description: "PASS THE BATON. Record where you're stopping so the next agent/session continues seamlessly. Merges with existing state — pass only the fields you want to update. Rewrites HANDOFF.md.",
      inputSchema: {
        type: "object",
        properties: {
          project: { type: "string" },
          task: { type: "string", description: "Short title of the work" },
          goal: { type: "string", description: "The overall objective" },
          status: { type: "string", enum: ["in_progress", "blocked", "done"] },
          handoffNote: { type: "string", description: "CRITICAL: exactly where you stopped and why — the thing that dies with your context otherwise" },
          done: { type: "array", items: { type: "string" }, description: "Completed items (appended)" },
          next: { type: "array", items: { type: "string" }, description: "Concrete next steps (replaces)" },
          openQuestions: { type: "array", items: { type: "string" } },
          watchOut: { type: "array", items: { type: "string" }, description: "Gotchas learned (appended)" },
          files: { type: "array", items: { type: "string" }, description: "Key files as 'path — why it matters' (replaces)" },
        },
        required: ["handoffNote"],
      },
      handler(args) { return text(batonPass(args, AGENT)); },
    },
    baton_log: {
      description: "Drop a lightweight progress breadcrumb into the ledger without a full baton pass. Use for mid-task milestones.",
      inputSchema: { type: "object", properties: { project: { type: "string" }, note: { type: "string" } }, required: ["note"] },
      handler(args) { return text(batonLog(args, AGENT)); },
    },
    baton_history: {
      description: "Read the recent handoff/progress ledger for this project.",
      inputSchema: { type: "object", properties: { project: { type: "string" }, limit: { type: "integer", minimum: 1 } } },
      handler(args) { return text(batonHistory(args)); },
    },
    baton_init: {
      description: "Set up Baton for a project: create .baton/ and bridge CLAUDE.md <-> AGENTS.md (symlink) so both Claude Code and Codex read the same instructions.",
      inputSchema: { type: "object", properties: { project: { type: "string" } } },
      handler(args) { return text(batonInit(args, AGENT)); },
    },
  };

  function reply(id, result) { send({ jsonrpc: "2.0", id, result }); }
  function replyErr(id, code, message) { send({ jsonrpc: "2.0", id, error: { code, message } }); }
  function send(obj) { process.stdout.write(JSON.stringify(obj) + "\n"); }

  function handle(msg) {
    const { id, method, params } = msg;
    if (method === "initialize") {
      return reply(id, { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: SERVER_NAME, version: SERVER_VERSION } });
    }
    if (method === "notifications/initialized" || method?.startsWith("notifications/")) return;
    if (method === "ping") return reply(id, {});
    if (method === "tools/list") {
      return reply(id, { tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema })) });
    }
    if (method === "tools/call") {
      const t = TOOLS[params?.name];
      if (!t) return replyErr(id, -32602, `Unknown tool: ${params?.name}`);
      try { return reply(id, t.handler(params.arguments || {})); }
      catch (e) { log("tool error:", params.name); return reply(id, { content: [{ type: "text", text: `Error: ${e.message}` }], isError: true }); }
    }
    if (id !== undefined) replyErr(id, -32601, `Method not found: ${method}`);
  }

  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try { handle(JSON.parse(line)); }
      catch { log("bad json line: invalid request"); }
    }
  });
  process.stdin.on("end", () => process.exit(0));
  log(`baton ${SERVER_VERSION} up as agent="${AGENT}"`);
  if (process.stdin.isTTY && process.stdout.isTTY) {
    log(`Tip: install the Baton skill in one line: npx skills add ${REPO_SLUG}`);
    log(`Tip: auto-register the MCP server in detected agents: npx -y ${NPX_SPEC} install`);
  }
}
