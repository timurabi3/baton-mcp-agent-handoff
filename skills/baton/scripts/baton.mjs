#!/usr/bin/env node
// Baton — shared on-disk relay baton + zero-dependency CLI & MCP auto-installer.
// Works standalone inside `skills/baton/scripts/baton.mjs` (installed via `npx skills add`)
// and is also imported by the root MCP stdio server (`server.mjs`).

import {
  accessSync,
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  mkdtempSync,
  openSync,
  rmSync,
  unlinkSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readSync,
  readlinkSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SERVER_NAME = "baton";
export const SERVER_VERSION = "0.2.1";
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
  mkdirSync(batonDir(root), { recursive: true, mode: 0o700 });
}

function regularFile(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error(`Expected a regular file at ${path}`);
  return stat;
}

function checkLists(value) {
  for (const key of ["done", "next", "watchOut", "openQuestions", "files"]) {
    if (value[key] !== undefined &&
        (!Array.isArray(value[key]) || value[key].some(item => typeof item !== "string"))) {
      throw new Error(`${key} must be an array of strings.`);
    }
  }
}

export function loadState(root) {
  const path = statePath(root);
  if (!regularFile(path)) return null;
  const raw = readFileSync(path, "utf8");
  try {
    const state = JSON.parse(raw);
    if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error();
    if (state.passCount !== undefined &&
        (!Number.isSafeInteger(state.passCount) || state.passCount < 0)) throw new Error();
    checkLists(state);
    return state;
  } catch {
    // SyntaxError messages can contain fragments of a private handoff.
    log("corrupt baton.json: invalid state. A new pass will save a recovery copy.");
    return null;
  }
}

// Keep the lock across the read, merge, both renames and append. A timestamp
// alone cannot distinguish a crashed writer from a slow one on another host.
function withPassLock(root, operation) {
  ensureDir(root);
  const path = join(batonDir(root), ".pass.lock");
  const until = performance.now() + 10000;
  const delay = new Int32Array(new SharedArrayBuffer(4));
  let fd;
  while (fd === undefined) {
    try {
      fd = openSync(path, "wx", 0o600);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (performance.now() >= until) {
        throw new Error(`Another pass holds ${path}. Verify the writer has stopped before moving its lock.`);
      }
      Atomics.wait(delay, 0, 0, 16);
    }
  }
  try {
    writeFileSync(fd, JSON.stringify({ host: hostname(), pid: process.pid, started: nowISO() }));
    return operation();
  } finally {
    try {
      const current = lstatSync(path, { throwIfNoEntry: false });
      const held = fstatSync(fd);
      if (current && held.dev === current.dev && held.ino === current.ino) unlinkSync(path);
    } finally { closeSync(fd); }
  }
}

// Prepare complete files on their own filesystems. Readers see either the old
// or the new file. Retain the previous bytes until every operation succeeds.
function replaceFiles(entries, finish = () => {}) {
  const staged = [];
  try {
    for (const [path, content] of entries) {
      const previous = regularFile(path);
      if (previous) accessSync(path, constants.W_OK);
      const dir = mkdtempSync(join(dirname(path), ".baton-write-"));
      const item = { dir, path, previous, next: join(dir, "next"), saved: join(dir, "original") };
      staged.push(item);
      if (previous && entries.length > 1) copyFileSync(path, item.saved);
      writeFileSync(item.next, content, { mode: 0o600, flag: "wx" });
      if (previous) chmodSync(item.next, previous.mode & 0o777);
    }
    for (const item of staged) {
      const current = regularFile(item.path);
      if (current?.ino !== item.previous?.ino || current?.ctimeMs !== item.previous?.ctimeMs) {
        throw new Error(`File changed during the write: ${item.path}`);
      }
      renameSync(item.next, item.path);
      item.published = true;
    }
    finish();
  } catch (error) {
    for (const item of staged.reverse()) {
      if (!item.published) continue;
      try {
        if (item.previous) renameSync(item.saved, item.path);
        else unlinkSync(item.path);
      } catch {
        item.keep = true;
        log("Rollback incomplete. Inspect", item.dir);
      }
    }
    throw error;
  } finally {
    for (const item of staged) {
      if (!item.keep) rmSync(item.dir, { recursive: true, force: true });
    }
  }
}

export function saveState(root, state) {
  withPassLock(root, () => replaceFiles([[statePath(root), JSON.stringify(state, null, 2)]]));
}

export function appendLedger(root, entry) {
  ensureDir(root);
  const path = ledgerPath(root);
  const previous = regularFile(path);
  // A crash may leave an incomplete line. Never join a new record to it.
  let prefix = "";
  if (previous?.size) {
    const fd = openSync(path, "r");
    try {
      const last = Buffer.alloc(1);
      readSync(fd, last, 0, 1, previous.size - 1);
      if (last[0] !== 10) prefix = "\n";
    } finally { closeSync(fd); }
  }
  appendFileSync(path, prefix + JSON.stringify(entry) + "\n", { mode: 0o600 });
}

export function readLedger(root, limit = 20) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("limit must be a positive integer.");
  const path = ledgerPath(root);
  let end = regularFile(path)?.size;
  if (!end) return [];
  const fd = openSync(path, "r");
  const rows = [];
  const fragments = [];
  function readLine() {
    // Decode after assembly. A chunk may end in the middle of a UTF-8 character.
    const line = Buffer.concat(fragments.reverse()).toString("utf8");
    fragments.length = 0;
    if (!line) return;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === "object" && !Array.isArray(row)) rows.push(row);
    } catch { /* An interrupted entry is not a history item. */ }
  }
  try {
    while (end > 0 && rows.length < limit) {
      const block = Buffer.alloc(Math.min(16384, end));
      end -= block.length;
      let right = readSync(fd, block, 0, block.length, end);
      for (let i = right - 1; i >= 0 && rows.length < limit; i--) {
        if (block[i] !== 10) continue;
        fragments.push(block.subarray(i + 1, right));
        readLine();
        right = i;
      }
      fragments.push(block.subarray(0, right));
    }
    if (rows.length < limit) readLine();
    return rows.reverse();
  } finally { closeSync(fd); }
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
  if (typeof args.handoffNote !== "string" || !args.handoffNote.trim()) {
    throw new Error('handoffNote is required (pass --note "...").');
  }
  checkLists(args);
  for (const key of ["task", "goal", "status"]) {
    if (args[key] !== undefined && typeof args[key] !== "string") {
      throw new Error(`${key} must be a string.`);
    }
  }
  if (args.status !== undefined && !["in_progress", "blocked", "done"].includes(args.status)) {
    throw new Error("status must be in_progress, blocked or done.");
  }
  const root = projectRoot(args);
  return withPassLock(root, () => {
    const prev = loadState(root);
    const mirror = regularFile(handoffPath(root));
    regularFile(ledgerPath(root));
    if (!prev && (mirror || regularFile(statePath(root)))) {
      const dir = mkdtempSync(join(batonDir(root), "recovery-"));
      writeFileSync(join(dir, ".gitignore"), "*\n", { mode: 0o600 });
      if (regularFile(statePath(root))) copyFileSync(statePath(root), join(dir, "baton.json"));
      if (mirror) copyFileSync(handoffPath(root), join(dir, "HANDOFF.md"));
      log("Previous handoff saved in", dir);
    }
    const s = {
      ...prev,
      task: args.task ?? prev?.task ?? "untitled",
      goal: args.goal ?? prev?.goal ?? "",
      status: args.status ?? prev?.status ?? "in_progress",
      handoffNote: args.handoffNote,
      done: [...(prev?.done || []), ...(args.done || [])],
      next: args.next ?? prev?.next ?? [],
      openQuestions: args.openQuestions ?? prev?.openQuestions ?? [],
      watchOut: [...(prev?.watchOut || []), ...(args.watchOut || [])],
      files: args.files ?? prev?.files ?? [],
      lastAgent: agent,
      updatedAt: nowISO(),
      passCount: (prev?.passCount ?? 0) + 1,
    };
    replaceFiles([
      [handoffPath(root), renderHandoff(s)],
      [statePath(root), JSON.stringify(s, null, 2)],
    ], () => appendLedger(root, { t: s.updatedAt, agent, event: "pass", pass: s.passCount, note: s.handoffNote }));
    return `🏃 BATON PASSED by ${agent} (pass #${s.passCount}, status=${s.status}).\nHANDOFF.md + .baton/ updated. Next agent: call baton_pick_up.`;
  });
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
  const entries = readLedger(root, args.limit ?? 25);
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
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  replaceFiles([[filePath, content]]);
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
  const sectionRe = /^[ \t]*\[mcp_servers\.baton\][ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)(?:(?![ \t]*\[)[^\r\n]+(?:\r?\n|$)|\r?\n)*/m;
  const hasSection = sectionRe.test(raw);
  const desired = codexTomlBlock(agentTag);

  if (uninstall) {
    if (!hasSection) return { status: "not_found", next: raw };
    const cleaned = raw.replace(sectionRe, "").trimEnd();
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
    } catch {
      return { status: "error", error: "invalid JSON" };
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { status: "error", error: "top-level JSON value is not an object" };
    }
  }

  const container = data[rootKey];
  if (container !== undefined && (!container || typeof container !== "object" || Array.isArray(container))) {
    return { status: "error", error: `${rootKey} must be an object` };
  }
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

  if (container === undefined) {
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
    try {
      const existed = regularFile(t.configPath);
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

      const preview = { installed: "would_install", updated: "would_update", removed: "would_remove" }[outcome.status];
      if (preview && !dryRun) {
        const current = regularFile(t.configPath);
        if (current?.ino !== existed?.ino || current?.ctimeMs !== existed?.ctimeMs) {
          throw new Error("Agent config changed during installation");
        }
        atomicWriteFile(t.configPath, outcome.next);
      }

      results.push({
        agent: t.id,
        label: t.label,
        path: t.configPath,
        status: dryRun && preview ? preview : outcome.status,
        ...(outcome.custom ? { custom: true } : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
      });
    } catch (error) {
      // One unavailable or linked config must not prevent setup for other clients.
      results.push({ agent: t.id, label: t.label, path: t.configPath, status: "error", error: error.message });
    }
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
        try { args = JSON.parse(flags["json-input"]); }
        catch { throw new Error("Invalid JSON in --json-input."); }
        if (!args || typeof args !== "object" || Array.isArray(args)) {
          throw new Error("--json-input must be an object.");
        }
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
      const limit = flags.limit !== undefined ? Number(flags.limit) : undefined;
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
