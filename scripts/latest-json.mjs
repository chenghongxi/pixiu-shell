#!/usr/bin/env node
import { aggregateRelease, readConfig, runCli } from "./release-lib.mjs";

runCli(
  {
    tag: "string",
    repo: "string",
    notes: "string",
    input: "string",
    output: "string",
  },
  (options) => {
    const result = aggregateRelease({
      config: readConfig(),
      tag: options.tag,
      repo: options.repo,
      notesFile: options.notes,
      input: options.input ?? "release-artifacts",
      output: options.output ?? "release",
    });
    console.log(
      `Release ${result.version}: ${Object.keys(result.platforms).join(", ")}`,
    );
    console.log(
      "latest.json and SHA256SUMS generated; run release:verify before uploading.",
    );
  },
);
