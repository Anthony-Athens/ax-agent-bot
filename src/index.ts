import "dotenv/config";
import { Client, Events, GatewayIntentBits, type Message, type ThreadChannel } from "discord.js";
import { JobQueue, JobStore, type Engine, type Job } from "./jobs.js";
import { RepoRegistry } from "./repos.js";
import { statSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { runEngine } from "./engines.js";
import {
  changedDocuments,
  cleanScratch,
  MAX_UPLOAD_BYTES,
  prepareScratch,
  resolveRepoFile,
  saveAttachments,
  type IncomingFile,
} from "./files.js";
import {
  branchExists,
  checkGitAfterRun,
  commitsSince,
  currentBranch,
  discardChanges,
  git,
  hasOrigin,
  hasUpstream,
  jobDiff,
  resumeJobBranch,
  snapshotGit,
  startJobBranch,
  statusLines,
  type GitSnapshot,
} from "./git.js";

// ---- Config ---------------------------------------------------------------

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name} in .env`);
  return value;
}

const config = {
  token: required("DISCORD_TOKEN"),
  allowedUserId: required("ALLOWED_USER_ID"),
  channelId: required("CHANNEL_ID"),
  defaultEngine: (process.env.DEFAULT_ENGINE === "codex" ? "codex" : "claude") as Engine,
  defaultRepo: process.env.DEFAULT_REPO ?? "AXVital",
  jobsFile: process.env.JOBS_FILE ?? "./data/jobs.json",
  reposFile: process.env.REPOS_FILE ?? "./repos.json",
  stateFile: process.env.STATE_FILE ?? "./data/state.json",
  claudePath: process.env.CLAUDE_PATH || "claude",
  jobTimeoutMinutes: Number(process.env.JOB_TIMEOUT_MINUTES) || 30,
  /** Folders put first on the agents' PATH (semicolon-separated), e.g. where LibreOffice's soffice.exe lives. */
  toolPaths: (process.env.TOOL_PATHS ?? "").split(";").map((p) => p.trim()).filter(Boolean),
  /** Local port held while the bot runs, so a second copy can tell one is already running. */
  lockPort: Number(process.env.LOCK_PORT) || 47821,
};

/**
 * Two copies of the bot would both answer every message, both run jobs in the same repos and overwrite
 * each other's job records. Holding a local port makes a second copy exit at once. The OS frees the port
 * when the process ends, however it ends, so nothing is left to clean up. Exiting with an error lets
 * Task Scheduler try again each minute and take over once the other copy has stopped.
 */
async function holdSingleInstanceLock(): Promise<void> {
  const server = net.createServer();
  await new Promise<void>((resolve) => {
    server.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        console.error(`${new Date().toISOString()} Another copy of the bot is already running (port ${config.lockPort} is held). Exiting.`);
      } else {
        console.error(`${new Date().toISOString()} Couldn't take the single-instance lock:`, err);
      }
      process.exit(1);
    });
    server.listen(config.lockPort, "127.0.0.1", () => resolve());
  });
  server.unref();
}

const store = new JobStore(config.jobsFile);
const queue = new JobQueue();
const repos = new RepoRegistry(config.reposFile, config.stateFile, config.defaultRepo);

const HELP = [
  "**Commands**",
  "`<task>` — new job on the active repo and default engine",
  "`!claude <task>` / `!codex <task>` — pick the engine",
  "`AXScout: <task>` — run one job on another repo (works after an engine prefix too)",
  "`!use <repo>` — switch the active repo",
  "`!repos` — list repos; the active one is marked",
  "`!jobs` — last 5 jobs",
  "`!stop` — stop the running job",
  "`!file <path>` — send a file from the active repo (or the job's repo, in a thread)",
  "`!help` — this message",
  "Attach files to a task or a follow-up and they're saved in the repo's `inbox/` for the agent.",
  "",
  "**Job commands** — in a job's thread, or in the main channel for the active repo's open job",
  "`!diff` — what the job changed (full diff attached)",
  "`!commit [message]` — commit on the job branch (uses the agent's suggested message if you give none)",
  "`!push` — push the job branch to GitHub",
  "`!merge` — merge into the base branch and push it (asks you to confirm with `!merge yes`)",
  "`!discard` — throw the job's changes away (asks you to confirm with `!discard yes`)",
  "Any other reply — a follow-up: the same agent continues on the same branch",
].join("\n");

// ---- The job runner -------------------------------------------------------

/**
 * Runs a job's agent. With `followUp`, continues the job's agent session on its branch instead of starting fresh.
 */
async function runJob(job: Job, signal: AbortSignal, followUp?: string, attachments: IncomingFile[] = []): Promise<void> {
  const thread = (await client.channels.fetch(job.threadId)) as ThreadChannel | null;
  const say = (text: string) => thread?.send(text.slice(0, 1900));
  let timeLimit: AbortSignal | undefined;
  const cwd = job.repoPath;
  const branch = `job/${job.id}`;
  // Git state from just before the agent ran, checked once afterwards (see verifyGit).
  let before: GitSnapshot | undefined;
  const verifyGit = async (): Promise<boolean> => {
    if (!before) return true;
    const snap = before;
    before = undefined;
    const { problems, onBranch } = await checkGitAfterRun(cwd, snap);
    if (problems.length) {
      console.warn(`Job ${job.id} git check:`, problems);
      await say(`⚠️ **The agent did git things it isn't allowed to:**\n${problems.map((p) => `- ${p}`).join("\n")}\nCheck the repo before you merge.`);
    }
    return onBranch;
  };

  try {
    await store.update(job.id, { status: "running" });
    const base = job.baseBranch ?? repos.find(job.repo)?.base ?? "main";

    // Another job's uncommitted work is in the way: say which job, and where to finish it.
    const blocker = await openJobOn(cwd);
    if (blocker && blocker.id !== job.id && (await statusLines(cwd)).length) {
      throw new Error(
        `**${job.repo}** still has uncommitted work from job \`${blocker.id}\` (<#${blocker.threadId}>). ` +
          "Finish it with `!commit` or `!discard` — in that thread, or here in the main channel — then send this again.",
      );
    }

    if (followUp && (await branchExists(cwd, branch))) {
      // Keep building on the job's branch, including any earlier commits and uncommitted work.
      await resumeJobBranch(cwd, branch);
      await say(`Continuing on **${job.engine}** · branch \`${branch}\` · limit ${config.jobTimeoutMinutes} min…`);
    } else {
      // A new job, or a follow-up to one that changed nothing (its empty branch was removed): start a fresh branch.
      const { baseSha, note } = await startJobBranch(cwd, base, branch);
      await store.update(job.id, { branch, baseBranch: base, baseSha, stage: "none" });
      await say(
        `${followUp ? "Continuing" : "Running"} on **${job.engine}** against **${job.repo}** · branch \`${branch}\` · limit ${config.jobTimeoutMinutes} min…`,
      );
      if (note) await say(note);
    }

    // Files you attached go into the repo's inbox/ on the job branch, and the agent is told where they are.
    let prompt = followUp ?? job.prompt;
    if (attachments.length) {
      const saved = await saveAttachments(cwd, attachments);
      prompt += `\n\nI attached ${saved.length} file(s), saved in the repo at: ${saved.join(", ")}`;
      await say(`Saved ${saved.length} attachment(s): ${saved.map((p) => `\`${p}\``).join(", ")}`);
    }

    timeLimit = AbortSignal.timeout(config.jobTimeoutMinutes * 60_000);
    const repo = repos.find(job.repo);
    await prepareScratch(cwd);
    before = await snapshotGit(cwd);
    const out = await runEngine(job.engine, prompt, {
      cwd,
      signal: AbortSignal.any([signal, timeLimit]),
      claudePath: config.claudePath,
      extraAllowed: repo?.allow,
      notes: repo?.notes,
      toolPaths: config.toolPaths,
      resumeId: followUp ? job.sessionId : undefined,
      onSession: (id) => {
        if (id !== job.sessionId) store.update(job.id, { sessionId: id }).catch((e) => console.error(e));
      },
    }).finally(() => cleanScratch(cwd).catch((e) => console.error(e)));
    if (!(await verifyGit())) {
      throw new Error(`the agent left \`${branch}\`, so the bot won't review or commit from here. Look at the repo on the computer.`);
    }

    const changed = await statusLines(cwd);
    if (!changed.length) {
      const commits = job.baseSha ? await commitsSince(cwd, job.baseSha, branch) : 0;
      if (commits === 0) {
        // Nothing to review: go back to the base branch and drop the empty job branch.
        await git(cwd, "checkout", base);
        await git(cwd, "branch", "-D", branch);
        await store.update(job.id, { status: "done", result: out.text, stage: "none" });
        await postLong(thread, "Done. **No files changed.**", out.text);
      } else {
        // Earlier commits are still on the branch; its stage (committed or pushed) stays as it was.
        await store.update(job.id, { status: "done", result: out.text });
        await postLong(thread, `Done. **No new changes.** \`${branch}\` still has ${commits} commit(s) — \`!push\` or \`!merge\` when ready.`, out.text);
      }
      return;
    }

    await store.update(job.id, { status: "done", result: out.text, commitMessage: out.commitMessage, stage: "uncommitted" });
    const files = changed.slice(0, 15).map((l) => `\`${l.trim()}\``).join("\n");
    const more = changed.length > 15 ? `\n…and ${changed.length - 15} more` : "";
    await postLong(thread, "Done.", out.text);
    await sendDocuments(thread, cwd);
    await say(
      `**${changed.length} file(s) with uncommitted changes** on \`${branch}\`:\n${files}${more}\n\n` +
        (out.commitMessage ? `Suggested commit message: *${out.commitMessage}*\n` : "") +
        "Next: `!diff` to review, then `!commit`, `!push`, `!merge` — or `!discard`. Reply here to ask for more changes.",
    );
  } catch (err) {
    // A stopped or failed agent may still have run git commands before it ended.
    await verifyGit().catch((e) => console.error(e));
    const stopped = signal.aborted;
    const timedOut = !stopped && timeLimit?.aborted;
    const message = stopped
      ? "Stopped."
      : timedOut
        ? `Timed out after ${config.jobTimeoutMinutes} minutes.`
        : `Failed: ${(err as Error).message}`;
    await store.update(job.id, { status: stopped ? "stopped" : "failed", result: message });
    // If the agent got partway, leave its work on the branch so it can be reviewed, continued or discarded.
    const onBranch = job.branch && (await currentBranch(cwd).catch(() => "")) === branch;
    const left = onBranch ? await statusLines(cwd).catch(() => []) : [];
    if (left.length) {
      await store.update(job.id, { stage: "uncommitted" });
      await say(
        `${message}\n${left.length} file(s) were changed before it ended. \`!diff\` to look, reply here to continue, or \`!discard\` to throw them away.`,
      );
      return;
    }
    await say(job.sessionId ? `${message} Reply here to try again or continue.` : message);
  }
}

/** Sends a header and a possibly long body; anything over Discord's limit goes in an attached file. */
async function postLong(target: ThreadChannel | null, header: string, body: string): Promise<void> {
  if (!target) return;
  const full = body ? `${header}\n${body}` : header;
  if (full.length <= 1900) {
    await target.send(full);
    return;
  }
  await sendWithFiles(target, `${header}\n${body.slice(0, 1500)}\n…*(full reply attached)*`, [
    { attachment: Buffer.from(body, "utf8"), name: "reply.md" },
  ]);
}

type OutgoingFile = { attachment: Buffer | string; name: string };

/**
 * Sends a message with files. If the bot lacks Discord's Attach Files permission (error 50013),
 * sends the text alone with a note on how to fix it, instead of failing.
 */
async function sendWithFiles(target: ThreadChannel, content: string, files: OutgoingFile[]): Promise<void> {
  try {
    await target.send({ content: content.slice(0, 1900), files });
  } catch (err) {
    if ((err as { code?: number }).code !== 50013) throw err;
    await target.send(
      `${content.slice(0, 1600)}\n\n⚠️ Couldn't attach ${files.map((f) => `\`${f.name}\``).join(", ")}: the bot needs **Attach Files** permission in this channel.`,
    );
  }
}

/** Sends you the documents (.docx, .pdf, …) a job created or changed, up to 10 per message and 10 MB each. */
async function sendDocuments(target: ThreadChannel | null, cwd: string): Promise<void> {
  if (!target) return;
  const docs = await changedDocuments(cwd);
  if (!docs.length) return;
  const fits = docs.filter((d) => statSync(path.join(cwd, d)).size <= MAX_UPLOAD_BYTES);
  const tooBig = docs.filter((d) => !fits.includes(d));
  if (fits.length) {
    await sendWithFiles(
      target,
      `📎 Files from this job:${fits.length > 10 ? ` (first 10 of ${fits.length}; use \`!file <path>\` for the rest)` : ""}`,
      fits.slice(0, 10).map((d) => ({ attachment: path.join(cwd, d), name: path.basename(d) })),
    );
  }
  if (tooBig.length) await target.send(`Too big for Discord (over 10 MB): ${tooBig.map((d) => `\`${d}\``).join(", ")}`);
}

/** `!file <path>`: sends one file from a repo, as it is in the repo's folder right now. */
async function sendRepoFile(message: Message, cwd: string, requested: string): Promise<void> {
  if (!requested) {
    await message.reply("Which file? e.g. `!file resume.pdf` or `!file docs/notes.md`.");
    return;
  }
  const found = resolveRepoFile(cwd, requested);
  if ("error" in found) {
    await message.reply(found.error);
    return;
  }
  await sendWithFiles(message.channel as ThreadChannel, `📎 \`${path.relative(cwd, found.file)}\``, [
    { attachment: found.file, name: path.basename(found.file) },
  ]);
}

// ---- Discord ----------------------------------------------------------------

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
});

client.once(Events.ClientReady, async (c) => {
  await store.load();
  await repos.load();
  console.log(`Logged in as ${c.user.tag}`);
  const channel = await c.channels.fetch(config.channelId);
  if (channel?.isTextBased() && "send" in channel) {
    await channel.send(`Bot online · active repo **${repos.current().name}**. Send a task, or \`!help\`.`);
    if (store.loadWarning) await channel.send(`⚠️ ${store.loadWarning}`);
  }
});

// Without these, one dropped Discord connection or stray rejected promise would crash the bot, and any running job with it.
client.on(Events.Error, (err) => console.error("Discord client error:", err));
client.on(Events.Warn, (msg) => console.warn("Discord client warning:", msg));
process.on("unhandledRejection", (reason) => console.error("Unhandled rejection:", reason));

client.on(Events.MessageCreate, async (message) => {
  // Only you, only in the one channel (or a job thread under it).
  if (message.author.bot) return;
  if (message.author.id !== config.allowedUserId) return;
  const inChannel = message.channelId === config.channelId;
  const inThread = message.channel.isThread() && message.channel.parentId === config.channelId;
  if (!inChannel && !inThread) return;

  try {
    await handle(message, inThread);
  } catch (err) {
    console.error(err);
    await message.reply(`Something broke: ${(err as Error).message}`.slice(0, 1900)).catch(() => {});
  }
});

async function handle(message: Message, inThread: boolean): Promise<void> {
  const text = message.content.trim();
  const files: IncomingFile[] = [...message.attachments.values()].map((a) => ({ name: a.name, url: a.url, size: a.size }));
  if (!text && !files.length) return;

  if (text === "!help") {
    await message.reply(HELP);
    return;
  }
  if (text === "!jobs") {
    const lines = store
      .recent()
      .map((j) => `\`${j.id}\` ${j.status}${j.stage && j.stage !== "none" ? ` (${j.stage})` : ""} · ${j.engine} · ${j.repo} · ${j.prompt.slice(0, 50)}`);
    await message.reply(lines.length ? lines.join("\n") : "No jobs yet.");
    return;
  }
  if (text === "!repos") {
    const active = repos.current().name;
    const lines = repos.all().map((r) => `${r.name === active ? "▶" : "·"} **${r.name}** — \`${r.path}\``);
    await message.reply(lines.join("\n"));
    return;
  }
  const use = text.match(/^!use\s+(\S+)/);
  if (use) {
    const repo = await repos.use(use[1]);
    await message.reply(
      repo
        ? `Active repo is now **${repo.name}**.`
        : `No repo called "${use[1]}". Known: ${repos.all().map((r) => r.name).join(", ")}`,
    );
    return;
  }
  if (text === "!stop") {
    const job = queue.stopCurrent();
    await message.reply(job ? `Stopping \`${job.id}\`…` : "Nothing is running.");
    return;
  }

  const fileCommand = text.match(/^!file\b\s*([\s\S]*)$/);
  if (fileCommand) {
    // In a job thread, the job's repo; in the main channel, the active repo.
    const job = inThread ? store.byThread(message.channelId) : undefined;
    await sendRepoFile(message, job?.repoPath ?? repos.current().path, fileCommand[1].trim());
    return;
  }

  const gitCommand = text.match(/^!(diff|commit|push|merge|discard)\b\s*([\s\S]*)$/);
  if (gitCommand) {
    // In a job thread: that job. In the main channel: the active repo's open job.
    const repo = repos.current();
    const job = inThread ? store.byThread(message.channelId) : await openJobOn(repo.path);
    if (!job) {
      await message.reply(inThread ? "This thread isn't linked to a job." : `**${repo.name}** has no job with changes waiting.`);
      return;
    }
    if (!inThread) await message.reply(`Job \`${job.id}\` on **${job.repo}** (<#${job.threadId}>):`);
    await handleGitCommand(message, job, gitCommand[1], gitCommand[2].trim());
    return;
  }

  if (inThread) {
    if (text.startsWith("!")) {
      await message.reply("Unknown command. Try `!help`.");
      return;
    }
    await queueFollowUp(message, text || "See the attached file(s).", files);
    return;
  }

  let engine = config.defaultEngine;
  let prompt = text;
  const prefix = text.match(/^!(claude|codex)\b\s*([\s\S]*)/);
  if (prefix) {
    engine = prefix[1] as Engine;
    prompt = prefix[2].trim();
  } else if (text.startsWith("!")) {
    await message.reply("Unknown command. Try `!help`.");
    return;
  }

  // One-off repo override: "AXScout: fix the header". Only matches known repo names,
  // so ordinary text like "Note: ..." is left alone.
  let repo = repos.current();
  const override = prompt.match(/^([\w.-]+):\s*([\s\S]*)/);
  const named = override ? repos.find(override[1]) : undefined;
  if (override && named) {
    repo = named;
    prompt = override[2].trim();
  }
  if (!prompt) {
    if (!files.length) {
      await message.reply("What should it do? Add a task after the command.");
      return;
    }
    prompt = "See the attached file(s).";
  }

  const thread = await message.startThread({ name: `[${repo.name}] ${prompt}`.slice(0, 90), autoArchiveDuration: 1440 });
  const job = await store.create({ prompt, engine, repo: repo.name, repoPath: repo.path, threadId: thread.id });
  const position = queue.enqueue(job, (j, signal) => runJob(j, signal, undefined, files));
  await thread.send(
    `Job \`${job.id}\` queued${position > 1 ? ` (position ${position})` : ""} · engine **${engine}** · repo **${job.repo}**`,
  );
}

// ---- Follow-ups inside a job thread ------------------------------------------

/** A plain reply in a job's thread continues that job's agent session on the same branch. */
async function queueFollowUp(message: Message, text: string, files: IncomingFile[] = []): Promise<void> {
  const job = store.byThread(message.channelId);
  if (!job) {
    await message.reply("This thread isn't linked to a job.");
    return;
  }
  if (job.status === "queued" || job.status === "running") {
    await message.reply("This job is still going. Send your follow-up when it finishes, or `!stop` it first.");
    return;
  }
  if (job.stage === "merged" || job.stage === "discarded") {
    await message.reply(`This job's changes were already ${job.stage}. Send a new task in the main channel to start fresh.`);
    return;
  }
  if (!job.sessionId) {
    await message.reply("This job has no agent session to continue (its agent never started). Send the task again in the main channel.");
    return;
  }
  await store.update(job.id, { status: "queued", followUps: [...(job.followUps ?? []), text] });
  const position = queue.enqueue(job, (j, signal) => runJob(j, signal, text, files));
  await message.reply(`Follow-up queued${position > 1 ? ` (position ${position})` : ""} · continuing the **${job.engine}** session.`);
}

// ---- Git commands inside a job thread ----------------------------------------
// The bot runs these itself; the agents are never allowed to commit, push or merge.

/**
 * The job whose work is waiting in a repo: the one whose branch is checked out, otherwise the newest
 * job on that repo with changes not yet merged or discarded.
 */
async function openJobOn(repoPath: string): Promise<Job | undefined> {
  const open = (j: Job) => j.stage === "uncommitted" || j.stage === "committed" || j.stage === "pushed";
  const on = (await currentBranch(repoPath).catch(() => "")).match(/^job\/(.+)$/);
  const checkedOut = on ? store.byId(on[1]) : undefined;
  if (checkedOut && (open(checkedOut) || checkedOut.status === "running")) return checkedOut;
  return store.newestFirst().find((j) => j.repoPath === repoPath && open(j));
}

async function handleGitCommand(message: Message, job: Job, command: string, arg: string): Promise<void> {
  if (job.status === "queued" || job.status === "running" || queue.current?.job.id === job.id) {
    await message.reply("This job hasn't finished yet.");
    return;
  }
  if (queue.current && queue.current.job.repoPath === job.repoPath) {
    await message.reply(`Another job (\`${queue.current.job.id}\`) is running on **${job.repo}** right now. Try again when it's done.`);
    return;
  }
  const { branch, baseBranch: base, baseSha, stage } = job;
  if (!branch || !base || !baseSha || !stage || stage === "none") {
    await message.reply("This job has no changes to work with.");
    return;
  }
  if (stage === "merged" || stage === "discarded") {
    await message.reply(`This job's changes were already ${stage}.`);
    return;
  }
  const cwd = job.repoPath;

  if (command === "diff") {
    const onBranch = (await currentBranch(cwd)) === branch;
    if (stage === "uncommitted" && !onBranch) {
      await message.reply(`The repo isn't on \`${branch}\` any more, so I can't show its uncommitted changes.`);
      return;
    }
    const { stat, patch } = onBranch
      ? await jobDiff(cwd, baseSha)
      : { stat: await git(cwd, "diff", "--stat", baseSha, branch), patch: await git(cwd, "diff", baseSha, branch) };
    if (!patch) {
      await message.reply("No differences from where the job started.");
      return;
    }
    await sendWithFiles(message.channel as ThreadChannel, `\`\`\`\n${stat.slice(-1800)}\n\`\`\``, [
      { attachment: Buffer.from(patch, "utf8"), name: `${job.id}.diff` },
    ]);
    return;
  }

  if (command === "commit") {
    if (stage !== "uncommitted") {
      await message.reply("Already committed. Next: `!push` or `!merge`.");
      return;
    }
    if ((await currentBranch(cwd)) !== branch) {
      await message.reply(`The repo isn't on \`${branch}\` any more, so I won't commit from here.`);
      return;
    }
    const msg = arg || job.commitMessage || job.prompt.split("\n")[0].slice(0, 72);
    await git(cwd, "add", "-A");
    await git(cwd, "commit", "-m", msg);
    const sha = await git(cwd, "rev-parse", "--short", "HEAD");
    await store.update(job.id, { stage: "committed", commitMessage: msg });
    await message.reply(`Committed \`${sha}\` on \`${branch}\`: *${msg}*\nNext: \`!push\` or \`!merge\`.`);
    return;
  }

  if (command === "push") {
    if (stage === "uncommitted") {
      await message.reply("Commit first with `!commit`.");
      return;
    }
    if (!(await hasOrigin(cwd))) {
      await message.reply(`**${job.repo}** has no GitHub remote, so there's nowhere to push. \`!merge\` still works locally.`);
      return;
    }
    await git(cwd, "push", "-u", "origin", branch);
    await store.update(job.id, { stage: "pushed" });
    await message.reply(`Pushed \`${branch}\` to GitHub. Next: \`!merge\` when you're happy.`);
    return;
  }

  if (command === "merge") {
    if (stage === "uncommitted") {
      await message.reply("Commit first with `!commit`.");
      return;
    }
    const remote = await hasOrigin(cwd);
    if (arg.toLowerCase() !== "yes") {
      const where = remote ? ` and push \`${base}\` to GitHub` : " (this repo has no GitHub remote, so nothing is pushed)";
      await message.reply(
        `This will merge \`${branch}\` into \`${base}\` in **${job.repo}**${where}. That's hard to undo.\nReply \`!merge yes\` to go ahead.`,
      );
      return;
    }
    if ((await statusLines(cwd)).length) {
      await message.reply(`**${job.repo}** has uncommitted changes on \`${await currentBranch(cwd)}\`. Commit or discard those first.`);
      return;
    }
    await git(cwd, "checkout", base);
    if (await hasUpstream(cwd, base)) await git(cwd, "pull", "--ff-only").catch(() => {});
    try {
      await git(cwd, "merge", "--no-ff", branch, "-m", `Merge ${branch}: ${job.commitMessage ?? job.prompt.slice(0, 60)}`);
    } catch (err) {
      await git(cwd, "merge", "--abort").catch(() => {});
      await message.reply(`Merge stopped: it conflicts with \`${base}\`. Nothing was changed.\n${(err as Error).message.slice(0, 1200)}`);
      return;
    }
    if (remote) {
      try {
        await git(cwd, "push", "origin", base);
      } catch (err) {
        await message.reply(
          `Merged into \`${base}\` locally, but the push failed. Send \`!merge yes\` again to retry the push.\n${(err as Error).message.slice(0, 1200)}`,
        );
        return;
      }
    }
    await git(cwd, "branch", "-d", branch).catch(() => {});
    await store.update(job.id, { stage: "merged" });
    await message.reply(
      remote ? `Merged \`${branch}\` into \`${base}\` and pushed to GitHub. ✅` : `Merged \`${branch}\` into \`${base}\` (local only, no remote). ✅`,
    );
    return;
  }

  if (command === "discard") {
    if (arg.toLowerCase() !== "yes") {
      const remote = stage === "pushed" ? " It also deletes the branch from GitHub." : "";
      await message.reply(
        `This throws away everything job \`${job.id}\` changed and deletes \`${branch}\`.${remote} It can't be undone.\nReply \`!discard yes\` to go ahead.`,
      );
      return;
    }
    if ((await currentBranch(cwd)) === branch) {
      await discardChanges(cwd);
      await git(cwd, "checkout", base);
    }
    await git(cwd, "branch", "-D", branch);
    if (stage === "pushed") await git(cwd, "push", "origin", "--delete", branch).catch(() => {});
    await store.update(job.id, { stage: "discarded" });
    await message.reply(`Discarded. **${job.repo}** is back on \`${base}\`.`);
    return;
  }
}

await holdSingleInstanceLock();
client.login(config.token);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    client.destroy();
    process.exit(0);
  });
}
