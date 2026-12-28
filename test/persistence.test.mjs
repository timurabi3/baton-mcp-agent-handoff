import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import {
  batonPass, batonStatus, handoffPath, installMcp, ledgerPath, loadState,
  readLedger, renderHandoff, statePath,
} from "../skills/baton/scripts/baton.mjs";

function fixture(t) {
  const project = mkdtempSync(join(tmpdir(), "baton-test-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  return project;
}

const get = (path) => readFileSync(path, "utf8");
const note = { handoffNote: "new work" };
const unix = { skip: process.platform === "win32" };

test("parallel passes never replace a sibling's changes or leave a stale mirror", async t => {
  const project = fixture(t);
  const gate = new SharedArrayBuffer(4);
  const script = new URL("../skills/baton/scripts/baton.mjs", import.meta.url).href;
  const count = 6;
  const rounds = 8;
  const workers = Array.from({ length: count }, (_, index) => new Worker(`
    const { parentPort, workerData: {project, script, gate, index, rounds} } = require("node:worker_threads");
    import(script).then(({batonPass}) => {
      parentPort.postMessage("ready");
      Atomics.wait(new Int32Array(gate), 0, 0, 15000);
      for (let i = 0; i < rounds; i++) {
        const name = index + "-" + i;
        batonPass({project, handoffNote: name, done: [name]}, "writer-" + index);
      }
    });
  `, { eval: true, workerData: { project, script, gate, index, rounds } }));
  t.after(() => Promise.all(workers.map(w => w.terminate())));
  const finished = Promise.all(workers.map(w => once(w, "exit")));
  await Promise.all(workers.map(w => once(w, "message")));
  Atomics.store(new Int32Array(gate), 0, 1);
  Atomics.notify(new Int32Array(gate), 0);
  assert.deepEqual((await finished).flat(), Array(count).fill(0));
  const state = loadState(project);
  assert.equal(state.passCount, count * rounds);
  assert.equal(new Set(state.done).size, count * rounds);
  assert.equal(get(handoffPath(project)), renderHandoff(state));
  assert.deepEqual(readLedger(project, 100).map(e => e.pass),
    Array.from({ length: count * rounds }, (_, i) => i + 1));
});

test("corrupt JSON and the last useful mirror survive a recovery pass", t => {
  const project = fixture(t);
  batonPass({ project, handoffNote: "previous work" });
  const old = get(handoffPath(project));
  writeFileSync(statePath(project), "private-fixture broken");
  assert.match(batonStatus({ project }), /No baton/);
  batonPass({ project, ...note });
  assert.equal(loadState(project).passCount, 1);
  const dir = join(project, ".baton");
  const backups = readdirSync(dir).filter(name => name.startsWith("recovery-"));
  assert.equal(backups.length, 1);
  const backup = join(dir, backups[0]);
  assert.equal(get(join(backup, "baton.json")), "private-fixture broken");
  assert.equal(get(join(backup, "HANDOFF.md")), old);
  if (process.platform !== "win32") assert.equal(lstatSync(backup).mode & 0o077, 0);
});

test("invalid list input cannot split strings or partially replace the saved handoff", t => {
  const project = fixture(t);
  batonPass({ project, ...note });
  const saved = get(statePath(project));
  for (const fields of [{ done: "one" }, { next: "two" }, { files: [42] }, { watchOut: {} }]) {
    assert.throws(() => batonPass({ project, ...note, ...fields }), /array of strings/);
    assert.equal(get(statePath(project)), saved);
  }
  assert.equal(readLedger(project).length, 1);
});

test("a read error is not an empty project", t => {
  const project = fixture(t);
  mkdirSync(statePath(project), { recursive: true });
  assert.throws(() => loadState(project));
});

for (const path of [handoffPath, ledgerPath]) {
  test("an invalid " + path.name + " cannot advance the pass number", t => {
    const project = fixture(t);
    batonPass({ project, ...note });
    const saved = get(statePath(project));
    renameSync(path(project), join(project, "old"));
    mkdirSync(path(project));
    assert.throws(() => batonPass({ project, handoffNote: "do not save" }));
    assert.equal(get(statePath(project)), saved);
    assert.ok(!existsSync(join(project, ".baton", ".pass.lock")));
  });
}

test("a symlinked mirror cannot overwrite an unrelated document", unix, t => {
  const project = fixture(t);
  const target = join(project, "untouched.md");
  writeFileSync(target, "before");
  symlinkSync(target, handoffPath(project));
  assert.throws(() => batonPass({ project, ...note }));
  assert.equal(get(target), "before");
  assert.ok(lstatSync(handoffPath(project)).isSymbolicLink());
  assert.ok(!existsSync(statePath(project)));
});

test("new shared state stays private, existing file access is preserved", unix, t => {
  const project = fixture(t);
  const old = process.umask(0o022);
  try {
    batonPass({ project, ...note });
    for (const path of [statePath, handoffPath, ledgerPath]) {
      assert.equal(lstatSync(path(project)).mode & 0o777, 0o600);
    }
    chmodSync(statePath(project), 0o640);
    batonPass({ project, ...note });
    assert.equal(lstatSync(statePath(project)).mode & 0o777, 0o640);
  } finally { process.umask(old); }
});

test("installer never widens private config permissions", unix, t => {
  const home = fixture(t);
  const file = join(home, ".claude.json");
  writeFileSync(file, "{}", { mode: 0o600 });
  const old = process.umask(0o022);
  try {
    installMcp({ home, agents: ["claude-code"] });
    assert.equal(lstatSync(file).mode & 0o777, 0o600);
  } finally { process.umask(old); }
});

test("invalid agent config is preserved and diagnostic messages omit its contents", t => {
  const home = fixture(t);
  const file = join(home, ".claude.json");
  for (const raw of ["private-fixture broken", '{"mcpServers":["other"]}']) {
    writeFileSync(file, raw);
    const { results } = installMcp({ home, agents: ["claude-code"] });
    assert.equal(results[0].status, "error");
    assert.doesNotMatch(results[0].error, /private-fixture/);
    assert.equal(get(file), raw);
  }
});

test("uninstall leaves indented neighboring TOML sections intact", t => {
  const home = fixture(t);
  mkdirSync(join(home, ".codex"));
  const file = join(home, ".codex", "config.toml");
  const other = '  [mcp_servers.other]\n  command = "echo"\n';
  writeFileSync(file, '[mcp_servers.baton]\ncommand = "npx"\n\n' + other);
  const { results } = installMcp({ home, agents: ["codex"], uninstall: true });
  assert.equal(results[0].status, "removed");
  assert.equal(get(file), other);
});

test("failed ledger append rolls back both files and releases the lock", async t => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const project = fixture(t);
  batonPass({ project, handoffNote: "known good" });
  const paths = [statePath(project), handoffPath(project), ledgerPath(project)];
  const saved = paths.map(get);
  const original = fs.appendFileSync;
  try {
    fs.appendFileSync = () => { throw new Error("test disk full"); };
    syncBuiltinESMExports();
    assert.throws(() => batonPass({ project, ...note }), /test disk full/);
  } finally {
    fs.appendFileSync = original;
    syncBuiltinESMExports();
  }
  assert.deepEqual(paths.map(get), saved);
  assert.deepEqual(readdirSync(join(project, ".baton")).sort(), ["baton.json", "ledger.jsonl"]);
  batonPass({ project, ...note });
  assert.equal(loadState(project).passCount, 2);
});

test("incomplete ledger records do not consume the next good entry or its history slot", t => {
  const project = fixture(t);
  const path = ledgerPath(project);
  batonPass({ project, handoffNote: "intact" });
  writeFileSync(path, get(path) + '{"t":"partial');
  batonPass({ project, handoffNote: "after restart" });
  assert.deepEqual(readLedger(project, 2).map(row => row.note), ["intact", "after restart"]);
});

test("ledger tails preserve unicode across chunk boundaries and reject invalid limits", t => {
  const project = fixture(t);
  const text = "こんにちは 🌍".repeat(9000);
  batonPass({ project, handoffNote: text });
  batonPass({ project, ...note });
  assert.deepEqual(readLedger(project, 2).map(row => row.note), [text, note.handoffNote]);
  for (const limit of [-1, 0, NaN, 1.5]) assert.throws(() => readLedger(project, limit), /positive integer/);
});

test("new agent configuration cannot overwrite an existing symbolic link", unix, t => {
  const home = fixture(t);
  const path = join(home, ".claude.json");
  const target = join(home, "linked.json");
  writeFileSync(target, "{}");
  symlinkSync(target, path);
  const report = installMcp({ home, agents: ["claude-code", "cursor"] });
  assert.equal(report.results.find(r => r.agent === "claude-code").status, "error");
  assert.equal(report.results.find(r => r.agent === "cursor").status, "installed");
  assert.ok(lstatSync(path).isSymbolicLink());
  assert.equal(get(target), "{}");
});

test("dry runs describe update and removal without changing client files", t => {
  const home = fixture(t);
  const path = join(home, ".claude.json");
  const original = '{"mcpServers":{"baton":{"command":"other"}}}';
  writeFileSync(path, original);
  for (const [options, expected] of [[{ force: true }, "would_update"], [{ uninstall: true }, "would_remove"]]) {
    const { results } = installMcp({ home, agents: ["claude-code"], dryRun: true, ...options });
    assert.equal(results[0].status, expected);
    assert.equal(get(path), original);
  }
});

test("the first pass preserves a pre-existing human handoff and ignores recovery files in Git", t => {
  const project = fixture(t);
  writeFileSync(handoffPath(project), "human instructions");
  batonPass({ project, ...note });
  const dir = join(project, ".baton");
  const backup = readdirSync(dir).find(name => name.startsWith("recovery-"));
  assert.ok(backup);
  assert.equal(get(join(dir, backup, "HANDOFF.md")), "human instructions");
  assert.equal(get(join(dir, backup, ".gitignore")).trim(), "*");
});

test("install and removal leave unrelated multiple blank lines unchanged", t => {
  const home = fixture(t);
  mkdirSync(join(home, ".codex"));
  const file = join(home, ".codex", "config.toml");
  const before = 'title = "fixture"\n\n\n[other]\nkey = "value"\n';
  writeFileSync(file, before);
  installMcp({ home, agents: ["codex"] });
  installMcp({ home, agents: ["codex"], uninstall: true });
  assert.equal(get(file), before);
});

test("invalid status or non-text notes never reach storage", t => {
  const project = fixture(t);
  assert.throws(() => batonPass({ project, ...note, status: "go" }), /status/);
  assert.throws(() => batonPass({ project, handoffNote: ["one"] }), /handoffNote/);
  assert.equal(loadState(project), null);
});
