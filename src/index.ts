import "dotenv/config";
import { Client, Events, GatewayIntentBits, type Message, type ThreadChannel } from "discord.js";
import { JobQueue, JobStore, type Engine, type Job } from "./jobs.js";
import { RepoRegistry } from "./repos.js";
import { runEngine } from "./engines.js";
import { currentBranch, discardChanges, git, jobDiff, startJobBranch, statusLines } from "./git.js";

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
};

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
  "`!help` — this message",
  "",
  "**Inside a job's thread**",
  "`!diff` — what the job changed (full diff attached)",
  "`!commit [message]` — commit on the job branch (uses the agent's suggested message if you give none)",
  "`!push` — push the job branch to GitHub",
  "`!merge` — merge into the base branch and push it (asks you to confirm with `!merge yes`)",
  "`!discard` — throw the job's changes away (asks you to confirm with `!discard yes`)",
].join("\n");

// ---- The job runner -------------------------------------------------------

async function runJob(job: Job, signal: AbortSignal): Promise<void> {
  const thread = (await client.channels.fetch(job.threadId)) as ThreadChannel | null;
  const say = (text: string) => thread?.send(text.slice(0, 1900));
  let timeLimit: AbortSignal | undefined;

  try {
    await store.update(job.id, { status: "running" });
    const base = repos.find(job.repo)?.base ?? "main";
    const branch = `job/${job.id}`;
    const { baseSha, note } = await startJobBranch(job.repoPath, base, branch);
    await store.update(job.id, { branch, baseBranch: base, baseSha, stage: "none" });
    await say(
      `Running on **${job.engine}** against **${job.repo}** · branch \`${branch}\` · limit ${config.jobTimeoutMinutes} min…`,
    );
    if (note) await say(note);

    timeLimit = AbortSignal.timeout(config.jobTimeoutMinutes * 60_000);
    const out = await runEngine(job.engine, job.prompt, job.repoPath, AbortSignal.any([signal, timeLimit]), config.claudePath);

    const changed = await statusLines(job.repoPath);
    if (!changed.length) {
      // Nothing to review: go back to the base branch and drop the empty job branch.
      await git(job.repoPath, "checkout", base);
      await git(job.repoPath, "branch", "-D", branch);
      await store.update(job.id, { status: "done", result: out.text, stage: "none" });
      await postLong(thread, "Done. **No files changed.**", out.text);
      return;
    }

    await store.update(job.id, { status: "done", result: out.text, commitMessage: out.commitMessage, stage: "uncommitted" });
    const files = changed.slice(0, 15).map((l) => `\`${l.trim()}\``).join("\n");
    const more = changed.length > 15 ? `\n…and ${changed.length - 15} more` : "";
    await postLong(thread, "Done.", out.text);
    await say(
      `**${changed.length} file(s) changed** on \`${branch}\`:\n${files}${more}\n\n` +
        (out.commitMessage ? `Suggested commit message: *${out.commitMessage}*\n` : "") +
        "Next: `!diff` to review, then `!commit`, `!push`, `!merge` — or `!discard`.",
    );
  } catch (err) {
    const stopped = signal.aborted;
    const timedOut = !stopped && timeLimit?.aborted;
    const message = stopped
      ? "Stopped."
      : timedOut
        ? `Timed out after ${config.jobTimeoutMinutes} minutes.`
        : `Failed: ${(err as Error).message}`;
    await store.update(job.id, { status: stopped ? "stopped" : "failed", result: message });
    // If the agent got partway, leave its work on the branch so it can be reviewed or discarded.
    if (job.branch) {
      const left = await statusLines(job.repoPath).catch(() => []);
      await store.update(job.id, { stage: left.length ? "uncommitted" : "none" });
      if (left.length) {
        await say(`${message}\n${left.length} file(s) were changed before it ended. \`!diff\` to look, \`!discard\` to throw them away.`);
        return;
      }
    }
    await say(message);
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
  await target.send({
    content: `${header}\n${body.slice(0, 1500)}\n…*(full reply attached)*`,
    files: [{ attachment: Buffer.from(body, "utf8"), name: "reply.md" }],
  });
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
  }
});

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
  if (!text) return;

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

  if (inThread) {
    const gitCommand = text.match(/^!(diff|commit|push|merge|discard)\b\s*([\s\S]*)$/);
    if (gitCommand) {
      await handleGitCommand(message, gitCommand[1], gitCommand[2].trim());
      return;
    }
    // Other replies inside a job thread become follow-ups (wired up in Phase 3).
    await message.reply("Noted. Follow-ups on the same branch arrive in Phase 3.");
    return;
  }

  let engine = config.defaultEngine;
  let prompt = text;
  const prefix = text.match(/^!(claude|codex)\s+([\s\S]+)/);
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
  const override = prompt.match(/^([\w.-]+):\s+([\s\S]+)/);
  const named = override ? repos.find(override[1]) : undefined;
  if (override && named) {
    repo = named;
    prompt = override[2].trim();
  }

  const thread = await message.startThread({ name: `[${repo.name}] ${prompt}`.slice(0, 90), autoArchiveDuration: 1440 });
  const job = await store.create({ prompt, engine, repo: repo.name, repoPath: repo.path, threadId: thread.id });
  const position = queue.enqueue(job, runJob);
  await thread.send(
    `Job \`${job.id}\` queued${position > 1 ? ` (position ${position})` : ""} · engine **${engine}** · repo **${job.repo}**`,
  );
}

// ---- Git commands inside a job thread ----------------------------------------
// The bot runs these itself; the agents are never allowed to commit, push or merge.

async function handleGitCommand(message: Message, command: string, arg: string): Promise<void> {
  const job = store.byThread(message.channelId);
  if (!job) {
    await message.reply("This thread isn't linked to a job.");
    return;
  }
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
    await message.reply({
      content: `\`\`\`\n${stat.slice(-1800)}\n\`\`\``,
      files: [{ attachment: Buffer.from(patch, "utf8"), name: `${job.id}.diff` }],
    });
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
    if (arg.toLowerCase() !== "yes") {
      await message.reply(
        `This will merge \`${branch}\` into \`${base}\` in **${job.repo}** and push \`${base}\` to GitHub. That's hard to undo.\nReply \`!merge yes\` to go ahead.`,
      );
      return;
    }
    if ((await statusLines(cwd)).length) {
      await message.reply(`**${job.repo}** has uncommitted changes on \`${await currentBranch(cwd)}\`. Commit or discard those first.`);
      return;
    }
    await git(cwd, "checkout", base);
    await git(cwd, "pull", "--ff-only").catch(() => {});
    try {
      await git(cwd, "merge", "--no-ff", branch, "-m", `Merge ${branch}: ${job.commitMessage ?? job.prompt.slice(0, 60)}`);
    } catch (err) {
      await git(cwd, "merge", "--abort").catch(() => {});
      await message.reply(`Merge stopped: it conflicts with \`${base}\`. Nothing was changed.\n${(err as Error).message.slice(0, 1200)}`);
      return;
    }
    try {
      await git(cwd, "push", "origin", base);
    } catch (err) {
      await message.reply(
        `Merged into \`${base}\` locally, but the push failed. Send \`!merge yes\` again to retry the push.\n${(err as Error).message.slice(0, 1200)}`,
      );
      return;
    }
    await git(cwd, "branch", "-d", branch).catch(() => {});
    await store.update(job.id, { stage: "merged" });
    await message.reply(`Merged \`${branch}\` into \`${base}\` and pushed to GitHub. ✅`);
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

client.login(config.token);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    client.destroy();
    process.exit(0);
  });
}
