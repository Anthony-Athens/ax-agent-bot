import "dotenv/config";
import { Client, Events, GatewayIntentBits, type Message, type ThreadChannel } from "discord.js";
import { JobQueue, JobStore, type Engine, type Job } from "./jobs.js";
import { RepoRegistry } from "./repos.js";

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
].join("\n");

// ---- The job runner -------------------------------------------------------
// Phase 1: echo only. Phase 2 replaces the body with a Claude Agent SDK call.

async function runJob(job: Job, signal: AbortSignal): Promise<void> {
  const thread = (await client.channels.fetch(job.threadId)) as ThreadChannel | null;
  const say = (text: string) => thread?.send(text.slice(0, 1900));

  try {
    await store.update(job.id, { status: "running" });
    await say(`Running on **${job.engine}** against **${job.repo}**…`);
    // Stand-in for real work so the queue, timeout and !stop can be tested.
    await sleep(3000, signal);
    const result = `Echo: ${job.prompt}`;
    await store.update(job.id, { status: "done", result });
    await say(`Done.\n${result}`);
  } catch (err) {
    const stopped = signal.aborted;
    const message = stopped ? "Stopped." : `Failed: ${(err as Error).message}`;
    await store.update(job.id, { status: stopped ? "stopped" : "failed", result: message });
    await say(message);
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    });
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
    await message.reply(`Something broke: ${(err as Error).message}`).catch(() => {});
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
    const lines = store.recent().map((j) => `\`${j.id}\` ${j.status} · ${j.engine} · ${j.prompt.slice(0, 60)}`);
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

  // Replies inside a job thread become follow-ups (wired up in Phase 3).
  if (inThread) {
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

client.login(config.token);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    client.destroy();
    process.exit(0);
  });
}
