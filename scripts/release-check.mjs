#!/usr/bin/env node
import {
  checkSigningKey,
  checkTag,
  checkVersions,
  readConfig,
  releaseNotes,
  runCli,
} from "./release-lib.mjs";

runCli({ tag: "string", signing: "boolean" }, (options) => {
  const config = readConfig();
  checkVersions(config);
  if (options.tag) {
    checkTag(config, options.tag);
    releaseNotes(config);
  }
  if (options.signing) checkSigningKey(config);
  console.log(
    `Release configuration and lockfiles agree on ${config.version}.`,
  );
});
