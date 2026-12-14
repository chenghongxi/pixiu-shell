#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { checkPublish, readConfig, runCli } from "./release-lib.mjs";

runCli(
  { tag: "string", metadata: "string", published: "string" },
  (options) => {
    if (!options.metadata || !options.published)
      throw new Error("--metadata and --published are required");
    checkPublish({
      config: readConfig(),
      tag: options.tag,
      metadata: JSON.parse(readFileSync(options.metadata, "utf8")),
      published: JSON.parse(readFileSync(options.published, "utf8")),
    });
    console.log(`Draft ${options.tag} is eligible for publication.`);
  },
);
