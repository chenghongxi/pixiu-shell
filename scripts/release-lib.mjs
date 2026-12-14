import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { parse as parseToml } from "smol-toml";

export const REPO = "chenghongxi/pixiu-shell";
export const PLATFORMS = {
  "windows-x86_64": {
    target: "x86_64-pc-windows-msvc",
    files: [{ dir: "nsis", suffix: "-setup.exe", updater: true }],
  },
  "darwin-aarch64": {
    target: "aarch64-apple-darwin",
    files: [
      { dir: "dmg", suffix: ".dmg" },
      { dir: "macos", suffix: ".app.tar.gz", updater: true },
    ],
  },
  "darwin-x86_64": {
    target: "x86_64-apple-darwin",
    files: [
      { dir: "dmg", suffix: ".dmg" },
      { dir: "macos", suffix: ".app.tar.gz", updater: true },
    ],
  },
  "linux-x86_64": {
    target: "x86_64-unknown-linux-gnu",
    files: [
      { dir: "appimage", suffix: ".AppImage", updater: true },
      { dir: "deb", suffix: ".deb" },
    ],
  },
};

function ensure(condition, message) {
  if (!condition) throw new Error(message);
}

export function readConfig(root = process.cwd()) {
  const config = JSON.parse(
    readFileSync(join(root, "src-tauri", "tauri.conf.json"), "utf8"),
  );
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const lock = JSON.parse(
    readFileSync(join(root, "package-lock.json"), "utf8"),
  );
  stableVersion(config.version);
  ensure(
    pkg.version === config.version,
    "package.json and tauri.conf.json versions differ",
  );
  ensure(
    lock.version === config.version &&
      lock.packages?.[""]?.version === config.version,
    "package-lock.json version differs",
  );
  ensure(
    config.bundle?.createUpdaterArtifacts === true,
    "createUpdaterArtifacts must be true",
  );
  ensure(config.plugins?.updater?.pubkey, "Updater public key is missing");
  ensure(
    JSON.stringify(config.plugins.updater.endpoints) ===
      JSON.stringify([
        `https://github.com/${REPO}/releases/latest/download/latest.json`,
      ]),
    "Unexpected updater endpoint",
  );
  return { ...config, root: resolve(root) };
}

export function stableVersion(version) {
  ensure(
    typeof version === "string" &&
      /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version),
    `Expected a stable semver version, got ${version}`,
  );
  return version;
}

export function checkTag(config, tag) {
  ensure(
    tag === `v${config.version}`,
    `Expected tag v${config.version}, got ${tag}`,
  );
}

export function platformSpec(platform) {
  ensure(
    Object.hasOwn(PLATFORMS, platform),
    `Unsupported platform: ${platform}`,
  );
  return PLATFORMS[platform];
}

export function assetSpecs(version, platform) {
  return platformSpec(platform).files.map((file) => ({
    ...file,
    name: `pixiu-shell_${version}_${platform}${file.suffix}`,
  }));
}

export function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function regularFile(path) {
  ensure(existsSync(path), `Missing file: ${path}`);
  const stat = lstatSync(path);
  ensure(
    stat.isFile() && !stat.isSymbolicLink() && stat.size > 0,
    `Not a nonempty regular file: ${path}`,
  );
  return stat;
}

function entries(directory) {
  ensure(
    existsSync(directory) &&
      lstatSync(directory).isDirectory() &&
      !lstatSync(directory).isSymbolicLink(),
    `Not a directory: ${directory}`,
  );
  return readdirSync(directory).sort();
}

function exactEntries(directory, expected) {
  ensure(
    JSON.stringify(entries(directory)) === JSON.stringify([...expected].sort()),
    `Unexpected or missing files in ${directory}; expected: ${expected.join(", ")}`,
  );
}

function emptyOutput(directory) {
  if (existsSync(directory)) {
    ensure(
      entries(directory).length === 0,
      `Output directory is not empty: ${directory}`,
    );
  } else {
    mkdirSync(directory, { recursive: true });
  }
}

function readSignature(path) {
  regularFile(path);
  const signature = readFileSync(path, "utf8").trim();
  decodeBase64(signature, `signature ${path}`);
  return signature;
}

function decodeBase64(text, label) {
  ensure(
    typeof text === "string" &&
      text.length > 0 &&
      text.length % 4 === 0 &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(text),
    `Invalid base64 ${label}`,
  );
  const bytes = Buffer.from(text, "base64");
  ensure(bytes.toString("base64") === text, `Invalid base64 ${label}`);
  return bytes.toString("utf8");
}

export function stagePlatform({ config, platform, bundleDir, output }) {
  const spec = platformSpec(platform);
  const copies = [];
  for (const asset of assetSpecs(config.version, platform)) {
    const directory = join(bundleDir, asset.dir);
    const matches = entries(directory).filter((name) =>
      name.endsWith(asset.suffix),
    );
    ensure(
      matches.length === 1,
      `Expected exactly one ${asset.suffix} in ${directory}`,
    );
    const source = join(directory, matches[0]);
    regularFile(source);
    // Updater archives have no version in Tauri's original filename; installers do.
    if (!asset.updater || asset.suffix !== ".app.tar.gz") {
      const escapedVersion = config.version.replaceAll(".", "\\.");
      ensure(
        new RegExp(`(?:^|[_-])${escapedVersion}(?=[_.-]|$)`).test(
          basename(source),
        ),
        `Stale installer version: ${source}`,
      );
      const architectures = [
        ["x86_64", /(?:^|[_-])(?:x86_64|x86-64|amd64|x64)(?=[_.-]|$)/i],
        ["aarch64", /(?:^|[_-])(?:aarch64|arm64)(?=[_.-]|$)/i],
      ].filter(([, pattern]) => pattern.test(basename(source)));
      ensure(
        architectures.length === 1 &&
          platform.endsWith(`-${architectures[0][0]}`),
        `Installer architecture differs from ${platform}: ${source}`,
      );
    }
    copies.push({ source, name: asset.name });
    if (asset.updater) {
      readSignature(`${source}.sig`);
      copies.push({ source: `${source}.sig`, name: `${asset.name}.sig` });
    }
  }
  emptyOutput(output);
  for (const file of copies) copyFileSync(file.source, join(output, file.name));
  const manifest = {
    version: config.version,
    platform,
    target: spec.target,
    files: copies.map(({ name }) => ({
      name,
      size: regularFile(join(output, name)).size,
      sha256: sha256(join(output, name)),
    })),
  };
  writeFileSync(
    join(output, "platform.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    { flag: "wx" },
  );
  return manifest;
}

function platformFiles(version, platform) {
  return assetSpecs(version, platform).flatMap((asset) =>
    asset.updater ? [asset.name, `${asset.name}.sig`] : [asset.name],
  );
}

export function aggregateRelease({
  config,
  tag,
  repo = REPO,
  notesFile,
  input,
  output,
}) {
  checkTag(config, tag);
  ensure(repo === REPO, `Release repository must be ${REPO}`);
  exactEntries(input, Object.keys(PLATFORMS));
  const notes = releaseNotes(config, notesFile);
  const platforms = {};
  const copies = [];
  const seen = new Set();
  for (const [platform, spec] of Object.entries(PLATFORMS)) {
    const directory = join(input, platform);
    const names = platformFiles(config.version, platform);
    exactEntries(directory, [...names, "platform.json"]);
    regularFile(join(directory, "platform.json"));
    const manifest = JSON.parse(
      readFileSync(join(directory, "platform.json"), "utf8"),
    );
    ensure(
      manifest.version === config.version &&
        manifest.platform === platform &&
        manifest.target === spec.target,
      `Wrong platform, target or version in ${directory}/platform.json`,
    );
    ensure(Array.isArray(manifest.files), `Invalid file list for ${platform}`);
    ensure(
      JSON.stringify(manifest.files.map((file) => file.name).sort()) ===
        JSON.stringify([...names].sort()),
      `Unexpected or duplicate manifest entries for ${platform}`,
    );
    for (const file of manifest.files) {
      ensure(!seen.has(file.name), `Duplicate release asset: ${file.name}`);
      seen.add(file.name);
      const source = join(directory, file.name);
      ensure(
        regularFile(source).size === file.size &&
          sha256(source) === file.sha256,
        `Artifact checksum or size mismatch: ${file.name}`,
      );
      copies.push({ source, name: file.name });
    }
    const updater = assetSpecs(config.version, platform).find(
      (asset) => asset.updater,
    );
    platforms[platform] = {
      signature: readSignature(join(directory, `${updater.name}.sig`)),
      url: `https://github.com/${repo}/releases/download/${tag}/${encodeURIComponent(updater.name)}`,
    };
  }
  emptyOutput(output);
  for (const file of copies) copyFileSync(file.source, join(output, file.name));
  const latest = {
    version: config.version,
    notes,
    pub_date: new Date().toISOString(),
    platforms,
  };
  writeFileSync(
    join(output, "latest.json"),
    `${JSON.stringify(latest, null, 2)}\n`,
    { flag: "wx" },
  );
  const hashes = [...copies.map((file) => file.name), "latest.json"]
    .sort()
    .map((name) => `${sha256(join(output, name))}  ${name}\n`)
    .join("");
  writeFileSync(join(output, "SHA256SUMS"), hashes, { flag: "wx" });
  return latest;
}

export function releaseNotes(config, file) {
  const path =
    file ?? join(config.root, "docs", "releases", `${config.version}.md`);
  regularFile(path);
  const notes = readFileSync(path, "utf8").trim();
  ensure(notes.length > 0, `Release notes are empty: ${path}`);
  return notes;
}

export function verifyMinisign({
  path,
  signature,
  publicKey,
  expectedVersion,
}) {
  const publicText = decodeBase64(publicKey, "public key");
  const signatureText = decodeBase64(signature, "signature");
  const publicLines = publicText.trim().split(/\r?\n/);
  ensure(
    publicLines.length === 2 && publicLines[0].startsWith("untrusted comment:"),
    "Invalid Minisign public key",
  );
  const directory = mkdtempSync(join(tmpdir(), "pixiu-release-verify-"));
  try {
    const signaturePath = join(directory, "artifact.minisig");
    writeFileSync(signaturePath, signatureText);
    const result = spawnSync(
      process.env.MINISIGN ?? "minisign",
      ["-V", "-m", resolve(path), "-P", publicLines[1], "-x", signaturePath],
      { encoding: "utf8", windowsHide: true },
    );
    ensure(
      result.status === 0,
      `Signature verification failed for ${basename(path)}: ${result.error?.message ?? result.stderr ?? ""}`,
    );
    if (expectedVersion !== undefined) {
      const trustedComment = signatureText.trim().split(/\r?\n/)[2];
      const versions = trustedComment
        ?.split("\t")
        .filter((field) => field.startsWith("version:"));
      ensure(
        versions?.length === 1 && versions[0] === `version:${expectedVersion}`,
        `Signed updater version does not match ${expectedVersion}: ${basename(path)}`,
      );
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function verifyRelease({
  config,
  tag,
  repo = REPO,
  directory,
  notesFile,
  verifySignature = verifyMinisign,
}) {
  checkTag(config, tag);
  ensure(repo === REPO, `Release repository must be ${REPO}`);
  const names = Object.keys(PLATFORMS).flatMap((platform) =>
    platformFiles(config.version, platform),
  );
  exactEntries(directory, [...names, "latest.json", "SHA256SUMS"]);
  for (const name of [...names, "latest.json", "SHA256SUMS"])
    regularFile(join(directory, name));
  const checksums = readFileSync(join(directory, "SHA256SUMS"), "utf8")
    .trim()
    .split("\n");
  const expectedHashes = [...names, "latest.json"]
    .sort()
    .map((name) => `${sha256(join(directory, name))}  ${name}`);
  ensure(
    JSON.stringify(checksums) === JSON.stringify(expectedHashes),
    "SHA256SUMS does not match the release",
  );
  const latest = JSON.parse(
    readFileSync(join(directory, "latest.json"), "utf8"),
  );
  ensure(latest.version === config.version, "latest.json version differs");
  ensure(
    latest.notes === releaseNotes(config, notesFile) &&
      typeof latest.pub_date === "string" &&
      Number.isFinite(Date.parse(latest.pub_date)),
    "Invalid release notes or publication date in latest.json",
  );
  ensure(
    latest.platforms &&
      JSON.stringify(Object.keys(latest.platforms).sort()) ===
        JSON.stringify(Object.keys(PLATFORMS).sort()),
    "latest.json must contain the complete platform matrix",
  );
  for (const platform of Object.keys(PLATFORMS)) {
    const updater = assetSpecs(config.version, platform).find(
      (asset) => asset.updater,
    );
    const entry = latest.platforms[platform];
    const signature = readSignature(join(directory, `${updater.name}.sig`));
    ensure(
      entry.signature === signature &&
        entry.url ===
          `https://github.com/${repo}/releases/download/${tag}/${encodeURIComponent(updater.name)}`,
      `Invalid signature or download URL in latest.json for ${platform}`,
    );
    verifySignature({
      path: join(directory, updater.name),
      signature,
      publicKey: config.plugins.updater.pubkey,
      expectedVersion: config.version,
    });
  }
  return latest;
}

export function checkVersions(config) {
  const manifest = parseToml(
    readFileSync(join(config.root, "src-tauri", "Cargo.toml"), "utf8"),
  );
  const lock = parseToml(
    readFileSync(join(config.root, "src-tauri", "Cargo.lock"), "utf8"),
  );
  ensure(
    manifest.package?.name === "pixiu-shell" &&
      manifest.package.version === config.version,
    "Cargo.toml version differs",
  );
  const packages = lock.package?.filter(
    (pkg) => pkg.name === "pixiu-shell" && pkg.source === undefined,
  );
  ensure(
    packages?.length === 1 && packages[0].version === config.version,
    "Cargo lockfile version differs",
  );
  return config.version;
}

export function checkSigningKey(config) {
  ensure(
    process.env.TAURI_SIGNING_PRIVATE_KEY,
    "TAURI_SIGNING_PRIVATE_KEY is required",
  );
  const directory = mkdtempSync(join(tmpdir(), "pixiu-signing-check-"));
  try {
    const path = join(directory, "probe");
    writeFileSync(path, "Pixiu Shell release signing preflight");
    const signed = spawnSync(
      process.execPath,
      [
        join(config.root, "node_modules", "@tauri-apps", "cli", "tauri.js"),
        "signer",
        "sign",
        "--app-version",
        config.version,
        path,
      ],
      { encoding: "utf8", windowsHide: true },
    );
    // The signer output is deliberately not forwarded: a misconfigured secret
    // must never become part of a CI log.
    ensure(
      signed.status === 0,
      "Signing probe failed; check the updater private key and password",
    );
    verifyMinisign({
      path,
      signature: readSignature(`${path}.sig`),
      publicKey: config.plugins.updater.pubkey,
      expectedVersion: config.version,
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function checkPublish({ config, tag, metadata, published }) {
  checkTag(config, tag);
  ensure(
    metadata.isDraft === true && metadata.isPrerelease === false,
    "Only a stable draft can be published",
  );
  ensure(
    metadata.name === `${config.productName} ${tag}`,
    "Release title does not match",
  );
  ensure(
    metadata.body?.trim() === releaseNotes(config),
    "Release body differs from committed notes",
  );
  ensure(Array.isArray(published), "Invalid published release list");
  const current = config.version.split(".").map(BigInt);
  for (const release of published) {
    if (
      release.isDraft ||
      release.isPrerelease ||
      !/^v\d+\.\d+\.\d+$/.test(release.tagName)
    )
      continue;
    const other = release.tagName.slice(1).split(".").map(BigInt);
    let comparison = 0;
    for (let index = 0; index < current.length; index++) {
      if (other[index] !== current[index]) {
        comparison = other[index] > current[index] ? 1 : -1;
        break;
      }
    }
    ensure(
      comparison < 0,
      `${release.tagName} is already published; refusing to replace it or move latest backwards`,
    );
  }
}

export function runCli(options, execute) {
  try {
    const { values } = parseArgs({
      options: Object.fromEntries(
        Object.entries(options).map(([name, type]) => [name, { type }]),
      ),
      allowPositionals: false,
    });
    execute(values);
  } catch (error) {
    console.error(`[release] ${error.message}`);
    process.exitCode = 1;
  }
}
