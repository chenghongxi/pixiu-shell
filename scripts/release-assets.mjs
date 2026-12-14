#!/usr/bin/env node
import { readConfig, runCli, stagePlatform } from "./release-lib.mjs";

runCli(
  { platform: "string", bundle: "string", output: "string" },
  (options) => {
    if (!options.platform || !options.bundle || !options.output) {
      throw new Error(
        "Required: --platform <os-arch> --bundle <bundle-directory> --output <empty-directory>",
      );
    }
    const result = stagePlatform({
      config: readConfig(),
      platform: options.platform,
      bundleDir: options.bundle,
      output: options.output,
    });
    console.log(
      `Staged ${result.platform}: ${result.files.map((file) => file.name).join(", ")}`,
    );
  },
);
