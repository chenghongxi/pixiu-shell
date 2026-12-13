#!/usr/bin/env node
// 生成 Tauri 自动更新用的 latest.json。
//
// 更新端点固定为 releases/latest/download/latest.json，所以这个文件必须作为**正式版**
// release 的附件上传，且文件名就是 latest.json。
//
// 用法（在打完包、签名产物已生成 .sig 之后）：
//   node scripts/latest-json.mjs --tag v0.9.29
//   node scripts/latest-json.mjs --tag v0.9.29 --notes RELEASE_NOTES.md
//   node scripts/latest-json.mjs --tag v0.9.29 --repo chenghongxi/pixiu-shell
//
// 输出写到 src-tauri/target/release/bundle/latest.json。

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, basename } from "node:path";

const ROOT = process.cwd();
const BUNDLE = join(ROOT, "src-tauri", "target", "release", "bundle");
const CONFIG = JSON.parse(readFileSync(join(ROOT, "src-tauri", "tauri.conf.json"), "utf8"));

function arg(name, fallback = null) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  if (!value || value.startsWith("--")) fail(`--${name} 需要一个值`);
  return value;
}

function fail(message) {
  console.error(`[latest-json] ${message}`);
  process.exit(1);
}

const tag = arg("tag");
if (!tag) fail("缺少 --tag（把发布用的 tag 传进来，例如 v0.9.29）");
const version = tag.replace(/^v/i, "");
if (version !== CONFIG.version) {
  fail(`tag ${tag} 与 tauri.conf.json 的 version ${CONFIG.version} 不一致；先改版本号再打包`);
}

const repo = arg("repo", "chenghongxi/pixiu-shell");
const notesFile = arg("notes");
const notes = notesFile
  ? readFileSync(join(ROOT, notesFile), "utf8").trim()
  : `${CONFIG.productName} ${version}`;

/** 产物目录 → 平台键。Tauri 的键名是 <os>-<arch>，arch 用构建机的。 */
function platformKey(kind) {
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  if (kind === "windows") return `windows-${arch}`;
  if (kind === "darwin") return `darwin-${arch}`;
  return `linux-${arch}`;
}

/** 每个平台只认 Tauri updater 能直接安装的那一种产物。 */
const CANDIDATES = [
  { kind: "windows", dir: "nsis", match: (name) => name.endsWith("-setup.exe") },
  { kind: "darwin", dir: "macos", match: (name) => name.endsWith(".app.tar.gz") },
  { kind: "linux", dir: "appimage", match: (name) => name.endsWith(".AppImage") },
];

function findArtifact(candidate) {
  const dir = join(BUNDLE, candidate.dir);
  if (!existsSync(dir)) return null;
  for (const name of readdirSync(dir)) {
    if (!candidate.match(name)) continue;
    const path = join(dir, name);
    const signature = `${path}.sig`;
    if (!existsSync(signature)) {
      fail(
        `缺少签名文件 ${basename(signature)}：请确认打包时设置了 TAURI_SIGNING_PRIVATE_KEY ` +
          `且 bundle.createUpdaterArtifacts 为 true`,
      );
    }
    return {
      name,
      signature: readFileSync(signature, "utf8").trim(),
      size: statSync(path).size,
    };
  }
  return null;
}

const platforms = {};
for (const candidate of CANDIDATES) {
  const artifact = findArtifact(candidate);
  if (!artifact) continue;
  platforms[platformKey(candidate.kind)] = {
    signature: artifact.signature,
    // 附件名里可能有空格和中文，按 Node 的 url 编码拼进下载地址。
    url: `https://github.com/${repo}/releases/download/${tag}/${encodeURIComponent(artifact.name)}`,
  };
  console.log(
    `[latest-json] ${platformKey(candidate.kind)}: ${artifact.name} ` +
      `(${(artifact.size / 1024 / 1024).toFixed(1)} MB)`,
  );
}

if (!Object.keys(platforms).length) {
  fail(`在 ${BUNDLE} 下没找到任何带 .sig 的更新产物；先跑 npm run tauri build`);
}

const output = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms,
};
const target = join(BUNDLE, "latest.json");
writeFileSync(target, `${JSON.stringify(output, null, 2)}\n`, "utf8");
console.log(`[latest-json] 写入 ${target}`);
console.log(`[latest-json] 记得把它作为 ${tag} 这个 release 的附件上传`);
