import { execFile } from "node:child_process";

/** Runs git in a repo and returns trimmed stdout. Throws with git's own message on failure. */
export function git(cwd: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, windowsHide: true, maxBuffer: 50 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`git ${args[0]} failed: ${(stderr || stdout || err.message).trim()}`));
      else resolve(stdout.trimEnd());
    });
  });
}

export async function currentBranch(cwd: string): Promise<string> {
  return git(cwd, "rev-parse", "--abbrev-ref", "HEAD");
}

/** Uncommitted changes, including new files (one `git status --short` line each). */
export async function statusLines(cwd: string): Promise<string[]> {
  const out = await git(cwd, "status", "--porcelain");
  return out ? out.split("\n") : [];
}

/**
 * Puts the repo on a fresh job branch cut from the latest base branch.
 * Refuses if the checkout has uncommitted changes, so earlier work is never mixed in or lost.
 * Returns the commit the branch started from, and a note if the base couldn't be updated.
 */
export async function startJobBranch(cwd: string, base: string, branch: string): Promise<{ baseSha: string; note?: string }> {
  const hasCommits = await git(cwd, "rev-parse", "--verify", "-q", "HEAD").then(() => true, () => false);
  if (!hasCommits) {
    throw new Error("this repo has no commits yet, so there's nothing to branch from. Make a first commit in it, then try again.");
  }
  const dirty = await statusLines(cwd);
  if (dirty.length) {
    const on = await currentBranch(cwd);
    throw new Error(`the repo has uncommitted changes on \`${on}\`. Finish that job with !commit or !discard first.`);
  }
  await git(cwd, "checkout", base);
  let note: string | undefined;
  // Repos with no remote (local-only) have nothing to pull, so only update when the branch tracks one.
  if (await hasUpstream(cwd, base)) {
    try {
      await git(cwd, "pull", "--ff-only");
    } catch (err) {
      note = `Couldn't update ${base} from GitHub, so the job starts from the local copy. (${(err as Error).message.slice(0, 200)})`;
    }
  }
  const baseSha = await git(cwd, "rev-parse", "HEAD");
  await git(cwd, "checkout", "-b", branch);
  return { baseSha, note };
}

/** True if the branch tracks a remote branch, i.e. there's somewhere to pull from. */
export async function hasUpstream(cwd: string, branch: string): Promise<boolean> {
  return git(cwd, "rev-parse", "--abbrev-ref", `${branch}@{upstream}`).then(() => true, () => false);
}

/** True if the repo has a remote called origin to push to. */
export async function hasOrigin(cwd: string): Promise<boolean> {
  return git(cwd, "remote", "get-url", "origin").then(() => true, () => false);
}

export async function branchExists(cwd: string, branch: string): Promise<boolean> {
  return git(cwd, "rev-parse", "--verify", "-q", `refs/heads/${branch}`).then(() => true, () => false);
}

/** Commits on the branch since the job started. */
export async function commitsSince(cwd: string, baseSha: string, branch: string): Promise<number> {
  return Number(await git(cwd, "rev-list", "--count", `${baseSha}..${branch}`));
}

/**
 * Switches to an existing job branch for a follow-up. If the repo is already on it, its uncommitted
 * work is kept and built on. If it's on another branch with uncommitted changes, refuses rather than mix them in.
 */
export async function resumeJobBranch(cwd: string, branch: string): Promise<void> {
  const on = await currentBranch(cwd);
  if (on === branch) return;
  if ((await statusLines(cwd)).length) {
    throw new Error(`the repo has uncommitted changes on \`${on}\`. Finish that job with !commit or !discard first.`);
  }
  await git(cwd, "checkout", branch);
}

/**
 * Throws away a job's uncommitted work: restores tracked files and deletes only the untracked
 * files git reports, so folders that were already there (even empty ones) are left alone.
 */
export async function discardChanges(cwd: string): Promise<void> {
  const untracked = (await git(cwd, "ls-files", "--others", "--exclude-standard", "-z")).split("\0").filter(Boolean);
  await git(cwd, "reset", "--hard");
  for (let i = 0; i < untracked.length; i += 100) {
    await git(cwd, "clean", "-f", "--", ...untracked.slice(i, i + 100));
  }
}

/** Stages everything on the job branch and returns the diff against where the job started. */
export async function jobDiff(cwd: string, baseSha: string): Promise<{ stat: string; patch: string }> {
  await git(cwd, "add", "-A");
  const stat = await git(cwd, "diff", "--cached", "--stat", baseSha);
  const patch = await git(cwd, "diff", "--cached", baseSha);
  return { stat, patch };
}
