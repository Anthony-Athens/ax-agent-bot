import { promises as fs } from "node:fs";
import path from "node:path";

export interface Repo {
  name: string;
  /** Local clone on this machine, e.g. C:\\code\\axvital */
  path: string;
  /** Branch jobs start from and merge into. Defaults to main. */
  base?: string;
  /** Extra Claude Code permission rules for this repo only, e.g. "Bash(pandoc:*)". */
  allow?: string[];
  /** Extra instructions for agents working in this repo, e.g. which tools are available and how to use them. */
  notes?: string;
}

/**
 * Known repos come from repos.json; the active one is remembered in data/state.json
 * so a reboot keeps your last choice.
 */
export class RepoRegistry {
  private repos: Repo[] = [];
  private active?: string;

  constructor(private reposFile: string, private stateFile: string, private fallback: string) {}

  async load(): Promise<void> {
    this.repos = JSON.parse(await fs.readFile(this.reposFile, "utf8"));
    if (!this.repos.length) throw new Error(`${this.reposFile} lists no repos`);
    try {
      this.active = JSON.parse(await fs.readFile(this.stateFile, "utf8")).activeRepo;
    } catch {
      this.active = undefined;
    }
    if (!this.find(this.active ?? "")) this.active = (this.find(this.fallback) ?? this.repos[0]).name;
  }

  /** Case-insensitive lookup by name. */
  find(name: string): Repo | undefined {
    return this.repos.find((r) => r.name.toLowerCase() === name.toLowerCase());
  }

  all(): Repo[] {
    return this.repos;
  }

  current(): Repo {
    return this.find(this.active!)!;
  }

  async use(name: string): Promise<Repo | undefined> {
    const repo = this.find(name);
    if (!repo) return undefined;
    this.active = repo.name;
    await fs.mkdir(path.dirname(this.stateFile), { recursive: true });
    await fs.writeFile(this.stateFile, JSON.stringify({ activeRepo: repo.name }, null, 2));
    return repo;
  }
}
