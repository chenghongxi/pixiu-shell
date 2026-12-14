import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  aggregateRelease,
  assetSpecs,
  checkPublish,
  checkSigningKey,
  checkTag,
  checkVersions,
  PLATFORMS,
  readConfig,
  sha256,
  stableVersion,
  stagePlatform,
  verifyMinisign,
  verifyRelease,
} from "../scripts/release-lib.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tag = "v1.0.0";
const fakeSignature = Buffer.from("test signature envelope").toString("base64");

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "pixiu-release-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = { ...readConfig(root), version: "1.0.0", root: directory };
  const input = join(directory, "artifacts");
  const output = join(directory, "release");
  mkdirSync(join(directory, "docs", "releases"), { recursive: true });
  writeFileSync(
    join(directory, "docs", "releases", "1.0.0.md"),
    "## Release\n\n- First stable version.\n",
  );
  return { directory, config, input, output };
}

function bundle(f, platform) {
  const directory = join(f.directory, `bundle-${platform}`);
  for (const asset of assetSpecs(f.config.version, platform)) {
    mkdirSync(join(directory, asset.dir), { recursive: true });
    const name =
      asset.suffix === ".app.tar.gz"
        ? `Pixiu Shell${asset.suffix}`
        : `Pixiu Shell_${f.config.version}_${platform}${asset.suffix}`;
    const path = join(directory, asset.dir, name);
    writeFileSync(path, `${platform} ${asset.suffix} data`);
    if (asset.updater) writeFileSync(`${path}.sig`, `${fakeSignature}\n`);
  }
  return directory;
}

function stageAll(f) {
  for (const platform of Object.keys(PLATFORMS)) {
    stagePlatform({
      config: f.config,
      platform,
      bundleDir: bundle(f, platform),
      output: join(f.input, platform),
    });
  }
}

function aggregate(f, overrides = {}) {
  return aggregateRelease({
    config: f.config,
    tag,
    input: f.input,
    output: f.output,
    ...overrides,
  });
}

function rewriteChecksums(directory) {
  const names = readdirSync(directory)
    .filter((name) => name !== "SHA256SUMS")
    .sort();
  writeFileSync(
    join(directory, "SHA256SUMS"),
    names.map((name) => `${sha256(join(directory, name))}  ${name}\n`).join(""),
  );
}

test("stable versions and tags are strict", () => {
  assert.equal(stableVersion("1.0.0"), "1.0.0");
  for (const version of ["v1.0.0", "1.0.0-rc.1", "01.0.0", "1.0", "../1.0.0"]) {
    assert.throws(() => stableVersion(version));
  }
  assert.throws(() => checkTag({ version: "1.0.0" }, "v1.0.1"));
});

test("version and updater configuration mismatches fail preflight", (t) => {
  const f = fixture(t);
  mkdirSync(join(f.directory, "src-tauri"));
  for (const name of ["package.json", "package-lock.json"])
    copyFileSync(join(root, name), join(f.directory, name));
  const configPath = join(f.directory, "src-tauri", "tauri.conf.json");
  const actual = JSON.parse(
    readFileSync(join(root, "src-tauri", "tauri.conf.json")),
  );
  writeFileSync(configPath, JSON.stringify({ ...actual, version: "9.9.9" }));
  assert.throws(() => readConfig(f.directory), /versions differ/);
  writeFileSync(
    configPath,
    JSON.stringify({ ...actual, bundle: { createUpdaterArtifacts: false } }),
  );
  assert.throws(() => readConfig(f.directory), /createUpdaterArtifacts/);
});

test("Cargo preflight checks the package version and refuses a stale lockfile", (t) => {
  const f = fixture(t);
  const rust = join(f.directory, "src-tauri");
  mkdirSync(join(rust, "src"), { recursive: true });
  writeFileSync(join(rust, "src", "lib.rs"), "");
  const manifest = (version) =>
    `[package]\nname = "pixiu-shell"\nversion = "${version}"\nedition = "2021"\n`;
  const lock = (version) =>
    `version = 4\n\n[[package]]\nname = "pixiu-shell"\nversion = "${version}"\n`;
  writeFileSync(join(rust, "Cargo.toml"), manifest("1.0.0"));
  writeFileSync(join(rust, "Cargo.lock"), lock("1.0.0"));
  assert.equal(checkVersions(f.config), "1.0.0");
  writeFileSync(join(rust, "Cargo.toml"), manifest("1.0.1"));
  assert.throws(() => checkVersions(f.config), /Cargo.toml version differs/);
  writeFileSync(join(rust, "Cargo.toml"), manifest("1.0.0"));
  writeFileSync(join(rust, "Cargo.lock"), lock("0.9.28"));
  assert.throws(() => checkVersions(f.config), /lockfile/);
  assert.equal(readFileSync(join(rust, "Cargo.lock"), "utf8"), lock("0.9.28"));
});

test("explicit target architecture works independently of the build host", (t) => {
  const f = fixture(t);
  stageAll(f);
  const latest = aggregate(f);
  assert.deepEqual(Object.keys(latest.platforms), Object.keys(PLATFORMS));
  assert.notEqual(
    latest.platforms["darwin-aarch64"].url,
    latest.platforms["darwin-x86_64"].url,
  );
  for (const [platform, entry] of Object.entries(latest.platforms)) {
    assert.ok(entry.url.includes(`/${tag}/pixiu-shell_1.0.0_${platform}`));
    assert.equal(entry.signature, fakeSignature);
  }
  const calls = [];
  verifyRelease({
    config: f.config,
    tag,
    directory: f.output,
    verifySignature: (request) => calls.push(request),
  });
  assert.equal(calls.length, 4);
  assert.equal(readdirSync(f.output).length, 13);
});

test("staging rejects a missing signature without writing partial output", (t) => {
  const f = fixture(t);
  const platform = "windows-x86_64";
  const directory = bundle(f, platform);
  const source = join(
    directory,
    "nsis",
    readdirSync(join(directory, "nsis")).find((name) => name.endsWith(".sig")),
  );
  rmSync(source);
  assert.throws(
    () =>
      stagePlatform({
        config: f.config,
        platform,
        bundleDir: directory,
        output: f.output,
      }),
    /Missing file/,
  );
  assert.equal(existsSync(f.output), false);
});

test("staging rejects duplicate bundles and unsupported targets", (t) => {
  const f = fixture(t);
  const directory = bundle(f, "windows-x86_64");
  writeFileSync(
    join(directory, "nsis", "another_1.0.0-setup.exe"),
    "duplicate",
  );
  assert.throws(
    () =>
      stagePlatform({
        config: f.config,
        platform: "windows-x86_64",
        bundleDir: directory,
        output: f.output,
      }),
    /exactly one/,
  );
  assert.throws(
    () =>
      stagePlatform({
        config: f.config,
        platform: "windows-arm64",
        bundleDir: directory,
        output: f.output,
      }),
    /Unsupported platform/,
  );
});

test("staging rejects stale installers, empty signatures and existing output", (t) => {
  const f = fixture(t);
  const platform = "windows-x86_64";
  const directory = bundle(f, platform);
  const original = join(
    directory,
    "nsis",
    readdirSync(join(directory, "nsis")).find((name) => name.endsWith(".exe")),
  );
  const old = join(directory, "nsis", "Pixiu Shell_0.9.28_x64-setup.exe");
  copyFileSync(original, old);
  rmSync(original);
  assert.throws(
    () =>
      stagePlatform({
        config: f.config,
        platform,
        bundleDir: directory,
        output: f.output,
      }),
    /Stale installer/,
  );
  copyFileSync(old, original);
  rmSync(old);
  writeFileSync(`${original}.sig`, "");
  assert.throws(
    () =>
      stagePlatform({
        config: f.config,
        platform,
        bundleDir: directory,
        output: f.output,
      }),
    /nonempty/,
  );
  writeFileSync(`${original}.sig`, fakeSignature);
  mkdirSync(f.output);
  writeFileSync(join(f.output, "keep"), "keep");
  assert.throws(
    () =>
      stagePlatform({
        config: f.config,
        platform,
        bundleDir: directory,
        output: f.output,
      }),
    /not empty/,
  );
  assert.equal(readFileSync(join(f.output, "keep"), "utf8"), "keep");
});

test("staging cannot relabel another architecture or a substring version", (t) => {
  const f = fixture(t);
  const platform = "windows-x86_64";
  const directory = bundle(f, platform);
  const nsis = join(directory, "nsis");
  const original = join(
    nsis,
    readdirSync(nsis).find((name) => name.endsWith(".exe")),
  );
  for (const [name, message] of [
    ["Pixiu Shell_11.0.0_x64-setup.exe", /Stale installer/],
    ["Pixiu Shell_1.0.0_arm64-setup.exe", /architecture differs/],
  ]) {
    const incorrect = join(nsis, name);
    copyFileSync(original, incorrect);
    rmSync(original);
    assert.throws(
      () =>
        stagePlatform({
          config: f.config,
          platform,
          bundleDir: directory,
          output: f.output,
        }),
      message,
    );
    copyFileSync(incorrect, original);
    rmSync(incorrect);
  }
});

test("aggregation refuses incomplete platform matrices", (t) => {
  const f = fixture(t);
  stagePlatform({
    config: f.config,
    platform: "windows-x86_64",
    bundleDir: bundle(f, "windows-x86_64"),
    output: join(f.input, "windows-x86_64"),
  });
  assert.throws(() => aggregate(f), /Unexpected or missing files/);
  assert.equal(existsSync(f.output), false);
});

test("aggregation refuses changed bytes, incorrect targets and duplicate manifest entries", (t) => {
  const f = fixture(t);
  stageAll(f);
  const directory = join(f.input, "windows-x86_64");
  const asset = assetSpecs("1.0.0", "windows-x86_64")[0].name;
  const original = readFileSync(join(directory, asset));
  writeFileSync(join(directory, asset), "tampered");
  assert.throws(() => aggregate(f), /checksum or size mismatch/);
  writeFileSync(join(directory, asset), original);
  const path = join(directory, "platform.json");
  const manifest = JSON.parse(readFileSync(path));
  writeFileSync(
    path,
    JSON.stringify({ ...manifest, target: "aarch64-pc-windows-msvc" }),
  );
  assert.throws(() => aggregate(f), /Wrong platform/);
  writeFileSync(
    path,
    JSON.stringify({
      ...manifest,
      files: [manifest.files[0], manifest.files[0]],
    }),
  );
  assert.throws(() => aggregate(f), /duplicate manifest/);
});

test("aggregation requires matching tags, official repository and notes", (t) => {
  const f = fixture(t);
  stageAll(f);
  assert.throws(() => aggregate(f, { tag: "v0.9.28" }), /Expected tag/);
  assert.throws(
    () => aggregate(f, { repo: "other/pixiu-shell" }),
    /repository must be/,
  );
  rmSync(join(f.directory, "docs", "releases", "1.0.0.md"));
  assert.throws(() => aggregate(f), /Missing file/);
});

test("aggregation rejects unexpected files, conflicting output and wrong artifact versions", (t) => {
  const f = fixture(t);
  stageAll(f);
  const extra = join(f.input, "darwin-aarch64", "extra.dmg");
  writeFileSync(extra, "extra");
  assert.throws(() => aggregate(f), /Unexpected or missing files/);
  rmSync(extra);
  const path = join(f.input, "darwin-aarch64", "platform.json");
  const manifest = JSON.parse(readFileSync(path));
  writeFileSync(path, JSON.stringify({ ...manifest, version: "0.9.28" }));
  assert.throws(() => aggregate(f), /Wrong platform, target or version/);
  writeFileSync(path, JSON.stringify(manifest));
  aggregate(f);
  assert.throws(() => aggregate(f), /not empty/);
});

test("verification rejects extra files, changed bytes and malicious manifest URLs", (t) => {
  const f = fixture(t);
  stageAll(f);
  aggregate(f);
  const verify = () =>
    verifyRelease({
      config: f.config,
      tag,
      directory: f.output,
      verifySignature: () => {},
    });
  const extra = join(f.output, "unexpected.exe");
  writeFileSync(extra, "extra");
  assert.throws(verify, /Unexpected or missing files/);
  rmSync(extra);
  const latestPath = join(f.output, "latest.json");
  const latest = JSON.parse(readFileSync(latestPath));
  latest.platforms["windows-x86_64"].url = "https://example.com/evil.exe";
  writeFileSync(latestPath, JSON.stringify(latest));
  assert.throws(verify, /SHA256SUMS/);
  rewriteChecksums(f.output);
  assert.throws(verify, /download URL/);
});

test("verification propagates cryptographic signature failures", (t) => {
  const f = fixture(t);
  stageAll(f);
  aggregate(f);
  assert.throws(
    () =>
      verifyRelease({
        config: f.config,
        tag,
        directory: f.output,
        verifySignature: () => {
          throw new Error("wrong key");
        },
      }),
    /wrong key/,
  );
});

test("publication requires matching draft notes and title", (t) => {
  const f = fixture(t);
  const metadata = {
    isDraft: true,
    isPrerelease: false,
    name: `${f.config.productName} ${tag}`,
    body: readFileSync(
      join(f.directory, "docs", "releases", "1.0.0.md"),
      "utf8",
    ),
  };
  const check = (overrides = {}) =>
    checkPublish({
      config: f.config,
      tag,
      metadata: { ...metadata, ...overrides },
      published: [],
    });
  check();
  assert.throws(() => check({ isDraft: false }), /stable draft/);
  assert.throws(() => check({ isPrerelease: true }), /stable draft/);
  assert.throws(() => check({ name: "Another title" }), /title/);
  assert.throws(() => check({ body: "Different notes" }), /committed notes/);
});

test("publication refuses already published and newer stable versions", (t) => {
  const f = fixture(t);
  const metadata = {
    isDraft: true,
    isPrerelease: false,
    name: `${f.config.productName} ${tag}`,
    body: readFileSync(
      join(f.directory, "docs", "releases", "1.0.0.md"),
      "utf8",
    ),
  };
  const check = (published) =>
    checkPublish({ config: f.config, tag, metadata, published });
  const released = (tagName, overrides = {}) => ({
    tagName,
    isDraft: false,
    isPrerelease: false,
    ...overrides,
  });
  check([
    released("v0.9.28"),
    released("v2.0.0", { isDraft: true }),
    released("v3.0.0", { isPrerelease: true }),
  ]);
  for (const version of ["v1.0.0", "v1.0.1", "v1.10.0", "v10.0.0"]) {
    assert.throws(() => check([released(version)]), /already published/);
  }
});

test("CLI rejects incomplete arguments and unknown flags", () => {
  for (const args of [
    ["scripts/release-assets.mjs"],
    ["scripts/latest-json.mjs", "--unknown", "value"],
    ["scripts/release-verify.mjs", "--tag"],
  ]) {
    const result = spawnSync(process.execPath, args, {
      cwd: root,
      encoding: "utf8",
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /\[release\]/);
  }
});

const bash =
  process.platform === "win32"
    ? join(
        process.env.ProgramFiles ?? "C:\\Program Files",
        "Git",
        "bin",
        "bash.exe",
      )
    : "bash";
const bashAvailable =
  spawnSync(bash, ["--version"], { windowsHide: true }).status === 0;
const macosTestOptions = { skip: !bashAvailable && !process.env.CI };

// Exercise the real packaging script with macOS-only commands replaced by test doubles.
const macosHarness = `
record() { printf '%s\\n' "$*" >> "$ROOT/macos.log"; }
uname() { printf 'Darwin\\n'; }
npm() {
  record "npm:$*"
  if [[ "$2" == tauri ]]; then
    [[ "$APPLE_SIGNING_IDENTITY" == "$IDENTITY" && "$OPENSSL_STATIC" == 1 && "$LIBZ_SYS_STATIC" == 1 ]] || return 1
    mkdir -p "$APP/Contents/MacOS"
    printf 'application bytes\\n' > "$APP/Contents/MacOS/pixiu-shell"
    printf 'plist\\n' > "$APP/Contents/Info.plist"
  fi
}
node() {
  if [[ "$1" == node_modules/@tauri-apps/cli/tauri.js ]]; then
    record "signer:$*"
    if [[ "\${MOCK_MISSING_SIGNATURE:-}" != 1 ]]; then
      printf '%s\\n' "$MOCK_UPDATER_SIGNATURE" > "\${@: -1}.sig"
    fi
  else
    command node "$@"
  fi
}
codesign() {
  record "codesign:$*"
  [[ "\${MOCK_VERIFY_FAILURE:-}" != 1 ]] || return 1
  if [[ "$1" == -dv ]]; then
    printf 'Identifier=%s\\n' "\${MOCK_IDENTIFIER:-$EXPECTED_BUNDLE_ID}"
    if [[ "$IDENTITY" == "-" ]]; then
      printf 'Signature=%s\\n' "\${MOCK_SIGNATURE:-adhoc}"
    else
      printf 'Authority=%s\\nTeamIdentifier=%s\\n' "$IDENTITY" "$TEAM_ID"
    fi
  fi
}
lipo() {
  record "lipo:$*"
  [[ "$#" == 3 && "$1" == "$APP/Contents/MacOS/pixiu-shell" && "$2" == -verify_arch && "$3" == "$MACH_ARCH" ]] || return 1
  [[ "\${MOCK_WRONG_ARCH:-}" != 1 ]]
}
otool() {
  record "otool:$*"
  printf '%s:\\n' "$APP/Contents/MacOS/pixiu-shell"
  printf '\\t%s (compatibility version 1.0.0, current version 1.0.0)\\n' "\${MOCK_LIBRARY:-/usr/lib/libSystem.B.dylib}"
}
function /usr/libexec/PlistBuddy() {
  printf '%s\\n' "\${MOCK_VERSION:-1.0.0}"
}
ditto() {
  record "ditto:$*"
  if [[ "$1" == -c ]]; then
    printf 'zip archive\\n' > "\${@: -1}"
  else
    cp -R "$1" "$2"
  fi
}
hdiutil() {
  record "hdiutil:$*"
  printf 'disk image\\n' > "\${@: -1}"
}
ln() { record "ln:$*"; }
security() {
  record "security:$*"
  printf '1) TEST "%s"\\n' "$IDENTITY"
}
xcrun() {
  record "xcrun:$*"
  if [[ "$1 $2" == "notarytool submit" ]]; then
    printf '{"status":"%s","id":"test"}\\n' "\${MOCK_NOTARY_STATUS:-Accepted}"
  elif [[ "$1 $2" == "stapler staple" && "$3" == "$APP" ]]; then
    printf 'stapled\\n' >> "$APP/Contents/MacOS/pixiu-shell"
  fi
}
spctl() { record "spctl:$*"; }
source "$0"
`;

function macosFixture(t) {
  const f = fixture(t);
  mkdirSync(join(f.directory, "scripts"));
  mkdirSync(join(f.directory, "src-tauri"));
  copyFileSync(
    join(root, "scripts", "release-macos.sh"),
    join(f.directory, "scripts", "release-macos.sh"),
  );
  writeFileSync(
    join(f.directory, "src-tauri", "tauri.conf.json"),
    JSON.stringify({
      productName: f.config.productName,
      version: f.config.version,
      identifier: "com.xiaobai.pixiu-shell",
    }),
  );
  return f;
}

function runMacos(
  f,
  args = [],
  env = {},
  script = join(f.directory, "scripts", "release-macos.sh"),
) {
  assert.ok(bashAvailable, "Bash is required to test macOS packaging in CI");
  return spawnSync(
    bash,
    ["-c", macosHarness, script.replaceAll("\\", "/"), ...args],
    {
      cwd: f.directory,
      encoding: "utf8",
      windowsHide: true,
      env: {
        ...process.env,
        APPLE_SIGNING_IDENTITY: "",
        APPLE_SIGNING_TEAM_ID: "",
        APPLE_SIGNING_KEYCHAIN: "",
        APPLE_NOTARY_PROFILE: "",
        PIXIU_RELEASE_ROOT: "",
        TAURI_SIGNING_PRIVATE_KEY: "fixture updater key",
        MOCK_UPDATER_SIGNATURE: fakeSignature,
        ...env,
      },
    },
  );
}

for (const platform of ["darwin-aarch64", "darwin-x86_64"]) {
  test(
    `macOS ad-hoc packaging produces stageable ${platform} assets without Apple credentials`,
    macosTestOptions,
    (t) => {
      const f = macosFixture(t);
      const target = PLATFORMS[platform].target;
      const result = runMacos(f, ["--target", target]);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Ad-hoc signed release; not Apple-notarized/);
      const calls = readFileSync(join(f.directory, "macos.log"), "utf8");
      assert.match(calls, /codesign:--sign - /);
      assert.ok(
        calls.includes(
          `npm:run tauri -- build --bundles app --target ${target} -- --locked\n`,
        ),
      );
      assert.match(calls, /signer:.*--app-version 1\.0\.0 /);
      assert.ok(
        calls.includes(
          `/Contents/MacOS/pixiu-shell -verify_arch ${platform === "darwin-aarch64" ? "arm64" : "x86_64"}\n`,
        ),
      );
      assert.doesNotMatch(calls, /security:|xcrun:|spctl:|--timestamp/);
      stagePlatform({
        config: f.config,
        platform,
        bundleDir: join(
          f.directory,
          "src-tauri",
          "target",
          target,
          "release",
          "bundle",
        ),
        output: f.output,
      });
      assert.equal(readdirSync(f.output).length, 4);
      const installer = assetSpecs("1.0.0", platform).find(
        (asset) => asset.suffix === ".dmg",
      );
      const before = readFileSync(join(f.output, installer.name), "utf8");
      const repeated = runMacos(f, ["--target", target]);
      assert.notEqual(repeated.status, 0);
      assert.match(repeated.stderr, /release archive already exists/);
      assert.equal(
        readFileSync(join(f.output, installer.name), "utf8"),
        before,
      );
    },
  );
}

test(
  "macOS packaging tools can operate on an independent tagged source checkout",
  macosTestOptions,
  (t) => {
    const f = macosFixture(t);
    const tooling = join(f.directory, "release-tooling", "scripts");
    mkdirSync(tooling, { recursive: true });
    const script = join(tooling, "release-macos.sh");
    copyFileSync(join(root, "scripts", "release-macos.sh"), script);
    const result = runMacos(
      f,
      ["--target", "aarch64-apple-darwin"],
      { PIXIU_RELEASE_ROOT: f.directory.replaceAll("\\", "/") },
      script,
    );
    assert.equal(result.status, 0, result.stderr);
    assert.ok(
      existsSync(
        join(
          f.directory,
          "src-tauri",
          "target",
          "aarch64-apple-darwin",
          "release",
          "bundle",
          "macos",
          `${f.config.productName}.app.tar.gz.sig`,
        ),
      ),
    );
    assert.equal(existsSync(join(tooling, "..", "src-tauri")), false);
  },
);

test("the installed Tauri CLI forwards --locked to its build runner", (t) => {
  const f = fixture(t);
  const runner = join(f.directory, "runner.cjs");
  const captured = join(f.directory, "runner-args.json");
  const frontend = join(f.directory, "dist");
  mkdirSync(frontend);
  writeFileSync(join(frontend, "index.html"), "<html></html>");
  writeFileSync(
    runner,
    `if (require("node:path").basename(process.argv[1] ?? "") === "build") {
  require("node:fs").writeFileSync(${JSON.stringify(captured)}, JSON.stringify(process.argv.slice(1)));
  process.exit(42);
}
`,
  );
  const result = spawnSync(
    process.execPath,
    [
      join(root, "node_modules", "@tauri-apps", "cli", "tauri.js"),
      "build",
      "--runner",
      process.execPath,
      "--no-bundle",
      "--config",
      JSON.stringify({
        build: {
          beforeBuildCommand: "",
          frontendDist: frontend,
        },
      }),
      "--",
      "--locked",
    ],
    {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
      timeout: 60_000,
      env: {
        ...process.env,
        // Capture the runner invocation before Node tries to load Cargo's "build" subcommand.
        NODE_OPTIONS: `--require "${runner.replaceAll("\\", "/")}"`,
      },
    },
  );
  assert.notEqual(result.status, 0);
  assert.ok(existsSync(captured), result.stderr);
  const args = JSON.parse(readFileSync(captured, "utf8"));
  assert.equal(args[0].split(/[\\/]/).at(-1), "build");
  assert.ok(args.includes("--locked"), JSON.stringify(args));
  assert.doesNotMatch(result.stderr, /unexpected argument '--locked'/);
});

for (const [name, env, message] of [
  [
    "missing updater key",
    { TAURI_SIGNING_PRIVATE_KEY: "" },
    /TAURI_SIGNING_PRIVATE_KEY is required/,
  ],
  [
    "invalid ad-hoc metadata",
    { MOCK_SIGNATURE: "invalid" },
    /expected ad-hoc signature/,
  ],
  [
    "incorrect bundle identifier",
    { MOCK_IDENTIFIER: "other.application" },
    /wrong bundle identifier/,
  ],
  ["incorrect app version", { MOCK_VERSION: "0.9.28" }, /does not match/],
  ["invalid code signature", { MOCK_VERIFY_FAILURE: "1" }, null],
  ["incorrect binary architecture", { MOCK_WRONG_ARCH: "1" }, null],
  [
    "a dynamic Homebrew dependency",
    { MOCK_LIBRARY: "/opt/homebrew/opt/openssl@3/lib/libcrypto.3.dylib" },
    /build-machine library/,
  ],
  ["missing updater signature", { MOCK_MISSING_SIGNATURE: "1" }, null],
]) {
  test(`macOS packaging refuses ${name}`, macosTestOptions, (t) => {
    const f = macosFixture(t);
    const result = runMacos(f, ["--target", "aarch64-apple-darwin"], env);
    assert.notEqual(result.status, 0, result.stdout);
    if (message) assert.match(result.stderr, message);
    const dmg = join(
      f.directory,
      "src-tauri",
      "target",
      "aarch64-apple-darwin",
      "release",
      "bundle",
      "dmg",
    );
    assert.equal(existsSync(dmg), false);
  });
}

test(
  "macOS ad-hoc signing rejects notarization instead of silently skipping it",
  macosTestOptions,
  (t) => {
    const f = macosFixture(t);
    const result = runMacos(f, [
      "--target",
      "aarch64-apple-darwin",
      "--notarize",
    ]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /ad-hoc signatures cannot be notarized/);
    assert.equal(existsSync(join(f.directory, "macos.log")), false);
  },
);

test(
  "optional macOS notarization signs the updater only after app stapling",
  macosTestOptions,
  (t) => {
    const f = macosFixture(t);
    const env = {
      APPLE_SIGNING_IDENTITY: "Developer ID Application: Test Team (TESTTEAM)",
      APPLE_SIGNING_TEAM_ID: "TESTTEAM",
    };
    const args = ["--target", "aarch64-apple-darwin"];
    const candidate = runMacos(f, args, env);
    assert.equal(candidate.status, 0, candidate.stderr);
    assert.match(candidate.stdout, /Signed candidate/);
    const result = runMacos(f, [...args, "--notarize"], env);
    assert.equal(result.status, 0, result.stderr);
    const calls = readFileSync(join(f.directory, "macos.log"), "utf8");
    assert.ok(calls.indexOf("xcrun:stapler staple") < calls.indexOf("signer:"));
    assert.match(
      calls,
      /codesign:--sign Developer ID Application: Test Team \(TESTTEAM\) --timestamp /,
    );
    assert.equal(calls.split("xcrun:notarytool submit").length - 1, 2);
    assert.equal(calls.split("spctl:").length - 1, 2);
  },
);

test(
  "optional macOS notarization refuses a rejected candidate",
  macosTestOptions,
  (t) => {
    const f = macosFixture(t);
    const env = {
      APPLE_SIGNING_IDENTITY: "Developer ID Application: Test Team (TESTTEAM)",
      APPLE_SIGNING_TEAM_ID: "TESTTEAM",
      MOCK_NOTARY_STATUS: "Rejected",
    };
    const args = ["--target", "aarch64-apple-darwin"];
    assert.equal(runMacos(f, args, env).status, 0);
    const result = runMacos(f, [...args, "--notarize"], env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Notarization failed/);
    assert.doesNotMatch(
      readFileSync(join(f.directory, "macos.log"), "utf8"),
      /signer:|spctl:/,
    );
  },
);

const minisignAvailable =
  spawnSync(process.env.MINISIGN ?? "minisign", ["-v"], { windowsHide: true })
    .status === 0;
test(
  "Tauri signatures verify with Minisign; tampered bytes and wrong keys fail",
  {
    skip: !minisignAvailable && !process.env.CI,
  },
  (t) => {
    assert.ok(minisignAvailable, "Minisign is required in CI");
    const f = fixture(t);
    const cli = join(root, "node_modules", "@tauri-apps", "cli", "tauri.js");
    const key = join(f.directory, "test.key");
    const run = (args, env = {}) => {
      const result = spawnSync(process.execPath, [cli, ...args], {
        encoding: "utf8",
        env: { ...process.env, ...env },
        windowsHide: true,
      });
      assert.equal(result.status, 0, result.stderr);
    };
    run(["signer", "generate", "--ci", "--password", "", "--write-keys", key]);
    const payload = join(f.directory, "payload");
    writeFileSync(payload, "real signed updater payload");
    run(["signer", "sign", "--app-version", "1.0.0", payload], {
      TAURI_SIGNING_PRIVATE_KEY: readFileSync(key, "utf8"),
      TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "",
    });
    const publicKey = readFileSync(`${key}.pub`, "utf8").trim();
    const signature = readFileSync(`${payload}.sig`, "utf8").trim();
    verifyMinisign({
      path: payload,
      publicKey,
      signature,
      expectedVersion: "1.0.0",
    });
    assert.throws(
      () =>
        verifyMinisign({
          path: payload,
          publicKey,
          signature,
          expectedVersion: "1.0.1",
        }),
      /Signed updater version/,
    );
    writeFileSync(payload, "changed payload");
    assert.throws(
      () => verifyMinisign({ path: payload, publicKey, signature }),
      /verification failed/,
    );
    writeFileSync(payload, "real signed updater payload");
    assert.throws(
      () =>
        verifyMinisign({
          path: payload,
          publicKey: f.config.plugins.updater.pubkey,
          signature,
        }),
      /verification failed/,
    );
    const savedKey = process.env.TAURI_SIGNING_PRIVATE_KEY;
    const savedPassword = process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
    t.after(() => {
      if (savedKey === undefined) delete process.env.TAURI_SIGNING_PRIVATE_KEY;
      else process.env.TAURI_SIGNING_PRIVATE_KEY = savedKey;
      if (savedPassword === undefined)
        delete process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
      else process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = savedPassword;
    });
    process.env.TAURI_SIGNING_PRIVATE_KEY = readFileSync(key, "utf8");
    process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = "";
    checkSigningKey({
      ...f.config,
      root,
      plugins: { updater: { pubkey: publicKey } },
    });
    assert.throws(
      () => checkSigningKey({ ...f.config, root }),
      /verification failed/,
    );
    const signed = {
      ...f,
      config: { ...f.config, plugins: { updater: { pubkey: publicKey } } },
    };
    for (const platform of Object.keys(PLATFORMS)) {
      const bundleDir = bundle(signed, platform);
      const updater = assetSpecs("1.0.0", platform).find(
        (asset) => asset.updater,
      );
      const directory = join(bundleDir, updater.dir);
      const path = join(
        directory,
        readdirSync(directory).find((name) => name.endsWith(updater.suffix)),
      );
      run(["signer", "sign", "--app-version", "1.0.0", path]);
      stagePlatform({
        config: signed.config,
        platform,
        bundleDir,
        output: join(signed.input, platform),
      });
    }
    aggregate(signed);
    verifyRelease({ config: signed.config, tag, directory: signed.output });
  },
);
