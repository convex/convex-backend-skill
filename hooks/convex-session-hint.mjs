#!/usr/bin/env node
// SessionStart hook: in a project that uses Convex, tell Claude to load the
// plugin's `convex:design` skill before it writes backend code.
//
// Claude Code loads a skill only when Claude decides the request matches the
// skill's description. In the build test (evals/build-test), 1 of 7 agents
// that were asked to write a Convex backend loaded `convex:design`, and the
// other six wrote unbounded `.collect()` calls at the same rate as agents with
// no plugin. With this hint in context, 7 of 7 loaded the skill.
//
// The hook reads the `cwd` field of the SessionStart payload and looks only at
// that folder: a `convex/` directory, a `convex.json` file, or `convex` in
// package.json's dependencies. In any other project it prints nothing. It
// makes no network requests and writes no files.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const HINT =
  "This project uses Convex. Before you write or edit any file under convex/, " +
  "load the `convex:design` skill with the Skill tool and follow it.";

// True when `dir` has a convex/ directory, a convex.json, or a package.json
// that lists `convex` under dependencies or devDependencies.
export function usesConvex(dir, fs = { existsSync, readFileSync }) {
  if (fs.existsSync(join(dir, "convex"))) return true;
  if (fs.existsSync(join(dir, "convex.json"))) return true;
  try {
    const pkg = JSON.parse(fs.readFileSync(join(dir, "package.json"), "utf8"));
    return Boolean(pkg.dependencies?.convex || pkg.devDependencies?.convex);
  } catch {
    // No package.json, or one that isn't valid JSON: not a Convex project.
    return false;
  }
}

// Returns the JSON string Claude Code expects on stdout from a SessionStart
// hook, or "" when the project doesn't use Convex.
export function main(payload, fs) {
  const dir = typeof payload?.cwd === "string" ? payload.cwd : process.cwd();
  if (!usesConvex(dir, fs)) return "";
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: HINT,
    },
  });
}

const invokedDirectly =
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  let payload = {};
  try {
    payload = JSON.parse(readFileSync(0, "utf8") || "{}");
  } catch {
    // Unparseable stdin: fall back to process.cwd() in main().
  }
  const out = main(payload);
  if (out) process.stdout.write(out);
  process.exit(0);
}
