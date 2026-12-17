#!/usr/bin/env node
// Stop hook: when the agent finishes its turn, run the project's own
// `node_modules/.bin/tsc --noEmit` and block the stop on real TypeScript
// errors. `next dev` and the browser can look fine while tsc is red (a dropped
// export, a bad Id<...>), so this backs the skills' "self-verify before you
// stop" rule.
//
// It runs nothing that talks to a server. `convex codegen` and
// `convex dev --once` both send the code to the project's deployment, so the
// hook leaves them to Claude, where they go through Claude Code's normal
// permission prompt and the person decides.
//
// When tsc passes, the hook reads the session transcript (the local JSONL file
// at `transcript_path` in the Stop payload). If Claude edited a file in convex/
// after its last successful `convex dev` or `convex deploy` this turn, and
// .env.local names a CONVEX_DEPLOYMENT, the hook stops the turn once and asks
// Claude to deploy (if the user asked for that) or to tell the user the change
// isn't deployed yet. Schema validation and index errors only show up then.
//
// Why Stop (not PostToolUse, where this hook used to live): any mid-turn
// trigger fires BETWEEN coupled multi-file edits — file A references a symbol
// that only exists once file B lands two edits later — so the check fails
// spuriously and trains the agent to ignore it. Stop runs when the turn is
// COMPLETE, i.e. after all coupled edits have landed. A Stop hook can still
// block/inform: exit 2 prevents the agent from stopping and feeds stderr back
// to it, so real errors get fixed before the turn ends.
//
// Design notes:
// - Self-guards short-circuit BEFORE any real work, each an instant silent
//   exit 0: `stop_hook_active` (loop guard — if we already blocked this stop
//   once, don't block again), no convex/ directory, no node_modules, and no
//   uncommitted convex/*.ts changes (skips purely conversational turns).
// - Hard ~90s budget. If tsc hits it, ALLOW (exit 0) — a slow verify must
//   never wedge the session.
// - Blocks (exit 2) only when tsc output contains `error TS\d+`. A missing
//   tsc, warnings and timeouts never block.
// - `main()` is exported with injectable exec/fs/clock so the test suite can
//   fake the process boundary; the CLI entrypoint wires the real ones.

import { spawnSync } from "node:child_process";
import {
  existsSync as realExistsSync,
  readFileSync as realReadFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const OVERALL_BUDGET_MS = 90_000;
const GIT_TIMEOUT_MS = 10_000;
const TAIL_LINES = 40;

const ALLOW = { exitCode: 0, stderr: "" };

// Real exec: run a child process synchronously, never throw. Timeouts and
// missing binaries are reported as flags rather than exceptions so the
// decision logic (and its tests) stay linear.
function realExec(file, args, { cwd, timeout, env } = {}) {
  const r = spawnSync(file, args, {
    cwd,
    timeout,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    status: r.status,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    timedOut: r.error?.code === "ETIMEDOUT",
    notFound: r.error?.code === "ENOENT",
  };
}

// Last N lines of combined output — the tail is where tsc errors
// land, and it caps the report so a cascade can't flood the context.
function tail(output, n = TAIL_LINES) {
  const lines = output.split("\n").filter(Boolean);
  const kept = lines.slice(-n);
  const omitted =
    lines.length > n ? `… ${lines.length - n} earlier line(s) omitted.\n` : "";
  return omitted + kept.join("\n");
}

// A tool missing from node_modules/.bin (ENOENT) must not block.
function isMissingBinary(result) {
  return (
    result.notFound ||
    /could not determine executable|command not found|not found/i.test(
      `${result.stdout}${result.stderr}`,
    )
  );
}

// Run only the project's own node_modules/.bin/<name>. When it isn't
// installed, spawnSync fails with ENOENT, realExec sets notFound, and
// isMissingBinary skips the step instead of blocking the turn. The plugin
// directory refuses hooks that call a package launcher, so there is no
// fallback that downloads the tool.
function resolveBin(cwd, name, args, _existsSync) {
  return { file: resolve(cwd, "node_modules", ".bin", name), args };
}

// Uncommitted convex/*.ts source changes (the "did this turn touch the
// backend?" signal). Skips _generated/ and .d.ts, matches .ts/.tsx.
function touchedConvexTs(porcelain) {
  return porcelain.split("\n").some((line) => {
    // Porcelain: `XY path` (or `XY old -> new` for renames — take the new).
    const path = line.slice(3).split(" -> ").pop()?.trim() ?? "";
    return (
      /(^|\/)convex\//.test(path) &&
      /\.tsx?$/.test(path) &&
      !path.endsWith(".d.ts") &&
      !path.includes("/_generated/")
    );
  });
}

// Largest transcript the deploy check will read. Past this, it skips the check
// rather than slow down every stop.
const MAX_TRANSCRIPT_BYTES = 50 * 1024 * 1024;

// A Write, Edit or MultiEdit of a backend source file under convex/.
function isConvexEdit(name, input) {
  if (!/^(Write|Edit|MultiEdit)$/.test(name)) return false;
  const path = String(input?.file_path ?? "");
  return (
    /(^|\/)convex\//.test(path) &&
    /\.(ts|tsx|js|mjs)$/.test(path) &&
    !path.includes("/_generated/") &&
    !path.endsWith(".d.ts")
  );
}

// A Bash call that pushes functions: `convex dev` (once or watching) or
// `convex deploy`. `--help` only prints usage.
function isDeployCommand(name, input) {
  if (name !== "Bash") return false;
  const cmd = String(input?.command ?? "");
  return /\bconvex\s+(dev|deploy)\b/.test(cmd) && !/--help\b/.test(cmd);
}

// Reads the transcript since the user's last prompt and reports whether a
// convex/ edit came after the last successful deploy. Lines that aren't JSON
// are skipped; main() allows the stop when the file can't be read at all.
export function editedAfterDeploy(transcriptText) {
  const entries = [];
  for (const line of transcriptText.split("\n")) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      // A partly written last line; skip it.
    }
  }
  // The turn starts at the last user message that is a prompt rather than
  // tool results.
  let start = 0;
  entries.forEach((e, i) => {
    if (e.type !== "user" || e.isMeta) return;
    const content = e.message?.content;
    const text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content.map((c) => (c?.type === "text" ? c.text : "")).join("")
          : "";
    // Claude Code feeds a blocking Stop hook's message back as a user message
    // that starts "Stop hook feedback:"; it continues the same turn.
    const isPrompt =
      (typeof content === "string" ||
        (Array.isArray(content) &&
          content.length > 0 &&
          content.every((c) => c?.type !== "tool_result"))) &&
      !text.startsWith("Stop hook feedback:");
    if (isPrompt) start = i;
  });
  // `npx convex dev` left running in the background (in any turn) pushes every
  // saved change by itself, so there is nothing to remind about.
  const watching = entries.some(
    (e) =>
      e.type === "assistant" &&
      Array.isArray(e.message?.content) &&
      e.message.content.some(
        (c) =>
          c?.type === "tool_use" &&
          isDeployCommand(c.name, c.input) &&
          /\bconvex\s+dev\b/.test(c.input.command) &&
          !/--once\b/.test(c.input.command) &&
          (c.input.run_in_background === true ||
              // `npx convex dev &` or `nohup npx convex dev > log 2>&1 & disown`
              /\bconvex\s+dev\b[^;|]*?(?<![&>0-9])&(?!&)/.test(c.input.command)),
      ),
  );
  if (watching) return false;
  const failed = new Set();
  for (const e of entries.slice(start)) {
    if (e.type !== "user" || !Array.isArray(e.message?.content)) continue;
    for (const c of e.message.content) {
      if (c?.type === "tool_result" && c.is_error) failed.add(c.tool_use_id);
    }
  }
  let lastEdit = -1;
  let lastDeploy = -1;
  entries.slice(start).forEach((e, i) => {
    if (e.type !== "assistant" || !Array.isArray(e.message?.content)) return;
    for (const c of e.message.content) {
      if (c?.type !== "tool_use") continue;
      if (isConvexEdit(c.name, c.input)) lastEdit = i;
      if (isDeployCommand(c.name, c.input) && !failed.has(c.id)) lastDeploy = i;
    }
  });
  return lastEdit > lastDeploy;
}

export function main(payload, overrides = {}) {
  const {
    exec = realExec,
    existsSync = realExistsSync,
    readFileSync = realReadFileSync,
    statSize = (path) => statSync(path).size,
    now = Date.now,
    budgetMs = OVERALL_BUDGET_MS,
  } = overrides;

  // --- Self-guards: each an instant silent allow, before any real work. ---

  // Loop guard: we already blocked this stop once; the agent has been
  // informed. Blocking again would spin forever on unfixable errors.
  if (payload.stop_hook_active) return ALLOW;

  const cwd = payload.cwd ?? process.cwd();

  // Only act in a project with a Convex backend and installed tooling.
  if (!existsSync(resolve(cwd, "convex"))) return ALLOW;
  if (!existsSync(resolve(cwd, "node_modules"))) return ALLOW;

  const deadline = now() + budgetMs;
  const remaining = () => deadline - now();

  // Only verify when the turn actually touched convex/*.ts — skips purely
  // conversational turns. (If this isn't a git repo we can't tell; verify
  // anyway, matching the beta's Stop-hook behavior.)
  const git = exec("git", ["status", "--porcelain"], {
    cwd,
    timeout: GIT_TIMEOUT_MS,
  });
  if (git.status === 0 && !touchedConvexTs(git.stdout)) return ALLOW;

  const block = (leg, output) => {
    const report = tail(output.trim() || `(no output; ${leg} exited non-zero)`);
    return {
      exitCode: 2,
      stderr:
        `convex plugin: end-of-turn verify failed at \`${leg}\` — fix these ` +
        `errors before finishing the turn:\n${report}\n` +
        `If errors point at convex/_generated (a missing module, or a name ` +
        `missing from \`api\` or \`internal\`), the generated code is out of ` +
        `date: run \`npx convex codegen\`, which sends your functions to the ` +
        `project's deployment.\n`,
    };
  };

  // --- `tsc --noEmit` ---------------------------------------------------------
  if (remaining() > 0) {
    const convexTsconfig = existsSync(resolve(cwd, "convex", "tsconfig.json"));
    const rootTsconfig = existsSync(resolve(cwd, "tsconfig.json"));
    if (convexTsconfig || rootTsconfig) {
      const tscArgs = convexTsconfig
        ? ["--noEmit", "-p", resolve(cwd, "convex")]
        : ["--noEmit"];
      const { file, args } = resolveBin(cwd, "tsc", tscArgs, existsSync);
      const r = exec(file, args, { cwd, timeout: remaining() });
      if (r.timedOut) return ALLOW;
      const out = `${r.stdout}${r.stderr}`;
      // Block ONLY on real tsc diagnostics; a missing tsc, warnings, or
      // other non-error output must not block the agent.
      if (r.status !== 0 && /error TS\d+/.test(out)) {
        return block("tsc --noEmit", out);
      }
    }
  }

  // --- Deploy reminder: read-only, never runs the CLI. -----------------------
  let envLocal = "";
  try {
    envLocal = readFileSync(resolve(cwd, ".env.local"), "utf8");
  } catch {
    return ALLOW; // No .env.local: no deployment to deploy to.
  }
  const deployment = /(?:^|\n)\s*CONVEX_DEPLOYMENT\s*=\s*([^\s#]+)/.exec(
    envLocal,
  )?.[1];
  if (!deployment || !payload.transcript_path) return ALLOW;
  let transcript;
  try {
    if (statSize(payload.transcript_path) > MAX_TRANSCRIPT_BYTES) return ALLOW;
    transcript = readFileSync(payload.transcript_path, "utf8");
  } catch {
    return ALLOW;
  }
  if (editedAfterDeploy(transcript)) {
    return {
      exitCode: 2,
      stderr:
        `convex plugin: you changed convex/ this turn but didn't deploy it ` +
        `to ${deployment}, so errors that only show up when deploying ` +
        `(schema validation, index names) haven't been checked. If the user ` +
        `asked you to run or deploy the app, run \`npx convex dev --once\`. ` +
        `Otherwise, tell them the change hasn't been deployed yet and offer ` +
        `to do it.\n`,
    };
  }

  return ALLOW;
}

// --- CLI entrypoint (what Claude Code invokes on Stop) -----------------------
const invokedDirectly =
  process.argv[1] &&
  realExistsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  let payload = {};
  try {
    payload = JSON.parse(realReadFileSync(0, "utf8") || "{}");
  } catch {
    // Unparseable stdin → treat as an empty payload (guards will allow).
  }
  const result = main(payload);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(result.exitCode);
}
