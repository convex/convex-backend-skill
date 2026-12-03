#!/usr/bin/env node
// Starts the Convex MCP server by running `convex mcp start` from the
// project's own convex package (see lib/convex-cli.mjs), with stdin/stdout passed straight through
// so Claude Code talks to it over stdio. .mcp.json used to run
// `npx -y convex@1.46.0 mcp start`, but the plugin directory refuses package
// launchers, so the server now needs the convex package installed in the
// project (every Convex app has it). Claude Code starts MCP servers in the
// user's project, so the relative node_modules path resolves there.

import { spawn } from "node:child_process";
import { convexCommand } from "../lib/convex-cli.mjs";

const cmd = convexCommand(["mcp", "start", ...process.argv.slice(2)]);

if (!cmd) {
  process.stderr.write(
    "Convex MCP: the convex package isn't installed in this folder. Install it in the project, then restart Claude Code.\n",
  );
  process.exit(1);
}

const child = spawn(cmd.file, cmd.args, { stdio: "inherit" });
child.on("error", (err) => {
  process.stderr.write(`Convex MCP: ${err.message}\n`);
  process.exit(1);
});
child.on("exit", (code) => process.exit(code ?? 0));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
