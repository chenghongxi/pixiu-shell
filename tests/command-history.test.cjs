const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

function loadCommandHistory({ desktop }) {
  const source = fs.readFileSync(
    path.join(__dirname, "../src/lib/command-history.ts"),
    "utf8",
  );
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const calls = [];
  const store = new Map();
  let nextUuid = 1;
  const exports = {};
  const context = {
    exports,
    require(name) {
      if (name !== "@/lib/api") throw new Error(`Unexpected import: ${name}`);
      return {
        desktop,
        command: async (cmd, args) => {
          calls.push({ cmd, args });
          return [];
        },
      };
    },
    localStorage: {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => store.set(key, value),
    },
    crypto: {
      randomUUID: () => `id-${nextUuid++}`,
    },
  };
  vm.runInNewContext(code, context);
  return { history: exports, calls };
}

function loadTerminalCommand() {
  const source = fs.readFileSync(
    path.join(__dirname, "../src/lib/terminal-command.ts"),
    "utf8",
  );
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  vm.runInNewContext(code, { exports });
  return exports;
}

test("detects sensitive prompts and builds host scopes", () => {
  const { history } = loadCommandHistory({ desktop: false });
  assert.equal(
    history.commandHistoryScope({ mode: "local", id: "host-1" }),
    "local:host-1",
  );
  assert.equal(
    history.commandHistoryScope({ mode: "platform", id: "host-2" }),
    "platform:host-2",
  );
  assert.equal(history.commandHistoryScope({ mode: "shell", id: "local" }), "shell");

  assert.equal(history.isSensitiveTerminalPrompt("[sudo] password for ops:"), true);
  assert.equal(history.isSensitiveTerminalPrompt("Enter passphrase for key '/home/a/.ssh/id': "), true);
  assert.equal(history.isSensitiveTerminalPrompt("请输入密码："), true);
  assert.equal(history.isSensitiveTerminalPrompt("Are you sure you want to continue connecting (yes/no/[fingerprint])? "), true);
  assert.equal(history.isSensitiveTerminalPrompt("root@master-01:~# docker ps"), false);
});

test("records, deduplicates, filters, and deletes history in preview mode", async () => {
  const { history } = loadCommandHistory({ desktop: false });
  await history.recordCommandHistory({
    scope: "local:a",
    hostName: "node-a",
    hostAddress: "10.0.0.1",
    command: "  docker ps -a  ",
  });
  await history.recordCommandHistory({
    scope: "local:a",
    hostName: "node-a",
    hostAddress: "10.0.0.1",
    command: "docker ps -a",
  });
  await history.recordCommandHistory({
    scope: "local:b",
    hostName: "node-b",
    hostAddress: "10.0.0.2",
    command: "docker ps -a",
  });
  await history.recordCommandHistory({
    scope: "local:a",
    hostName: "node-a",
    hostAddress: "10.0.0.1",
    command: "systemctl status nginx",
  });
  await history.recordCommandHistory({
    scope: "local:a",
    hostName: "node-a",
    hostAddress: "10.0.0.1",
    command: "bad\ncommand",
  });

  const hostA = await history.listCommandHistory("local:a");
  assert.equal(hostA.length, 2);
  assert.equal(hostA[0].command, "systemctl status nginx");
  assert.equal(hostA[1].command, "docker ps -a");
  assert.equal(hostA[1].useCount, 2);

  const allDocker = await history.listCommandHistory(undefined, "docker");
  assert.equal(allDocker.length, 1);
  assert.equal(allDocker[0].useCount, 3);

  await history.deleteCommandHistory(allDocker[0].id, true);
  assert.equal((await history.listCommandHistory(undefined, "docker")).length, 0);
  assert.equal((await history.listCommandHistory("local:a")).length, 1);
});

test("forwards history commands to desktop IPC when running in Tauri", async () => {
  const { history, calls } = loadCommandHistory({ desktop: true });
  await history.recordCommandHistory({
    scope: "platform:99",
    hostName: "prod-1",
    hostAddress: "172.16.0.9",
    command: "kubectl get pods -A",
  });
  await history.listCommandHistory("platform:99", "kubectl", 50);
  await history.deleteCommandHistory("uuid-1", true);

  assert.deepEqual(
    calls.map((call) => call.cmd),
    [
      "command_history_record",
      "command_history_list",
      "command_history_delete",
    ],
  );
});

test("extracts visible commands across common shell prompts", () => {
  const { visibleShellCommand } = loadTerminalCommand();
  const makeTerminal = (lines) => ({
    buffer: {
      active: {
        baseY: 0,
        cursorY: lines.length - 1,
        length: lines.length,
        getLine: (index) => ({
          isWrapped: false,
          translateToString: () => lines[index] ?? "",
        }),
      },
    },
  });

  assert.equal(visibleShellCommand(makeTerminal(["root@master-01:~# ls -la"])), "ls -la");
  assert.equal(visibleShellCommand(makeTerminal(["[root@node-1 ~]# systemctl restart sshd"])), "systemctl restart sshd");
  assert.equal(visibleShellCommand(makeTerminal(["(venv) ops@web-01:~/app$ python manage.py migrate"])), "python manage.py migrate");
  assert.equal(visibleShellCommand(makeTerminal(["PS D:\\go-work1\\pixiu> git status"])), "git status");
  assert.equal(visibleShellCommand(makeTerminal(["➜  ~ docker compose ps"])), "docker compose ps");
});

test("extracts live shell input state with cursor position and trailing space", () => {
  const { extractShellInputState } = loadTerminalCommand();
  const makeTerminal = (rows, cursorX, type = "normal") => ({
    buffer: {
      active: {
        type,
        baseY: 0,
        cursorY: rows.length - 1,
        cursorX,
        length: rows.length,
        getLine: (index) => {
          const row = rows[index] ?? { text: "", wrapped: false };
          return {
            isWrapped: Boolean(row.wrapped),
            translateToString: (trimRight = false, start = 0, end = row.text.length) => {
              const slice = row.text.slice(start, end);
              return trimRight ? slice.replace(/\s+$/, "") : slice;
            },
          };
        },
      },
    },
  });

  const trailingSpace = extractShellInputState(
    makeTerminal([{ text: "root@master-01:~# docker " }], 25),
  );
  assert.deepEqual({ ...trailingSpace }, {
    prompt: "root@master-01:~# ",
    commandBeforeCursor: "docker ",
    fullCommand: "docker ",
    atEnd: true,
  });

  const midCursor = extractShellInputState(
    makeTerminal([{ text: "root@master-01:~# docker ps -a" }], 25),
  );
  assert.deepEqual({ ...midCursor }, {
    prompt: "root@master-01:~# ",
    commandBeforeCursor: "docker ",
    fullCommand: "docker ps -a",
    atEnd: false,
  });

  const wrapped = extractShellInputState(
    makeTerminal(
      [
        { text: "[ops@prod ~]$ kubectl get pods ", wrapped: false },
        { text: "-n prod", wrapped: true },
      ],
      7,
    ),
  );
  assert.deepEqual({ ...wrapped }, {
    prompt: "[ops@prod ~]$ ",
    commandBeforeCursor: "kubectl get pods -n prod",
    fullCommand: "kubectl get pods -n prod",
    atEnd: true,
  });

  assert.equal(
    extractShellInputState(
      makeTerminal([{ text: "root@master-01:~# ls" }], 5),
    ),
    null,
  );
  assert.equal(
    extractShellInputState(
      makeTerminal([{ text: "root@master-01:~# vim" }], 21, "alternate"),
    ),
    null,
  );
});

test("ranks prefix and current-host suggestions ahead of global contains matches", () => {
  const { history } = loadCommandHistory({ desktop: false });
  const entries = [
    {
      id: "1",
      scope: "local:other",
      hostName: "node-b",
      hostAddress: "10.0.0.2",
      command: "docker ps -a",
      useCount: 5,
      lastUsedAt: 300,
    },
    {
      id: "2",
      scope: "local:current",
      hostName: "node-a",
      hostAddress: "10.0.0.1",
      command: "docker logs -f api",
      useCount: 1,
      lastUsedAt: 200,
    },
    {
      id: "3",
      scope: "local:current",
      hostName: "node-a",
      hostAddress: "10.0.0.1",
      command: "sudo docker stats",
      useCount: 2,
      lastUsedAt: 400,
    },
    {
      id: "4",
      scope: "local:current",
      hostName: "node-a",
      hostAddress: "10.0.0.1",
      command: "docker ps -a",
      useCount: 2,
      lastUsedAt: 150,
    },
    {
      id: "5",
      scope: "local:current",
      hostName: "node-a",
      hostAddress: "10.0.0.1",
      command: "docker",
      useCount: 9,
      lastUsedAt: 500,
    },
  ];

  assert.deepEqual(
    Array.from(history.filterCommandSuggestions(entries, "   ", "local:current")),
    [],
  );

  const ranked = Array.from(
    history.filterCommandSuggestions(entries, "docker", "local:current"),
  );
  assert.deepEqual(
    ranked.map((item) => [item.command, item.matchType, item.sameScope]),
    [
      ["docker logs -f api", "prefix", true],
      ["docker ps -a", "prefix", true],
      ["sudo docker stats", "contains", true],
    ],
  );

  const withTrailingSpace = Array.from(
    history.filterCommandSuggestions(entries, "docker ", "local:current"),
  );
  assert.deepEqual(
    withTrailingSpace.map((item) => [item.command, item.matchType]),
    [
      ["docker logs -f api", "prefix"],
      ["docker ps -a", "prefix"],
      ["sudo docker stats", "contains"],
    ],
  );
});

test("includes preset quick commands and supports multi-token flag matching", () => {
  const { history } = loadCommandHistory({ desktop: false });
  const source = fs.readFileSync(
    path.join(__dirname, "../src/lib/quick-commands.ts"),
    "utf8",
  );
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const quickExports = {};
  vm.runInNewContext(code, { exports: quickExports });

  const presets = quickExports.getQuickCommands({
    isWindowsShell: false,
    includeTransfer: true,
    uploadCommand: "cl-u",
    downloadCommand: "cl-d",
  });
  assert.ok(presets.some((item) => item.command === "cl-u ."));
  assert.ok(presets.some((item) => item.command === "ss -tulnp"));

  const entries = [
    {
      id: "h1",
      scope: "local:current",
      hostName: "node-a",
      hostAddress: "10.0.0.1",
      command: "docker ps -a",
      useCount: 3,
      lastUsedAt: 500,
    },
  ];

  const combined = Array.from(
    history.filterCommandSuggestions(entries, "docker ", "local:current", 6, presets),
  );
  assert.equal(combined[0].command, "docker ps -a");
  assert.equal(combined[0].source, "history");
  assert.equal(
    combined.filter((item) => item.command === "docker ps -a").length,
    1,
  );
  assert.ok(combined.some((item) => item.source === "preset"));

  const tokenMatched = Array.from(
    history.filterCommandSuggestions(entries, "docker tail", "local:current", 6, presets),
  );
  assert.ok(
    tokenMatched.some((item) => item.command.includes("docker logs -f --tail 200")),
  );
});
