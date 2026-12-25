// stdio smoke tests for the Baton MCP server. Zero dependencies — Node's built-in runner.
// Run: npm test   (Node >= 18)

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  rmSync,
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  lstatSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER = fileURLToPath(new URL("../server.mjs", import.meta.url));
const SKILL_CLI = fileURLToPath(new URL("../skills/baton/scripts/baton.mjs", import.meta.url));
const SKILL_MD = fileURLToPath(new URL("../skills/baton/SKILL.md", import.meta.url));

/** Check once whether the OS/user allows creating file symlinks. */
function canCreateSymlinks() {
  const dir = mkdtempSync(join(tmpdir(), "baton-symcheck-"));
  try {
    writeFileSync(join(dir, "a.txt"), "x");
    symlinkSync("a.txt", join(dir, "b.txt"));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const SYMLINKS_SUPPORTED = canCreateSymlinks();

/** Minimal newline-delimited JSON-RPC client over the server's stdio. */
function connect(extraEnv = {}) {
  const proc = spawn(process.execPath, [SERVER], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...extraEnv },
  });
  const pending = new Map();
  let buf = "";
  let stderr = "";
  let nextId = 0;

  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const resolve = pending.get(msg.id);
      if (resolve) {
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timeout waiting for ${method}`));
      }, 5000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  return {
    proc,
    rpc,
    getStderr: () => stderr,
    close: () => proc.kill(),
  };
}

test("initialize returns serverInfo", async () => {
  const c = connect();
  try {
    const res = await c.rpc("initialize", {});
    assert.equal(res.result.serverInfo.name, "baton");
    assert.equal(res.result.serverInfo.version, "0.2.0");
    assert.ok(res.result.protocolVersion, "protocolVersion present");
  } finally {
    c.close();
  }
});

test("tools/list exposes exactly the six baton verbs", async () => {
  const c = connect();
  try {
    await c.rpc("initialize", {});
    const res = await c.rpc("tools/list", {});
    const names = res.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "baton_history",
      "baton_init",
      "baton_log",
      "baton_pass",
      "baton_pick_up",
      "baton_status",
    ]);
  } finally {
    c.close();
  }
});

test("baton_status reports missing baton before first pass and summary after pass", async () => {
  const dir = mkdtempSync(join(tmpdir(), "baton-status-"));
  const c = connect({ BATON_AGENT: "claude-code" });
  try {
    await c.rpc("initialize", {});

    const empty = await c.rpc("tools/call", {
      name: "baton_status",
      arguments: { project: dir },
    });
    assert.match(empty.result.content[0].text, /No baton yet/);

    await c.rpc("tools/call", {
      name: "baton_pass",
      arguments: {
        project: dir,
        task: "status-check",
        status: "in_progress",
        handoffNote: "wired core routes",
        next: ["add integration tests", "update docs"],
      },
    });

    const active = await c.rpc("tools/call", {
      name: "baton_status",
      arguments: { project: dir },
    });
    const text = active.result.content[0].text;
    assert.match(text, /Baton for "status-check"/);
    assert.match(text, /status=in_progress/);
    assert.match(text, /last handed off by claude-code/);
    assert.match(text, /pass #1/);
    assert.match(text, /add integration tests \| update docs/);
  } finally {
    c.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("baton_pass then baton_pick_up round-trips handoff state across agents", async () => {
  const dir = mkdtempSync(join(tmpdir(), "baton-smoke-"));
  const agentA = connect({ BATON_AGENT: "claude-code" });
  const agentB = connect({ BATON_AGENT: "codex" });
  try {
    await agentA.rpc("initialize", {});
    await agentB.rpc("initialize", {});

    const emptyPick = await agentB.rpc("tools/call", {
      name: "baton_pick_up",
      arguments: { project: dir },
    });
    assert.match(emptyPick.result.content[0].text, /No baton to pick up/);

    const note = "stopped after wiring the parser; next: hook up the CLI";
    const passed = await agentA.rpc("tools/call", {
      name: "baton_pass",
      arguments: {
        project: dir,
        task: "smoke",
        goal: "ship CLI",
        handoffNote: note,
        next: ["hook up the CLI"],
      },
    });
    assert.match(passed.result.content[0].text, /BATON PASSED by claude-code/);
    assert.ok(existsSync(join(dir, "HANDOFF.md")), "HANDOFF.md written");
    assert.ok(existsSync(join(dir, ".baton", "baton.json")), "baton.json written");

    const picked = await agentB.rpc("tools/call", {
      name: "baton_pick_up",
      arguments: { project: dir },
    });
    const text = picked.result.content[0].text;
    assert.match(text, /BATON PICKED UP by codex/);
    assert.match(text, /stopped after wiring the parser/);
    assert.match(text, /hook up the CLI/);
    assert.match(text, /\[claude-code\] pass:/);
    assert.match(text, /\[codex\] pick_up/);
  } finally {
    agentA.close();
    agentB.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("baton_pass enforces append-vs-replace merge semantics across passes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "baton-merge-"));
  const c = connect({ BATON_AGENT: "agent-merge" });
  try {
    await c.rpc("initialize", {});

    await c.rpc("tools/call", {
      name: "baton_pass",
      arguments: {
        project: dir,
        task: "relay-feature",
        goal: "complete relay protocol tests",
        status: "in_progress",
        handoffNote: "finished pass 1",
        done: ["wrote schema"],
        next: ["write parser", "write cli"],
        openQuestions: ["support yaml?"],
        watchOut: ["stdout must stay protocol-only"],
        files: ["server.mjs — core MCP handler"],
      },
    });

    // Pass 2: omit task/goal/files (preserved), append done/watchOut, replace next/openQuestions
    await c.rpc("tools/call", {
      name: "baton_pass",
      arguments: {
        project: dir,
        status: "blocked",
        handoffNote: "blocked on review after pass 2",
        done: ["wrote parser"],
        next: ["write cli"],
        openQuestions: [],
        watchOut: ["symlinks require dev mode on windows"],
      },
    });

    const state2 = JSON.parse(readFileSync(join(dir, ".baton", "baton.json"), "utf8"));
    assert.equal(state2.passCount, 2);
    assert.equal(state2.task, "relay-feature", "omitted task preserved");
    assert.equal(state2.goal, "complete relay protocol tests", "omitted goal preserved");
    assert.equal(state2.status, "blocked");
    assert.equal(state2.handoffNote, "blocked on review after pass 2");
    assert.deepEqual(state2.done, ["wrote schema", "wrote parser"], "done appends");
    assert.deepEqual(
      state2.watchOut,
      ["stdout must stay protocol-only", "symlinks require dev mode on windows"],
      "watchOut appends",
    );
    assert.deepEqual(state2.next, ["write cli"], "next replaces");
    assert.deepEqual(state2.openQuestions, [], "openQuestions replaces");
    assert.deepEqual(state2.files, ["server.mjs — core MCP handler"], "omitted files preserved");

    // Pass 3: explicitly replace files and mark done
    await c.rpc("tools/call", {
      name: "baton_pass",
      arguments: {
        project: dir,
        status: "done",
        handoffNote: "all steps finished",
        done: ["wrote cli"],
        next: [],
        files: ["test/smoke.test.mjs — full suite"],
      },
    });

    const state3 = JSON.parse(readFileSync(join(dir, ".baton", "baton.json"), "utf8"));
    assert.equal(state3.passCount, 3);
    assert.equal(state3.status, "done");
    assert.deepEqual(state3.done, ["wrote schema", "wrote parser", "wrote cli"]);
    assert.deepEqual(state3.next, []);
    assert.deepEqual(state3.files, ["test/smoke.test.mjs — full suite"], "files replaces when passed");

    const handoffMd = readFileSync(join(dir, "HANDOFF.md"), "utf8");
    assert.match(handoffMd, /wrote schema/);
    assert.match(handoffMd, /wrote cli/);
    assert.match(handoffMd, /test\/smoke\.test\.mjs — full suite/);
    assert.doesNotMatch(handoffMd, /server\.mjs — core MCP handler/);
  } finally {
    c.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("baton_log and baton_history record breadcrumbs and honor limit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "baton-log-"));
  const c = connect({ BATON_AGENT: "logger-bot" });
  try {
    await c.rpc("initialize", {});

    const emptyHist = await c.rpc("tools/call", {
      name: "baton_history",
      arguments: { project: dir },
    });
    assert.equal(emptyHist.result.content[0].text, "Empty ledger.");

    for (const note of ["milestone 1", "milestone 2", "milestone 3"]) {
      const logged = await c.rpc("tools/call", {
        name: "baton_log",
        arguments: { project: dir, note },
      });
      assert.equal(logged.result.content[0].text, `Logged by logger-bot: ${note}`);
    }

    const fullHist = await c.rpc("tools/call", {
      name: "baton_history",
      arguments: { project: dir },
    });
    const fullLines = fullHist.result.content[0].text.split("\n");
    assert.equal(fullLines.length, 3);
    assert.match(fullLines[0], /\[logger-bot\] log: milestone 1/);
    assert.match(fullLines[2], /\[logger-bot\] log: milestone 3/);

    const limitedHist = await c.rpc("tools/call", {
      name: "baton_history",
      arguments: { project: dir, limit: 2 },
    });
    const limitedLines = limitedHist.result.content[0].text.split("\n");
    assert.equal(limitedLines.length, 2);
    assert.match(limitedLines[0], /milestone 2/);
    assert.match(limitedLines[1], /milestone 3/);
  } finally {
    c.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("baton_init initializes .baton/, logs init, and safely handles existing real instruction files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "baton-init-both-"));
  const c = connect({ BATON_AGENT: "init-agent" });
  try {
    writeFileSync(join(dir, "CLAUDE.md"), "# Claude instructions\n");
    writeFileSync(join(dir, "AGENTS.md"), "# Agent instructions\n");

    await c.rpc("initialize", {});
    const res = await c.rpc("tools/call", {
      name: "baton_init",
      arguments: { project: dir },
    });
    const text = res.result.content[0].text;
    assert.ok(!res.result.isError, "init should succeed when both files exist");
    assert.match(text, /Baton initialized/);
    assert.match(text, /both CLAUDE\.md and AGENTS\.md exist as real files/);
    assert.ok(existsSync(join(dir, ".baton")), ".baton dir created");

    // Existing instruction files must remain untouched
    assert.equal(readFileSync(join(dir, "CLAUDE.md"), "utf8"), "# Claude instructions\n");
    assert.equal(readFileSync(join(dir, "AGENTS.md"), "utf8"), "# Agent instructions\n");

    // Verify init event was written to the ledger
    const hist = await c.rpc("tools/call", {
      name: "baton_history",
      arguments: { project: dir },
    });
    assert.match(hist.result.content[0].text, /\[init-agent\] init$/);
  } finally {
    c.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("baton_init bridges fresh instruction files via symlink (or fails cleanly when OS blocks symlinks)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "baton-init-fresh-"));
  const c = connect({ BATON_AGENT: "init-agent" });
  try {
    await c.rpc("initialize", {});
    const res = await c.rpc("tools/call", {
      name: "baton_init",
      arguments: { project: dir },
    });
    assert.ok(existsSync(join(dir, ".baton")), ".baton dir created");

    if (SYMLINKS_SUPPORTED) {
      assert.ok(!res.result.isError);
      assert.match(res.result.content[0].text, /created CLAUDE\.md \+ AGENTS\.md symlink/);
      assert.ok(existsSync(join(dir, "CLAUDE.md")));
      assert.ok(lstatSync(join(dir, "AGENTS.md")).isSymbolicLink());

      const rerun = await c.rpc("tools/call", {
        name: "baton_init",
        arguments: { project: dir },
      });
      assert.match(rerun.result.content[0].text, /AGENTS\.md already links -> CLAUDE\.md/);
    } else {
      assert.equal(res.result.isError, true, "returns structured tool error when OS denies symlink");
      assert.match(res.result.content[0].text, /Error:/);
      // Server remains healthy after catching the tool error
      const ping = await c.rpc("ping", {});
      assert.deepEqual(ping.result, {});
    }
  } finally {
    c.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("corrupt baton.json and malformed ledger lines are handled gracefully and recover on baton_pass", async () => {
  const dir = mkdtempSync(join(tmpdir(), "baton-corrupt-"));
  const c = connect({ BATON_AGENT: "recovery-agent" });
  try {
    mkdirSync(join(dir, ".baton"), { recursive: true });
    writeFileSync(join(dir, ".baton", "baton.json"), "{corrupt json without closing brace");
    writeFileSync(
      join(dir, ".baton", "ledger.jsonl"),
      `not-json-line\n${JSON.stringify({ t: "2026-11-27T00:00:00Z", agent: "prev", event: "log", note: "survived" })}\n`,
    );

    await c.rpc("initialize", {});

    // status and pick_up treat corrupt baton.json as absent instead of crashing
    const statusBefore = await c.rpc("tools/call", {
      name: "baton_status",
      arguments: { project: dir },
    });
    assert.match(statusBefore.result.content[0].text, /No baton yet/);

    const pickBefore = await c.rpc("tools/call", {
      name: "baton_pick_up",
      arguments: { project: dir },
    });
    assert.match(pickBefore.result.content[0].text, /No baton to pick up/);
    assert.match(c.getStderr(), /corrupt baton\.json:/);

    // history skips malformed JSONL lines and preserves valid entries
    const histBefore = await c.rpc("tools/call", {
      name: "baton_history",
      arguments: { project: dir },
    });
    assert.match(histBefore.result.content[0].text, /\[prev\] log: survived/);

    // baton_pass recovers by writing a fresh valid baton.json and HANDOFF.md
    const recovered = await c.rpc("tools/call", {
      name: "baton_pass",
      arguments: {
        project: dir,
        task: "recovered-task",
        handoffNote: "recovered from corrupt state",
        next: ["verify recovery"],
      },
    });
    assert.match(recovered.result.content[0].text, /pass #1/);

    const parsed = JSON.parse(readFileSync(join(dir, ".baton", "baton.json"), "utf8"));
    assert.equal(parsed.task, "recovered-task");
    assert.equal(parsed.passCount, 1);

    const statusAfter = await c.rpc("tools/call", {
      name: "baton_status",
      arguments: { project: dir },
    });
    assert.match(statusAfter.result.content[0].text, /Baton for "recovered-task"/);

    const pickAfter = await c.rpc("tools/call", {
      name: "baton_pick_up",
      arguments: { project: dir },
    });
    assert.match(pickAfter.result.content[0].text, /recovered from corrupt state/);
  } finally {
    c.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unknown tool is a clean JSON-RPC error", async () => {
  const c = connect();
  try {
    await c.rpc("initialize", {});
    const res = await c.rpc("tools/call", { name: "baton_nope", arguments: {} });
    assert.ok(res.error, "error field present");
    assert.match(res.error.message, /Unknown tool/);
  } finally {
    c.close();
  }
});

test("skills/baton/SKILL.md has valid skills.sh frontmatter and concise instructions", () => {
  const raw = readFileSync(SKILL_MD, "utf8");
  const fm = raw.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(fm, "YAML frontmatter present");
  assert.match(fm[1], /^name:\s*baton$/m);
  const desc = fm[1].match(/^description:\s*(.+)$/m);
  assert.ok(desc, "description field present");
  assert.match(desc[1], /^Use when /);
  assert.ok(desc[1].length <= 1024, "description fits within 1024 chars");
  assert.match(raw, /scripts\/baton\.mjs/);
  assert.match(raw, /baton_pick_up/);
  assert.match(raw, /baton_pass/);
});

test("standalone skill CLI interoperates seamlessly with MCP stdio server", async () => {
  const dir = mkdtempSync(join(tmpdir(), "baton-interop-"));
  const mcp = connect({ BATON_AGENT: "codex" });
  try {
    const help = spawnSync(process.execPath, [SERVER, "--help"], { encoding: "utf8" });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /npx skills add timurabi3\/baton-mcp-agent-handoff/);

    const ver = spawnSync(process.execPath, [SKILL_CLI, "--version"], { encoding: "utf8" });
    assert.equal(ver.status, 0);
    assert.equal(ver.stdout.trim(), "0.2.0");

    // Pass from standalone skill CLI
    const passCli = spawnSync(
      process.execPath,
      [
        SKILL_CLI,
        "pass",
        "--project", dir,
        "--agent", "claude-code",
        "--task", "skill-interop",
        "--goal", "verify CLI + MCP parity",
        "--note", "passed from bundled skill CLI",
        "--done", "created SKILL.md",
        "--next", "pick up via MCP",
        "--watch-out", "preserve custom configs",
        "--file", "skills/baton/SKILL.md — agent skill",
      ],
      { encoding: "utf8" },
    );
    assert.equal(passCli.status, 0, passCli.stderr);
    assert.match(passCli.stdout, /BATON PASSED by claude-code \(pass #1/);

    // Pick up from MCP server
    await mcp.rpc("initialize", {});
    const pickedMcp = await mcp.rpc("tools/call", {
      name: "baton_pick_up",
      arguments: { project: dir },
    });
    assert.match(pickedMcp.result.content[0].text, /passed from bundled skill CLI/);
    assert.match(pickedMcp.result.content[0].text, /created SKILL\.md/);

    // Pass back from MCP server and pick up via standalone CLI
    await mcp.rpc("tools/call", {
      name: "baton_pass",
      arguments: {
        project: dir,
        status: "done",
        handoffNote: "finished from MCP",
        done: ["verified MCP roundtrip"],
        next: [],
      },
    });

    const pickedCli = spawnSync(
      process.execPath,
      [SKILL_CLI, "pick-up", "--project", dir, "--agent", "cursor"],
      { encoding: "utf8" },
    );
    assert.equal(pickedCli.status, 0, pickedCli.stderr);
    assert.match(pickedCli.stdout, /BATON PICKED UP by cursor/);
    assert.match(pickedCli.stdout, /finished from MCP/);
    assert.match(pickedCli.stdout, /verified MCP roundtrip/);
    assert.match(pickedCli.stdout, /\[codex\] pass:/);
  } finally {
    mcp.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI install supports dry-run, multi-agent config patching, custom preservation, and uninstall", () => {
  const fakeHome = mkdtempSync(join(tmpdir(), "baton-home-"));
  try {
    // Seed realistic existing configs across multiple agents
    writeFileSync(
      join(fakeHome, ".claude.json"),
      JSON.stringify({ mcpServers: { other: { command: "echo" } }, theme: "dark" }, null, 2),
    );
    mkdirSync(join(fakeHome, ".codex"), { recursive: true });
    writeFileSync(
      join(fakeHome, ".codex", "config.toml"),
      `model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "echo"\n`,
    );
    mkdirSync(join(fakeHome, ".cursor"), { recursive: true });
    mkdirSync(join(fakeHome, ".gemini", "antigravity"), { recursive: true });
    mkdirSync(join(fakeHome, ".config", "opencode"), { recursive: true });
    writeFileSync(
      join(fakeHome, ".config", "opencode", "opencode.json"),
      JSON.stringify({ mcp: { baton: { type: "local", command: ["node", "/custom/server.mjs"] } } }, null, 2),
    );

    // 1. Dry-run writes nothing
    const dry = spawnSync(
      process.execPath,
      [SERVER, "install", "--home", fakeHome, "--dry-run", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(dry.status, 0, dry.stderr);
    const dryReport = JSON.parse(dry.stdout);
    assert.equal(dryReport.dryRun, true);
    assert.ok(!existsSync(join(fakeHome, ".cursor", "mcp.json")), "dry-run must not create files");

    // 2. Real install configures detected agents and preserves custom opencode config
    const run1 = spawnSync(
      process.execPath,
      [SERVER, "install", "--home", fakeHome, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(run1.status, 0, run1.stderr);
    const r1 = JSON.parse(run1.stdout);
    const byAgent = Object.fromEntries(r1.results.map((x) => [x.agent, x]));
    assert.equal(byAgent["claude-code"].status, "installed");
    assert.equal(byAgent["codex"].status, "installed");
    assert.equal(byAgent["cursor"].status, "installed");
    assert.equal(byAgent["antigravity"].status, "installed");
    assert.equal(byAgent["opencode"].status, "already_configured");
    assert.equal(byAgent["opencode"].custom, true);

    // Verify existing entries were preserved
    const claudeCfg = JSON.parse(readFileSync(join(fakeHome, ".claude.json"), "utf8"));
    assert.equal(claudeCfg.theme, "dark");
    assert.deepEqual(claudeCfg.mcpServers.other, { command: "echo" });
    assert.equal(claudeCfg.mcpServers.baton.env.BATON_AGENT, "claude-code");

    const codexToml = readFileSync(join(fakeHome, ".codex", "config.toml"), "utf8");
    assert.match(codexToml, /\[mcp_servers\.other\]/);
    assert.match(codexToml, /\[mcp_servers\.baton\]/);
    assert.match(codexToml, /github:timurabi3\/baton-mcp-agent-handoff/);

    const opencodeCfg = JSON.parse(readFileSync(join(fakeHome, ".config", "opencode", "opencode.json"), "utf8"));
    assert.deepEqual(opencodeCfg.mcp.baton.command, ["node", "/custom/server.mjs"], "custom config untouched");

    // 3. Re-running is idempotent
    const run2 = spawnSync(
      process.execPath,
      [SERVER, "install", "--home", fakeHome, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(run2.status, 0, run2.stderr);
    const r2 = JSON.parse(run2.stdout);
    for (const item of r2.results) {
      assert.equal(item.status, "already_configured", `${item.agent} idempotent`);
    }

    // 4. Uninstall cleanly removes only baton while preserving sibling servers
    const uninst = spawnSync(
      process.execPath,
      [SERVER, "install", "--home", fakeHome, "--uninstall", "--agent", "claude-code,codex", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(uninst.status, 0, uninst.stderr);
    const claudeAfter = JSON.parse(readFileSync(join(fakeHome, ".claude.json"), "utf8"));
    assert.equal(claudeAfter.mcpServers.baton, undefined);
    assert.deepEqual(claudeAfter.mcpServers.other, { command: "echo" });
    const codexAfter = readFileSync(join(fakeHome, ".codex", "config.toml"), "utf8");
    assert.doesNotMatch(codexAfter, /\[mcp_servers\.baton\]/);
    assert.match(codexAfter, /\[mcp_servers\.other\]/);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
