# ax-agent-bot

This is a Discord bot that turns messages from your phone into coding jobs. Each job runs Claude Code or Codex in one of your repos, on its own branch, and you review, commit, push and merge from Discord.

## Jobs, review and follow-ups

- `!claude` jobs run the installed Claude Code CLI headless (`claude -p`) on your Claude Code login.
  Set `CLAUDE_PATH` in `.env` to the full path of `claude.exe`.
- `!codex` jobs run the Codex SDK on your `codex login`, with a `workspace-write` sandbox and no approval prompts.
- Each job starts by updating the repo's base branch (`main` unless `repos.json` gives `"base"`) and creating `job/<id>` from it.
  A repo with uncommitted changes from an earlier job won't take a new one until you `!commit` or `!discard` that job.
- The agents may read and edit files and run lint, typecheck, test, build and read-only git commands. They are told not to commit,
  and Claude is blocked from running commit, push, merge, checkout, reset and branch commands.
- When a job finishes, the thread shows its reply, the changed files and a suggested commit message. Then, in the thread:
  `!diff`, `!commit [message]`, `!push`, `!merge` (confirm with `!merge yes`) and `!discard` (confirm with `!discard yes`).
  The bot runs these git commands itself.
- Jobs stop after `JOB_TIMEOUT_MINUTES` (default 30).
- **Attachments in:** files attached to a task or follow-up are saved to the repo's `inbox/` folder on the job branch,
  and the agent is told where they are. They're only saved, never opened or run by the bot. Limit 25 MB each.
- **Files out:** when a job creates or changes a `.docx`, `.pdf`, `.xlsx`, `.pptx`, `.csv`, `.odt` or `.rtf` file, the bot attaches it
  in the thread. `!file <path>` sends any file from the repo. The bot needs Discord's **Attach Files** permission; without it,
  the bot says so instead of failing. Discord's limit is 10 MB per file.
- **Per-repo permissions:** an `"allow"` list in `repos.json` adds Claude permission rules for that repo only.
  Docs allows `Bash(pandoc:*)` and `Bash(soffice:*)` for Word, Markdown and PDF conversion. `TOOL_PATHS` in `.env`
  puts pandoc and LibreOffice on the agents' PATH. A `"notes"` entry tells the agent about the repo, e.g. Docs lists the
  exact conversion commands, so it doesn't go looking for tools it can't use.
- **Scratch folder:** each run gets `.agent-tmp/` in the repo for intermediate files. Git ignores it through
  `.git/info/exclude` (no tracked file changes), and the bot empties it after the run. Agents can't delete files themselves.
- **Follow-ups (Phase 3):** any reply in a job's thread that isn't a `!` command continues the same agent session
  (Claude `--resume`, Codex `resumeThread`) on the same branch, on top of earlier commits and uncommitted work.
  New changes become uncommitted again, so `!commit` once more. A stopped or timed-out job can be continued the same way.
  Follow-ups are refused while the job is running, and after it has been merged or discarded.
- For safe testing, you can add a `Sandbox` repo to `repos.json` that lives in `data/sandbox`, with a local stand-in for GitHub in `data/sandbox-remote.git`.

## Basics

- Only your user ID, in one private channel, can give the bot commands
- Each task opens its own thread and gets a job record in `data/jobs.json`
- Jobs run one at a time; `!stop` cancels the running one
- Prefix `!claude` or `!codex` to pick an engine (default: Claude)
- Several repos: `!use AXScout` switches the active repo (remembered across restarts), `!repos` lists them,
  and `AXScout: <task>` runs a single job on another repo without switching
- Each thread is named `[Repo] task`, so you can tell projects apart in Discord
- `!jobs` lists the last 5 jobs; `!help` lists the commands

## Setup (Windows)

1. Install Node.js 20 or newer (LTS) and Git.
2. In the Discord Developer Portal, create an app and add a bot. Under **Bot**, turn on **Message Content Intent**.
3. Invite the bot to your private server with the `bot` scope and these permissions: View Channels, Send Messages, Create Public Threads, Send Messages in Threads, Read Message History, Attach Files.
4. In Discord, open **Settings › Advanced** and turn on **Developer Mode**. Copy your user ID and the channel ID.
5. In this folder:
   ```
   npm install
   copy .env.example .env
   copy repos.example.json repos.json
   ```
   Fill in `.env`. In `repos.json`, list each project's name and the folder where it's cloned on this machine.
   To add a project later, clone it, add a line to `repos.json`, and restart the bot.
6. Run it: `npm run dev`. Send `!help` from your phone.

## Keep it running

- **Power:** go to Settings › System › Power. Set sleep to "Never" when plugged in, and set closing the lid to "Do nothing".
- **Auto-start:** the Task Scheduler task `ax-agent-bot` runs `node dist\index.js` at log on through a hidden PowerShell window,
  starts in this folder, writes output to `data\bot.log`, and restarts every minute if it fails.
- **After changing code:** run `npm run build`, then `powershell -ExecutionPolicy Bypass -File scripts\restart-bot.ps1`.
  (Stopping the task by itself leaves node running, so the script stops both.)
  Only one copy can run: a second one (e.g. `npm run dev` while the task is running) exits at once, saying another copy
  is running. `scripts\restart-bot.ps1` stops whichever copy holds the lock (`LOCK_PORT`), however it was started.

## Security

The bot runs coding agents that can edit files and run commands in your repos. Keep `.env` (it holds the bot token) and
`repos.json` out of git, use a private channel, and set `ALLOWED_USER_ID` so only you can start jobs.

- Tests and build scripts an agent runs can execute any code, so the permission lists can't stop everything. After each run
  the bot compares the repo with how it was before: commits, branch switches, created, moved or deleted branches, changed
  remote-tracking refs (a sign of a push) and edits to `.git/config` are reported in the thread, and `.git/config` is put back.
  If the agent left the job branch, the bot won't review or commit from there.
- The bot's own git commands skip the repo's git hooks and fsmonitor, so nothing an agent plants in `.git` runs when you `!commit` or `!merge`.
- If `data/jobs.json` can't be read, it's renamed to `jobs.json.corrupt-<time>` (not overwritten) and the bot tells you when it starts.
- Discord connection errors and stray promise rejections are logged to `data/bot.log` instead of crashing the bot.
