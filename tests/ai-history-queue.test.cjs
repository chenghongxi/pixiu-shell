const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

function createHarness() {
  const source = fs.readFileSync(path.join(__dirname, "../src/lib/ai-history.ts"), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const calls = [];
  const timers = new Map();
  let nextTimer = 0;
  const exports = {};
  const context = {
    exports,
    require(name) {
      if (name !== "@/lib/api") throw new Error(`Unexpected import: ${name}`);
      return { command: async (name, args) => {
        calls.push({ name, args });
        if (name === "ai_history_list") return { days: 30, items: [], total: 0, page: 1 };
        if (name === "ai_history_update") return true;
      } };
    },
    setTimeout(callback) { const id = ++nextTimer; timers.set(id, callback); return id; },
    clearTimeout(id) { timers.delete(id); },
    window: { dispatchEvent() {} },
    CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } },
  };
  vm.runInNewContext(code, context);
  return { history: exports, calls, timers };
}

function conversation(content) {
  return { id: "session", target: null, hostName: "", title: "test", messages: [{ id: "message", role: "user", content }], updatedAt: 0 };
}

test("listing flushes the latest pending conversation before reading", async () => {
  const { history, calls, timers } = createHarness();
  history.scheduleAiHistory(conversation("first"), assert.fail);
  history.scheduleAiHistory(conversation("latest"), assert.fail);
  assert.equal(timers.size, 1);
  await history.listAiHistory();
  assert.deepEqual(calls.map((call) => call.name), ["ai_history_create", "ai_history_list"]);
  assert.equal(calls[0].args.item.messages[0].content, "latest");
  assert.equal(timers.size, 0);
});

test("deleting cancels the pending save", async () => {
  const { history, calls, timers } = createHarness();
  history.scheduleAiHistory(conversation("pending"), assert.fail);
  await history.deleteAiHistory("session");
  assert.deepEqual(calls.map((call) => call.name), ["ai_history_delete"]);
  assert.equal(timers.size, 0);
});

test("changing retention flushes pending updates first", async () => {
  const { history, calls } = createHarness();
  history.scheduleAiHistory(conversation("pending"), assert.fail);
  await history.setAiHistoryRetention(7);
  assert.deepEqual(calls.map((call) => call.name), ["ai_history_create", "ai_history_retention"]);
});
