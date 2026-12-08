import { promises as fs, existsSync, statSync } from "node:fs";
import path from "node:path";
import { git } from "./git.js";

/** Discord's upload limit for bots on a server without boosts. */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/** Largest attachment the bot will download from you. */
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;
/** Document types sent back to you automatically when a job creates or changes them. */
const DOCUMENT_EXTENSIONS = new Set([".docx", ".pdf", ".xlsx", ".pptx", ".csv", ".odt", ".rtf"]);
export const INBOX = "inbox";
/** Per-run scratch folder inside the repo for the agent's intermediate files. Git-ignored, emptied after each run. */
export const SCRATCH_DIR = ".agent-tmp";

/** Creates the scratch folder and makes git ignore it (via .git/info/exclude, so no tracked file changes). */
export async function prepareScratch(cwd: string): Promise<void> {
  await fs.mkdir(path.join(cwd, SCRATCH_DIR), { recursive: true });
  const exclude = path.resolve(cwd, await git(cwd, "rev-parse", "--git-path", "info/exclude"));
  const current = existsSync(exclude) ? await fs.readFile(exclude, "utf8") : "";
  if (!current.split(/\r?\n/).includes(`/${SCRATCH_DIR}/`)) {
    await fs.mkdir(path.dirname(exclude), { recursive: true });
    await fs.appendFile(exclude, `${current && !current.endsWith("\n") ? "\n" : ""}/${SCRATCH_DIR}/\n`);
  }
}

/** Deletes the scratch folder and everything the agent left in it. */
export async function cleanScratch(cwd: string): Promise<void> {
  await fs.rm(path.join(cwd, SCRATCH_DIR), { recursive: true, force: true });
}

export interface IncomingFile {
  name: string;
  url: string;
  size: number;
}

/**
 * Saves files you attached in Discord into the repo's inbox/ folder and returns their repo-relative paths.
 * They are only ever saved as files: nothing here opens or runs them.
 */
export async function saveAttachments(cwd: string, files: IncomingFile[]): Promise<string[]> {
  const dir = path.join(cwd, INBOX);
  await fs.mkdir(dir, { recursive: true });
  const saved: string[] = [];
  for (const file of files) {
    if (file.size > MAX_DOWNLOAD_BYTES) throw new Error(`${file.name} is over 25 MB, so I didn't download it.`);
    const res = await fetch(file.url);
    if (!res.ok) throw new Error(`couldn't download ${file.name} from Discord (HTTP ${res.status}).`);
    const name = safeFileName(file.name);
    await fs.writeFile(path.join(dir, name), Buffer.from(await res.arrayBuffer()));
    saved.push(`${INBOX}/${name}`);
  }
  return saved;
}

/** Keeps only the file name and characters that are safe on Windows, so an upload can't escape inbox/. */
function safeFileName(name: string): string {
  const base = path.basename(name).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/^\.+/, "").trim();
  return base || "attachment";
}

/** New or changed document files (not code or text) since the last commit, outside inbox/. */
export async function changedDocuments(cwd: string): Promise<string[]> {
  const modified = (await git(cwd, "diff", "--name-only", "HEAD")).split("\n");
  const added = (await git(cwd, "ls-files", "--others", "--exclude-standard")).split("\n");
  return [...new Set([...modified, ...added])]
    .filter(Boolean)
    .filter((f) => !f.startsWith(`${INBOX}/`))
    .filter((f) => DOCUMENT_EXTENSIONS.has(path.extname(f).toLowerCase()))
    .filter((f) => existsSync(path.join(cwd, f)));
}

/**
 * Turns a path you typed into a file inside the repo, or explains why not.
 * Refuses anything outside the repo (e.g. ../ or an absolute path) and anything in .git.
 */
export function resolveRepoFile(cwd: string, requested: string): { file: string } | { error: string } {
  const root = path.resolve(cwd);
  const file = path.resolve(root, requested.replace(/^["'`]|["'`]$/g, ""));
  const rel = path.relative(root, file);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.split(path.sep)[0] === ".git") {
    return { error: "That path is outside the repo." };
  }
  if (!existsSync(file) || !statSync(file).isFile()) return { error: `No file at \`${rel}\`.` };
  if (statSync(file).size > MAX_UPLOAD_BYTES) return { error: `\`${rel}\` is over Discord's 10 MB upload limit.` };
  return { file };
}
