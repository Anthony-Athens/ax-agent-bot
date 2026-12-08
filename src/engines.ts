import { spawn, execFile } from "node:child_process";
import { Codex } from "@openai/codex-sdk";
import type { Engine } from "./jobs.js";

export interface EngineResult {
  /** The agent's final reply, shown in the Discord thread. */
  text: string;
  /** Commit message the agent suggested, if it gave one. */
  commitMessage?: string;
}

/** Rules every job gets, whichever engine runs it. The bot does all git work itself. */
const RULES = [
  "You are working unattended on a task sent from a phone. Nobody can answer questions mid-task, so make reasonable choices and say what you assumed.",
  "The repo is already on a fresh branch for this task. Edit files in this repo only.",
  "Do not run git commit, push, merge, checkout, switch, reset, rebase, stash or branch. The owner reviews and commits from Discord.",
  "If the repo has lint, typecheck or test scripts, run the relevant ones and fix what you broke.",
  "Finish with a short summary of what you changed and anything left to do.",
  "On the very last line, write: Commit message: <one line, imperative mood, under 72 characters>",
].join("\n");

/** Tools Claude may use without asking. Anything else is refused (dontAsk mode). */
const CLAUDE_ALLOWED = [
  "Read",
  "Glob",
  "Grep",
  "Edit",
  "Write",
  "TodoWrite",
  "Bash(npm run lint:*)",
  "Bash(npm run typecheck:*)",
  "Bash(npm run test:*)",
  "Bash(npm test:*)",
  "Bash(npm run build:*)",
  "Bash(npm run format:*)",
  "Bash(npx tsc:*)",
  "Bash(git status:*)",
  "Bash(git diff:*)",
  "Bash(git log:*)",
  "Bash(git show:*)",
];

const CLAUDE_DENIED = [
  "Bash(git commit:*)",
  "Bash(git push:*)",
  "Bash(git merge:*)",
  "Bash(git checkout:*)",
  "Bash(git switch:*)",
  "Bash(git reset:*)",
  "Bash(git rebase:*)",
  "Bash(git stash:*)",
  "Bash(git branch:*)",
];

export async function runEngine(engine: Engine, prompt: string, cwd: string, signal: AbortSignal, claudePath: string): Promise<EngineResult> {
  const raw = engine === "codex" ? await runCodex(prompt, cwd, signal) : await runClaude(prompt, cwd, signal, claudePath);
  return splitCommitMessage(raw);
}

function splitCommitMessage(text: string): EngineResult {
  const match = text.match(/^\s*\**Commit message:?\**:?\s*(.+?)\s*$/im);
  if (!match) return { text: text.trim() };
  const commitMessage = match[1].replace(/^[`"']|[`"']$/g, "").trim();
  return { text: text.replace(match[0], "").trim(), commitMessage: commitMessage || undefined };
}

// ---- Claude: the installed Claude Code CLI in headless mode -------------------

function runClaude(prompt: string, cwd: string, signal: AbortSignal, claudePath: string): Promise<string> {
  const args = [
    "-p",
    "--output-format", "json",
    "--permission-mode", "dontAsk",
    "--allowedTools", ...CLAUDE_ALLOWED,
    "--disallowedTools", ...CLAUDE_DENIED,
    "--append-system-prompt", RULES,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(claudePath, args, { cwd, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));

    const onAbort = () => killTree(child.pid);
    if (signal.aborted) onAbort();
    signal.addEventListener("abort", onAbort, { once: true });

    child.on("error", (err) => {
      signal.removeEventListener("abort", onAbort);
      reject(new Error(`couldn't start Claude Code (${claudePath}): ${err.message}`));
    });
    child.on("close", (code) => {
      signal.removeEventListener("abort", onAbort);
      if (signal.aborted) return reject(new Error("aborted"));
      try {
        const out = JSON.parse(stdout);
        if (out.is_error) return reject(new Error(`Claude: ${out.result || out.subtype || "error"}`));
        resolve(String(out.result ?? ""));
      } catch {
        reject(new Error(`Claude exited with code ${code}: ${(stderr || stdout).trim().slice(0, 500)}`));
      }
    });

    // The prompt goes in on stdin, so quotes and newlines in it can't break the command line.
    child.stdin.end(prompt);
  });
}

/** Stops a process and everything it started (on Windows, killing the parent alone leaves children running). */
function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") {
    execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
  } else {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
}

// ---- Codex: the Codex SDK, using the existing `codex login` ------------------

async function runCodex(prompt: string, cwd: string, signal: AbortSignal): Promise<string> {
  const codex = new Codex();
  const thread = codex.startThread({
    workingDirectory: cwd,
    sandboxMode: "workspace-write",
    approvalPolicy: "never",
  });
  const turn = await thread.run(`${RULES}\n\nTask:\n${prompt}`, { signal });
  return turn.finalResponse;
}
