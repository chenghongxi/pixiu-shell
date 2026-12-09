const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.resolve(__dirname, "../src-tauri/src");
const contract = require("./fixtures/ipc-contract.json");
const walk = (directory) =>
  fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const name = path.join(directory, entry.name);
    return entry.isDirectory() ? walk(name) : name.endsWith(".rs") ? [name] : [];
  });
const sources = walk(root).map((name) => ({
  name: path.relative(root, name).replaceAll("\\", "/"),
  text: fs.readFileSync(name, "utf8"),
}));
const read = (name) => sources.find((source) => source.name === name).text;

test("native commands match the documented names and frontend arguments", () => {
  const commands = {};
  for (const { name, text } of sources.filter((source) => source.name.startsWith("ipc/"))) {
    const pattern = /#\[tauri::command\]\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)\s*\(([\s\S]*?)\)/g;
    for (const match of text.matchAll(pattern)) {
      assert.equal(commands[match[1]], undefined, `duplicate command in ${name}`);
      commands[match[1]] = [...match[2].matchAll(/(?:^|,)\s*(?:mut\s+)?(\w+)\s*:/g)]
        .map((argument) => argument[1])
        .filter((argument) => argument !== "state" && argument !== "app");
    }
  }
  assert.ok(Object.keys(contract).length >= 76);
  assert.deepEqual(commands, contract);
  const registry = read("ipc/registry.rs").match(/generate_handler!\[([\s\S]*?)\]/)[1];
  const registered = [...registry.matchAll(/\b\w+::(\w+)/g)].map((match) => match[1]);
  assert.equal(new Set(registered).size, Object.keys(contract).length);
  assert.deepEqual(registered.sort(), Object.keys(contract).sort());
});

test("Tauri and native dialogs stay at the desktop boundary", () => {
  for (const { name, text } of sources.filter((source) => /^(features|infra|storage)\//.test(source.name))) {
    assert.doesNotMatch(text, /\b(?:tauri|rfd)::/, name);
    assert.doesNotMatch(text, /\bAppState\b/, name);
  }
});

test("IPC has no database access and SQL stays out of services and parsers", () => {
  for (const { name, text } of sources) {
    if (name.startsWith("ipc/")) {
      assert.doesNotMatch(text, /\b(?:rusqlite|storage)::/, name);
    }
    if (name.startsWith("ipc/") || name.endsWith("/service.rs") || name.includes("/importers/")) {
      assert.doesNotMatch(text, /\b(?:SELECT .+ FROM|INSERT INTO|DELETE FROM|CREATE TABLE|UPDATE \w+ SET)\b/, name);
    }
    if (name.includes("/importers/")) {
      assert.doesNotMatch(text, /\b(?:rusqlite|storage|repository)::/, name);
    }
  }
});

test("feature implementations remain private behind explicit facades", () => {
  for (const { name, text } of sources.filter((source) => source.name.startsWith("features/"))) {
    assert.doesNotMatch(text, /\bfeatures::\w+::(?:repository|service|pool|runs|importers|keys|session|probe)::/, name);
    if (name.endsWith("/mod.rs")) {
      assert.doesNotMatch(text, /pub(?:\([^)]*\))?\s+use[^;]*::\*/, name);
      assert.doesNotMatch(text, /pub(?:\([^)]*\))?\s+mod\s+(?:repository|service|pool|runs)\s*;/, name);
      assert.doesNotMatch(text, /pub(?:\([^)]*\))?\s+use\s+repository::/, name);
    }
  }
  const flatFiles = fs.readdirSync(root).filter((name) => name.endsWith(".rs")).sort();
  assert.deepEqual(flatFiles, ["lib.rs", "main.rs"]);
});

test("infrastructure can share host models but cannot call feature services", () => {
  const allowed = new Set(["hosts::LocalHost"]);
  for (const { name, text } of sources.filter((source) => source.name.startsWith("infra/"))) {
    assert.doesNotMatch(text, /\bfeatures::\{/, name);
    for (const reference of text.matchAll(/\bfeatures::(\w+)::(\w+)/g)) {
      assert.ok(allowed.has(`${reference[1]}::${reference[2]}`), `${name}: ${reference[0]}`);
    }
  }
});

test("workspace refresh and desktop exit share complete cleanup", () => {
  const state = read("app/state.rs");
  for (const call of ["self.ai.cancel_all()", "self.files.reset()", "self.monitor.reset()", "self.capture.reset()", "self.terminal.reset()"]) {
    assert.ok(state.includes(call), `missing cleanup: ${call}`);
  }
  assert.match(read("ipc/workspace.rs"), /state\.reset_workspace\(\)/);
  assert.match(state, /async fn shutdown[\s\S]*self\.reset_workspace\(\)/);
  assert.match(read("app/bootstrap.rs"), /state\.shutdown\(\)/);
  assert.doesNotMatch(read("features/files/operations.rs"), /\bstatic\s+POOL\b/);
});
