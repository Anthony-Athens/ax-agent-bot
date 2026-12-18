import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export type Engine = "claude" | "codex";
export type JobStatus = "queued" | "running" | "done" | "failed" | "stopped";

export interface Job {
  id: string;
  prompt: string;
  engine: Engine;
  repo: string;
  repoPath: string;
  threadId: string;
  status: JobStatus;
  createdAt: string;
  updatedAt: string;
  result?: string;
  /** Git state of the job's work. Set once the agent has run. */
  branch?: string;
  baseBranch?: string;
  baseSha?: string;
  commitMessage?: string;
  stage?: GitStage;
  /** The agent's session (Claude) or thread (Codex) id, so replies in the thread can continue it. */
  sessionId?: string;
  /** Follow-up messages sent in the job's thread, oldest first. */
  followUps?: string[];
}

/** Where the job's changes are: on the branch uncommitted, committed, on GitHub, in main, or thrown away. */
export type GitStage = "none" | "uncommitted" | "committed" | "pushed" | "merged" | "discarded";

/** Job records kept in one JSON file. Fine for one user and a handful of jobs a day. */
export class JobStore {
  private jobs: Job[] = [];
  /** Set when the jobs file couldn't be read and was set aside, so the bot can tell you. */
  loadWarning?: string;

  constructor(private file: string) {}

  async load(): Promise<void> {
    let text: string | undefined;
    try {
      text = await fs.readFile(this.file, "utf8");
    } catch (err) {
      // No file yet is normal on first start. Anything else (locked, no permission) must not lead to overwriting it.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    this.jobs = [];
    if (text !== undefined) {
      try {
        const parsed = JSON.parse(text);
        if (!Array.isArray(parsed)) throw new Error("not a list of jobs");
        this.jobs = parsed;
      } catch (err) {
        // Keep the unreadable file instead of saving an empty list over it, so the job history can be recovered.
        const aside = `${this.file}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
        await fs.rename(this.file, aside);
        this.loadWarning = `Couldn't read the job records (${(err as Error).message}), so I started a new list. The old file is kept at \`${aside}\`.`;
        console.error(this.loadWarning);
      }
    }
    // Anything left "running" or "queued" died with the last process.
    for (const job of this.jobs) {
      if (job.status === "running" || job.status === "queued") {
        job.status = "failed";
        job.result = "Bot restarted before this job finished.";
      }
    }
    await this.save();
  }

  private async save(): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.jobs, null, 2));
    await fs.rename(tmp, this.file);
  }

  async create(input: Pick<Job, "prompt" | "engine" | "repo" | "repoPath" | "threadId">): Promise<Job> {
    const now = new Date().toISOString();
    const job: Job = { ...input, id: randomUUID().slice(0, 8), status: "queued", createdAt: now, updatedAt: now };
    this.jobs.push(job);
    await this.save();
    return job;
  }

  async update(id: string, patch: Partial<Job>): Promise<Job | undefined> {
    const job = this.jobs.find((j) => j.id === id);
    if (!job) return undefined;
    Object.assign(job, patch, { updatedAt: new Date().toISOString() });
    await this.save();
    return job;
  }

  byId(id: string): Job | undefined {
    return this.jobs.find((j) => j.id === id);
  }

  /** All jobs, newest first. */
  newestFirst(): Job[] {
    return [...this.jobs].reverse();
  }

  byThread(threadId: string): Job | undefined {
    return this.jobs.find((j) => j.threadId === threadId);
  }

  recent(n = 5): Job[] {
    return this.jobs.slice(-n).reverse();
  }
}

/** Runs one job at a time, in order. */
export class JobQueue {
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;
  current?: { job: Job; abort: AbortController };

  enqueue(job: Job, run: (job: Job, signal: AbortSignal) => Promise<void>): number {
    this.pending++;
    const position = this.pending;
    this.tail = this.tail.then(async () => {
      const abort = new AbortController();
      this.current = { job, abort };
      try {
        await run(job, abort.signal);
      } catch (err) {
        // Never let one job's error reject the chain, or every later job would be skipped.
        console.error(`Job ${job.id} crashed:`, err);
      } finally {
        this.current = undefined;
        this.pending--;
      }
    });
    return position;
  }

  stopCurrent(): Job | undefined {
    if (!this.current) return undefined;
    this.current.abort.abort();
    return this.current.job;
  }
}
