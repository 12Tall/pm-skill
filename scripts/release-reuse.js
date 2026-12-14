#!/usr/bin/env node

import { pathToFileURL } from "node:url";

import {
  findVerifiedRun as findGenericVerifiedRun,
  runReleaseReuseCli,
} from "../src/release-reuse.js";

const DEFAULTS = Object.freeze({
  workflow: "ci-matrix.yml",
  requiredJobs: Object.freeze([
    "ubuntu-24.04 / Node 22.13.0",
    "ubuntu-24.04 / Node 26.13.1",
    "windows-latest / Node 22.13.0",
    "windows-latest / Node 26.13.1",
  ]),
  event: "workflow_dispatch",
});

export function findVerifiedRun({ sha, repository, runs, jobsByRun }) {
  return findGenericVerifiedRun({
    sha,
    repository,
    runs,
    jobsByRun,
    ...DEFAULTS,
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await runReleaseReuseCli(process.argv.slice(2), DEFAULTS);
}
