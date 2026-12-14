#!/usr/bin/env node
import { readConfig, runCli, verifyRelease } from "./release-lib.mjs";

runCli(
  { tag: "string", repo: "string", notes: "string", dir: "string" },
  (options) => {
    const result = verifyRelease({
      config: readConfig(),
      tag: options.tag,
      repo: options.repo,
      notesFile: options.notes,
      directory: options.dir ?? "release",
    });
    console.log(
      `Verified complete release ${result.version}: checksums, platform URLs and updater signatures.`,
    );
  },
);
