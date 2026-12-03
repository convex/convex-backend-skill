// Finds the Convex CLI installed in the project in the current directory and
// returns the command that runs it. Used by mcp/convex-mcp.mjs and the
// monitors in monitors/, which may not use npx (the plugin directory refuses
// package launchers).
//
// It runs the convex package's JS entry, node_modules/convex/bin/main.js
// (the "bin" in convex's package.json), with the current Node binary rather
// than node_modules/.bin/convex. On Windows that .bin file is a shell script
// next to convex.cmd and convex.ps1 shims, and child_process.spawn can't run
// any of them without a shell, so spawning it there fails.

import { existsSync } from "node:fs";
import { resolve } from "node:path";

const CONVEX_ENTRY = resolve("node_modules", "convex", "bin", "main.js");

/**
 * Returns `{ file, args }` for `spawn`/`execFile` that runs `convex <args>`,
 * or `null` when the project has no convex package installed.
 */
export function convexCommand(args) {
  if (!existsSync(CONVEX_ENTRY)) return null;
  return { file: process.execPath, args: [CONVEX_ENTRY, ...args] };
}
