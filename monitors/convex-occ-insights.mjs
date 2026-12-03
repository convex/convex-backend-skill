#!/usr/bin/env node
// Monitor: every 10 minutes runs `convex insights` (lib/convex-cli.mjs) in the
// project in the current directory and prints only insight lines (OCC
// conflicts, read limits) that weren't in the previous run, so each
// notification is something new. Replaces the old inline `sh -c` loop in
// monitors.json, which the plugin directory refuses.
//
// The first successful run is kept as a baseline without printing, so old
// insights from the last 72 hours don't fire on startup. It skips the run
// when .env.local has no CONVEX_DEPLOYMENT, when the deployment is anonymous
// (`convex insights` needs a cloud deployment with user auth), when the
// project has no convex package, or when the command fails. The previous
// run's lines are kept in memory, so nothing is written to disk.

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { convexCommand } from "../lib/convex-cli.mjs";

const POLL_MS = 10 * 60 * 1000;
const INSIGHT_RE = /occ|conflict|bytes read|documents read|limit|threshold/i;

let previous = null; // Set of lines from the last successful run

function deploymentLine() {
  try {
    return readFileSync(".env.local", "utf8").match(/^CONVEX_DEPLOYMENT=(.*)$/m)?.[1];
  } catch {
    return undefined;
  }
}

function poll() {
  const deployment = deploymentLine();
  const cmd = convexCommand(["insights"]);
  if (!deployment || deployment.startsWith("anonymous") || !cmd) {
    return;
  }
  execFile(cmd.file, cmd.args, { timeout: 120_000 }, (err, stdout) => {
    if (err || !stdout.trim()) return;
    const lines = new Set(stdout.split("\n").filter((l) => INSIGHT_RE.test(l)));
    if (previous) {
      for (const line of lines) {
        if (!previous.has(line)) process.stdout.write(line + "\n");
      }
    }
    previous = lines;
  });
}

poll();
setInterval(poll, POLL_MS);
