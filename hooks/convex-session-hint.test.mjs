// node --test suite for hooks/convex-session-hint.mjs (SessionStart hint).
//
// Each test spawns `node convex-session-hint.mjs` the way Claude Code does on
// SessionStart, writes the payload to stdin, and checks stdout.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HINT } from "./convex-session-hint.mjs";

const HOOK = join(dirname(fileURLToPath(import.meta.url)), "convex-session-hint.mjs");

function run(cwd) {
  const res = spawnSync("node", [HOOK], {
    input: JSON.stringify({ hook_event_name: "SessionStart", cwd }),
    encoding: "utf8",
  });
  assert.equal(res.status, 0);
  return res.stdout;
}

function project(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "session-hint-"));
  for (const [name, body] of Object.entries(files)) {
    if (body === null) mkdirSync(join(dir, name));
    else writeFileSync(join(dir, name), body);
  }
  return dir;
}

function hintFrom(stdout) {
  const out = JSON.parse(stdout).hookSpecificOutput;
  assert.equal(out.hookEventName, "SessionStart");
  return out.additionalContext;
}

test("prints nothing in a project without Convex", () => {
  assert.equal(run(project()), "");
  assert.equal(
    run(project({ "package.json": JSON.stringify({ dependencies: { react: "19" } }) })),
    "",
  );
});

test("prints nothing when package.json is not valid JSON", () => {
  assert.equal(run(project({ "package.json": "{" })), "");
});

test("prints the hint when the project has a convex/ directory", () => {
  assert.equal(hintFrom(run(project({ convex: null }))), HINT);
});

test("prints the hint when the project has a convex.json", () => {
  assert.equal(hintFrom(run(project({ "convex.json": "{}" }))), HINT);
});

test("prints the hint when package.json depends on convex", () => {
  const dep = project({ "package.json": JSON.stringify({ dependencies: { convex: "1" } }) });
  const dev = project({ "package.json": JSON.stringify({ devDependencies: { convex: "1" } }) });
  assert.equal(hintFrom(run(dep)), HINT);
  assert.equal(hintFrom(run(dev)), HINT);
});

test("runs when started through a symlinked path", () => {
  const link = join(mkdtempSync(join(tmpdir(), "session-hint-link-")), "hooks");
  symlinkSync(dirname(HOOK), link);
  const res = spawnSync("node", [join(link, "convex-session-hint.mjs")], {
    input: JSON.stringify({ cwd: project({ convex: null }) }),
    encoding: "utf8",
  });
  assert.equal(hintFrom(res.stdout), HINT);
});
