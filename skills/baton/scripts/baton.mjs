#!/usr/bin/env node
// Baton — shared on-disk relay baton + zero-dependency CLI & MCP auto-installer.
// Works standalone inside `skills/baton/scripts/baton.mjs` (installed via `npx skills add`)
// and is also imported by the root MCP stdio server (`server.mjs`).

import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SERVER_NAME = "baton";
export const SERVER_VERSION = "0.2.0";
export const PROTOCOL_VERSION = "2024-11-05";
export const REPO_SLUG = "timurabi3/baton-mcp-agent-handoff";
export const NPX_SPEC = `github:${REPO_SLUG}`;

// --- identity & path helpers -----------------------------------------------
export function defaultAgent(override) {
  return override || process.env.BATON_AGENT || "unknown-agent";
}

export function projectRoot(args = {}) {
  const p = args.project || process.env.BATON_PROJECT || process.cwd();
  return resolve(p);
}

export function batonDir(root) { return join(root, ".baton"); }
export function statePath(root) { return join(batonDir(root), "baton.json"); }
export function ledgerPath(root) { return join(batonDir(root), "ledger.jsonl"); }
export function handoffPath(root) { return join(root, "HANDOFF.md"); }

export const log = (...a) => process.stderr.write(`[baton] ${a.join(" ")}\n`);
const nowISO = () => new Date().toISOString();

// --- state io --------------------------------------------------------------
export function ensureDir(root) {
  const d = batonDir(root);
  if (!existsSync(d)) mkdirSync(d, { recursive: true });
}

export function loadState(root) {
  const p = statePath(root);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    log("corrupt baton.json:", e.message);
    return null;
  }
}

export function saveState(root, s) {
  ensureDir(root);
  writeFileSync(statePath(root), JSON.stringify(s, null, 2));
}

export function appendLedger(root, entry) {
  ensureDir(root);
  appendFileSync(ledgerPath(root), JSON.stringify(entry) + "\n");
}

export function readLedger(root, limit = 20) {
  const p = ledgerPath(root);
  if (!existsSync(p)) return [];
  const lines = readFileSync(p, "utf8").split("\n").filter(Boolean);
  return lines
    .slice(-limit)
    .map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    })
    .filter(Boolean);
}

// --- HANDOFF.md human-readable mirror --------------------------------------
export function renderHandoff(s) {
  const list = (arr) => (arr && arr.length ? arr.map((x) => `- ${x}`).join("\n") : "_(none)_");
  return `# 🏃 HANDOFF — ${s.task || "untitled"}

> Auto-written by **Baton**. Any agent (Claude Code / Codex) reads this to continue where the last one stopped.
> **Do not hand-edit while an agent is mid-task** — call \`baton_pass\` instead.

| | |
|---|---|
| **Status** | ${s.status || "in_progress"} |
| **Last agent** | ${s.lastAgent || "?"} |
| **Updated** | ${s.updatedAt || "?"} |
| **Baton #** | ${s.passCount ?? 0} |

## 🎯 Goal
${s.goal || "_(not set)_"}

## 🛑 Where it stopped (read this first)
${s.handoffNote || "_(no note)_"}

## ✅ Done
${list(s.done)}

## ⏭️ Next steps (pick up here)
${list(s.next)}

## ❓ Open questions
${list(s.openQuestions)}

## ⚠️ Watch out (gotchas learned)
${list(s.watchOut)}

## 📂 Key files
${list(s.files)}

---
*Pick up the baton:* call \`baton_pick_up\` (MCP) or just read this file. *Pass it back:* \`baton_pass\`.
`;
}

// --- instruction-file bridge (CLAUDE.md <-> AGENTS.md) ---------------------
export function bridgeInstructions(root) {
  const claude = join(root, "CLAUDE.md");
  const agents = join(root, "AGENTS.md");
  const results = [];
  const isLink = (p) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };

  if (existsSync(claude) && !existsSync(agents)) {
    symlinkSync("CLAUDE.md", agents);
    results.push("AGENTS.md -> CLAUDE.md (symlink created)");
  } else if (existsSync(agents) && !existsSync(claude)) {
    symlinkSync("AGENTS.md", claude);
    results.push("CLAUDE.md -> AGENTS.md (symlink created)");
  } else if (!existsSync(claude) && !existsSync(agents)) {
    const stub = `# Project instructions (shared by Claude Code + Codex)\n\n> Baton-managed. This file is read by both agents. Its twin is a symlink.\n> Live handoff state is in ./HANDOFF.md and ./.baton/.\n`;
    writeFileSync(claude, stub);
    symlinkSync("CLAUDE.md", agents);
    results.push("created CLAUDE.md + AGENTS.md symlink");
  } else {
    if (isLink(agents)) results.push(`AGENTS.md already links -> ${readlinkSync(agents)}`);
    else if (isLink(claude)) results.push(`CLAUDE.md already links -> ${readlinkSync(claude)}`);
    else results.push("⚠️ both CLAUDE.md and AGENTS.md exist as real files — not merging automatically. Reconcile by hand, then delete one and re-run baton_init.");
  }
  return results;
}

// --- core Baton operations (shared by MCP tools & CLI) ---------------------
export function batonStatus(args = {}) {
  const root = projectRoot(args);
  const s = loadState(root);
  if (!s) {
    return `No baton yet for ${root}.\nStart one with baton_pass when you begin work, or baton_init to set up the shared folder.`;
  }
  return `Baton for "${s.task}" — status=${s.status}, last handed off by ${s.lastAgent} at ${s.updatedAt} (pass #${s.passCount}).\nNext: ${(s.next || []).slice(0, 3).join(" | ") || "(none listed)"}\nCall baton_pick_up for the full picture.`;
}

export function batonPickUp(args = {}, agentOverride) {
  const agent = defaultAgent(agentOverride || args.agent);
  const root = projectRoot(args);
  const s = loadState(root);
  if (!s) {
    return `No baton to pick up for ${root}. This is a fresh start — do the work, then baton_pass to record where you leave off.`;
  }
  appendLedger(root, { t: nowISO(), agent, event: "pick_up", pass: s.passCount });
  const hist = readLedger(root, 8)
    .map((e) => `  ${e.t} [${e.agent}] ${e.event}${e.note ? ": " + e.note : ""}`)
    .join("\n");
  return `🏃 BATON PICKED UP by ${agent}.\n\n${renderHandoff(s)}\n\n---\nRecent ledger:\n${hist}`;
}

export function batonPass(args = {}, agentOverride) {
  const agent = defaultAgent(agentOverride || args.agent);
  if (!args.handoffNote || !String(args.handoffNote).trim()) {
    throw new Error("handoffNote is required (pass --note \"...\").");
  }
  const root = projectRoot(args);
  const prev = loadState(root) || { passCount: 0, done: [], watchOut: [] };
  const s = {
    task: args.task ?? prev.task ?? "untitled",
    goal: args.goal ?? prev.goal ?? "",
    status: args.status ?? prev.status ?? "in_progress",
    handoffNote: args.handoffNote,
    done: [...(prev.done || []), ...(args.done || [])],
    next: args.next ?? prev.next ?? [],
    openQuestions: args.openQuestions ?? prev.openQuestions ?? [],
    watchOut: [...(prev.watchOut || []), ...(args.watchOut || [])],
    files: args.files ?? prev.files ?? [],
    lastAgent: agent,
    updatedAt: nowISO(),
    passCount: (prev.passCount || 0) + 1,
  };
  saveState(root, s);
  writeFileSync(handoffPath(root), renderHandoff(s));
  appendLedger(root, { t: s.updatedAt, agent, event: "pass", pass: s.passCount, note: args.handoffNote });
  return `🏃 BATON PASSED by ${agent} (pass #${s.passCount}, status=${s.status}).\nHANDOFF.md + .baton/ updated. Next agent: call baton_pick_up.`;
}

export function batonLog(args = {}, agentOverride) {
  const agent = defaultAgent(agentOverride || args.agent);
  if (!args.note || !String(args.note).trim()) {
    throw new Error("note is required (pass a message after `log`).");
  }
  const root = projectRoot(args);
  appendLedger(root, { t: nowISO(), agent, event: "log", note: args.note });
  return `Logged by ${agent}: ${args.note}`;
}

export function batonHistory(args = {}) {
  const root = projectRoot(args);
  const entries = readLedger(root, args.limit || 25);
  if (!entries.length) return "Empty ledger.";
  return entries
    .map((e) => `${e.t} [${e.agent}] ${e.event}${e.note ? ": " + e.note : ""}`)
    .join("\n");
}

export function batonInit(args = {}, agentOverride) {
  const agent = defaultAgent(agentOverride || args.agent);
  const root = projectRoot(args);
  ensureDir(root);
  const bridged = bridgeInstructions(root);
  appendLedger(root, { t: nowISO(), agent, event: "init" });
  return `Baton initialized at ${root}\n- .baton/ ready\n- ${bridged.join("\n- ")}`;
}

// --- MCP auto-installer for detected AI coding agents ----------------------
function atomicWriteFile(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.baton-tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, filePath);
}

function claudeDesktopConfigPath(home, platform) {
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  }
  if (platform === "win32") {
    const appData = process.env.APPDATA || join(home, "AppData", "Roaming");
    return join(appData, "Claude", "claude_desktop_config.json");
  }
  return join(home, ".config", "Claude", "claude_desktop_config.json");
}

export function getAgentTargets(home = homedir(), platform = process.platform) {
  const cdConfig = claudeDesktopConfigPath(home, platform);
  return [
    {
      id: "claude-code",
      label: "Claude Code",
      format: "json-mcpServers",
      detect: () => existsSync(join(home, ".claude.json")) || existsSync(join(home, ".claude")),
      configPath: join(home, ".claude.json"),
      entry: {
        type: "stdio",
        command: "npx",
        args: ["-y", NPX_SPEC],
        env: { BATON_AGENT: "claude-code" },
      },
    },
    {
      id: "codex",
      label: "Codex",
      format: "toml-codex",
      detect: () => existsSync(join(home, ".codex")),
      configPath: join(home, ".codex", "config.toml"),
      agentTag: "codex",
    },
    {
      id: "cursor",
      label: "Cursor",
      format: "json-mcpServers",
      detect: () => existsSync(join(home, ".cursor")),
      configPath: join(home, ".cursor", "mcp.json"),
      entry: {
        command: "npx",
        args: ["-y", NPX_SPEC],
        env: { BATON_AGENT: "cursor" },
      },
    },
    {
      id: "windsurf",
      label: "Windsurf",
      format: "json-mcpServers",
      detect: () => existsSync(join(home, ".codeium", "windsurf")),
      configPath: join(home, ".codeium", "windsurf", "mcp_config.json"),
      entry: {
        command: "npx",
        args: ["-y", NPX_SPEC],
        env: { BATON_AGENT: "windsurf" },
      },
    },
    {
      id: "antigravity",
      label: "Antigravity",
      format: "json-mcpServers",
      detect: () => existsSync(join(home, ".gemini", "antigravity")),
      configPath: join(home, ".gemini", "antigravity", "mcp_config.json"),
      entry: {
        command: "npx",
        args: ["-y", NPX_SPEC],
        env: { BATON_AGENT: "antigravity" },
      },
    },
    {
      id: "gemini-cli",
      label: "Gemini CLI",
      format: "json-mcpServers",
      detect: () => existsSync(join(home, ".gemini", "settings.json")),
      configPath: join(home, ".gemini", "settings.json"),
      entry: {
        command: "npx",
        args: ["-y", NPX_SPEC],
        env: { BATON_AGENT: "gemini-cli" },
      },
    },
    {
      id: "opencode",
      label: "OpenCode",
      format: "json-opencode",
      detect: () => existsSync(join(home, ".config", "opencode")),
      configPath: join(home, ".config", "opencode", "opencode.json"),
      entry: {
        type: "local",
        command: ["npx", "-y", NPX_SPEC],
        enabled: true,
        environment: { BATON_AGENT: "opencode" },
      },
    },
    {
      id: "claude-desktop",
      label: "Claude Desktop",
      format: "json-mcpServers",
      detect: () => existsSync(dirname(cdConfig)),
      configPath: cdConfig,
      entry: {
        command: "npx",
        args: ["-y", NPX_SPEC],
        env: { BATON_AGENT: "claude-desktop" },
      },
    },
  ];
}

function codexTomlBlock(agentTag) {
  return [
    "[mcp_servers.baton]",
    `command = "npx"`,
    `args = ["-y", "${NPX_SPEC}"]`,
    `env = { BATON_AGENT = "${agentTag}" }`,
  ].join("\n");
}

function patchCodexToml(raw, { uninstall, force, agentTag }) {
  const sectionRe = /^\[mcp_servers\.baton\][ \t]*\r?\n(?:(?!\[)[^\r\n]*(?:\r?\n|$))*/m;
  const hasSection = sectionRe.test(raw);
  const desired = codexTomlBlock(agentTag);

  if (uninstall) {
    if (!hasSection) return { status: "not_found", next: raw };
    const cleaned = raw.replace(sectionRe, "").replace(/\n{3,}/g, "\n\n").trimEnd();
    return { status: "removed", next: cleaned ? cleaned + "\n" : "" };
  }

  if (hasSection) {
    const existing = raw.match(sectionRe)[0].trim();
    if (existing === desired) return { status: "already_configured", next: raw };
    if (!force) return { status: "already_configured", next: raw, custom: true };
    const updated = raw.replace(sectionRe, desired + "\n");
    return { status: "updated", next: updated };
  }

  const sep = raw.length === 0 ? "" : raw.endsWith("\n\n") ? "" : raw.endsWith("\n") ? "\n" : "\n\n";
  return { status: "installed", next: `${raw}${sep}${desired}\n` };
}

function patchJsonConfig(raw, { rootKey, entry, uninstall, force }) {
  let data = {};
  if (raw.trim().length > 0) {
    try {
      data = JSON.parse(raw);
    } catch (e) {
      return { status: "error", error: `invalid JSON (${e.message})` };
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { status: "error", error: "top-level JSON value is not an object" };
    }
  }

  const container = data[rootKey];
  const hasExisting = Boolean(container && typeof container === "object" && !Array.isArray(container) && Object.prototype.hasOwnProperty.call(container, "baton"));

  if (uninstall) {
    if (!hasExisting) return { status: "not_found", next: raw };
    delete data[rootKey].baton;
    return { status: "removed", next: JSON.stringify(data, null, 2) + "\n" };
  }

  if (hasExisting) {
    if (JSON.stringify(container.baton) === JSON.stringify(entry)) {
      return { status: "already_configured", next: raw };
    }
    if (!force) {
      return { status: "already_configured", next: raw, custom: true };
    }
    data[rootKey].baton = entry;
    return { status: "updated", next: JSON.stringify(data, null, 2) + "\n" };
  }

  if (!data[rootKey] || typeof data[rootKey] !== "object" || Array.isArray(data[rootKey])) {
    data[rootKey] = {};
  }
  data[rootKey].baton = entry;
  return { status: "installed", next: JSON.stringify(data, null, 2) + "\n" };
}

export function installMcp(options = {}) {
  const home = options.home || homedir();
  const platform = options.platform || process.platform;
  const dryRun = Boolean(options.dryRun);
  const uninstall = Boolean(options.uninstall);
  const force = Boolean(options.force);
  const targets = getAgentTargets(home, platform);

  let selected;
  if (options.agents && options.agents.length > 0) {
    const wanted = new Set(options.agents.map((a) => a.toLowerCase()));
    const known = new Set(targets.map((t) => t.id));
    for (const w of wanted) {
      if (!known.has(w)) {
        throw new Error(`Unknown agent "${w}". Supported: ${[...known].join(", ")}`);
      }
    }
    selected = targets.filter((t) => wanted.has(t.id));
  } else if (options.all) {
    selected = targets;
  } else {
    selected = targets.filter((t) => t.detect());
  }

  const results = [];
  for (const t of selected) {
    const existed = existsSync(t.configPath);
    if (uninstall && !existed) {
      results.push({ agent: t.id, label: t.label, path: t.configPath, status: "not_found" });
      continue;
    }
    const raw = existed ? readFileSync(t.configPath, "utf8") : "";
    let outcome;
    if (t.format === "toml-codex") {
      outcome = patchCodexToml(raw, { uninstall, force, agentTag: t.agentTag });
    } else if (t.format === "json-opencode") {
      outcome = patchJsonConfig(raw, { rootKey: "mcp", entry: t.entry, uninstall, force });
    } else {
      outcome = patchJsonConfig(raw, { rootKey: "mcpServers", entry: t.entry, uninstall, force });
    }

    const willWrite = ["installed", "updated", "removed"].includes(outcome.status);
    if (willWrite && !dryRun) {
      atomicWriteFile(t.configPath, outcome.next);
    }

    results.push({
      agent: t.id,
      label: t.label,
      path: t.configPath,
      status: dryRun && willWrite ? `would_${outcome.status.replace(/ed$/, "")}` : outcome.status,
      ...(outcome.custom ? { custom: true } : {}),
      ...(outcome.error ? { error: outcome.error } : {}),
    });
  }

  return { dryRun, uninstall, results };
}

// --- CLI argument parser & runner ------------------------------------------
function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  const multi = new Set(["done", "next", "open-question", "watch-out", "file", "agent"]);

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok.startsWith("-") || tok === "-") {
      positionals.push(tok);
      continue;
    }
    if (tok === "-h" || tok === "--help") { flags.help = true; continue; }
    if (tok === "-v" || tok === "--version") { flags.version = true; continue; }
    if (tok === "--dry-run") { flags.dryRun = true; continue; }
    if (tok === "--uninstall") { flags.uninstall = true; continue; }
    if (tok === "--force") { flags.force = true; continue; }
    if (tok === "--all") { flags.all = true; continue; }
    if (tok === "--json") { flags.json = true; continue; }
    if (tok === "--clear-next") { flags.clearNext = true; continue; }
    if (tok === "--clear-questions") { flags.clearQuestions = true; continue; }
    if (tok === "--clear-files") { flags.clearFiles = true; continue; }

    let key, val;
    const eq = tok.indexOf("=");
    if (eq > 0) {
      key = tok.slice(2, eq);
      val = tok.slice(eq + 1);
    } else if (tok.startsWith("--")) {
      key = tok.slice(2);
      val = argv[++i];
      if (val === undefined) throw new Error(`Missing value for --${key}`);
    } else if (tok === "-p") {
      key = "project";
      val = argv[++i];
    } else if (tok === "-a") {
      key = "agent";
      val = argv[++i];
    } else if (tok === "-n") {
      key = "note";
      val = argv[++i];
    } else {
      throw new Error(`Unknown flag: ${tok}`);
    }

    if (multi.has(key)) {
      flags[key] = flags[key] || [];
      if (key === "agent" && val.includes(",")) {
        flags[key].push(...val.split(",").map((s) => s.trim()).filter(Boolean));
      } else {
        flags[key].push(val);
      }
    } else {
      flags[key] = val;
    }
  }
  return { positionals, flags };
}

export function usageText() {
  return `Baton v${SERVER_VERSION} — shared relay baton for AI coding agents

One-line skill install (skills.sh):
  npx skills add ${REPO_SLUG}

One-line MCP auto-setup (Claude Code, Codex, Cursor, Windsurf, Antigravity, Gemini CLI, OpenCode, Claude Desktop):
  npx -y ${NPX_SPEC} install

CLI usage:
  baton install [--agent claude-code,codex] [--all] [--dry-run] [--force] [--uninstall] [--json]
  baton status  [--project <dir>]
  baton pick-up [--project <dir>] [--agent <name>]
  baton pass    --note "<where you stopped>" [--task "..."] [--goal "..."]
                [--status in_progress|blocked|done] [--done "..."] [--next "..."]
                [--watch-out "..."] [--open-question "..."] [--file "path — why"]
                [--project <dir>] [--agent <name>]
  baton log     "<breadcrumb note>" [--project <dir>] [--agent <name>]
  baton history [--limit <n>] [--project <dir>]
  baton init    [--project <dir>] [--agent <name>]

MCP stdio server mode:
  Run with no arguments (piped stdin/stdout) to start the JSON-RPC 2.0 MCP server.
`;
}

export function runCli(argv, io = { stdout: process.stdout, stderr: process.stderr }) {
  const { positionals, flags } = parseArgs(argv);
  const cmd = positionals[0];

  if (flags.version || cmd === "version") {
    io.stdout.write(`${SERVER_VERSION}\n`);
    return 0;
  }
  if (flags.help || !cmd || cmd === "help") {
    io.stdout.write(usageText());
    return 0;
  }

  const singleAgent = Array.isArray(flags.agent) ? flags.agent[0] : flags.agent;

  switch (cmd) {
    case "status":
      io.stdout.write(batonStatus({ project: flags.project }) + "\n");
      return 0;

    case "pick-up":
    case "pickup":
      io.stdout.write(batonPickUp({ project: flags.project }, singleAgent) + "\n");
      return 0;

    case "pass": {
      let args = {};
      if (flags["json-input"]) {
        args = JSON.parse(flags["json-input"]);
      }
      const handoffNote = flags.note ?? args.handoffNote ?? positionals.slice(1).join(" ");
      const merged = {
        ...args,
        project: flags.project ?? args.project,
        task: flags.task ?? args.task,
        goal: flags.goal ?? args.goal,
        status: flags.status ?? args.status,
        handoffNote,
        ...(flags.done ? { done: flags.done } : {}),
        ...(flags.next ? { next: flags.next } : flags.clearNext ? { next: [] } : {}),
        ...(flags["open-question"] ? { openQuestions: flags["open-question"] } : flags.clearQuestions ? { openQuestions: [] } : {}),
        ...(flags["watch-out"] ? { watchOut: flags["watch-out"] } : {}),
        ...(flags.file ? { files: flags.file } : flags.clearFiles ? { files: [] } : {}),
      };
      io.stdout.write(batonPass(merged, singleAgent) + "\n");
      return 0;
    }

    case "log": {
      const note = flags.note || positionals.slice(1).join(" ");
      io.stdout.write(batonLog({ project: flags.project, note }, singleAgent) + "\n");
      return 0;
    }

    case "history": {
      const limit = flags.limit ? Number(flags.limit) : undefined;
      io.stdout.write(batonHistory({ project: flags.project, limit }) + "\n");
      return 0;
    }

    case "init":
      io.stdout.write(batonInit({ project: flags.project }, singleAgent) + "\n");
      return 0;

    case "install":
    case "setup": {
      const report = installMcp({
        home: flags.home,
        agents: flags.agent,
        all: flags.all,
        dryRun: flags.dryRun,
        uninstall: flags.uninstall,
        force: flags.force,
      });
      if (flags.json) {
        io.stdout.write(JSON.stringify(report, null, 2) + "\n");
      } else if (report.results.length === 0) {
        io.stdout.write(
          `No supported AI coding agent config directories were detected.\n` +
          `Pass --agent claude-code,codex,cursor,windsurf,antigravity,gemini-cli,opencode,claude-desktop or --all to create configs explicitly.\n` +
          `Skill one-liner: npx skills add ${REPO_SLUG}\n`,
        );
      } else {
        const header = report.dryRun ? "Baton MCP setup (dry run):" : report.uninstall ? "Baton MCP uninstall:" : "Baton MCP setup:";
        const lines = [header];
        for (const r of report.results) {
          const extra = r.custom ? " (custom config kept — pass --force to overwrite)" : r.error ? ` (${r.error})` : "";
          lines.push(`  - ${r.label} [${r.agent}]: ${r.status}${extra}\n    ${r.path}`);
        }
        if (!report.uninstall) {
          lines.push(`\nRestart your agent(s) to load the baton MCP tools.`);
          lines.push(`Skill one-liner (skills.sh): npx skills add ${REPO_SLUG}`);
        }
        io.stdout.write(lines.join("\n") + "\n");
      }
      return report.results.some((r) => r.status === "error") ? 1 : 0;
    }

    default:
      throw new Error(`Unknown command "${cmd}". Run with --help to see available commands.`);
  }
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectRun()) {
  try {
    process.exitCode = runCli(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`Error: ${e.message}\n`);
    process.exitCode = 1;
  }
}
