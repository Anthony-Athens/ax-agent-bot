# ax-agent-bot — Phase 2

This is a Discord bot that turns messages from your phone into coding jobs. Each job runs Claude Code or Codex in one of your repos, on its own branch, and you review, commit, push and merge from Discord.

## What works in Phase 2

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
- The `Sandbox` repo in `repos.json` lives in `data/sandbox`, with a local stand-in for GitHub in `data/sandbox-remote.git`, for safe testing.

## What works from Phase 1

- Only your user ID, in one private channel, can give the bot commands
- Each task opens its own thread and gets a job record in `data/jobs.json`
- Jobs run one at a time; `!stop` cancels the running one
- Prefix `!claude` or `!codex` to pick an engine (default: Claude)
- Several repos: `!use AXScout` switches the active repo (remembered across restarts), `!repos` lists them,
  and `AXScout: <task>` runs a single job on another repo without switching
- Each thread is named `[Repo] task`, so you can tell projects apart in Discord
- `!jobs` lists the last 5 jobs; `!help` lists the commands

## Setup on the Surface (Windows)

1. Install Node.js 20 or newer (LTS) and Git.
2. In the Discord Developer Portal, create an app and add a bot. Under **Bot**, turn on **Message Content Intent**.
3. Invite the bot to your private server with the `bot` scope and these permissions: View Channels, Send Messages, Create Public Threads, Send Messages in Threads, Read Message History.
4. In Discord, open **Settings › Advanced** and turn on **Developer Mode**. Copy your user ID and the channel ID.
5. In this folder:
   ```
   npm install
   copy .env.example .env
   copy repos.example.json repos.json
   ```
   Fill in `.env`. In `repos.json`, list each project's name and the folder where it's cloned on the Surface.
   To add a project later, clone it, add a line to `repos.json`, and restart the bot.
6. Run it: `npm run dev`. Send `!help` from your phone.

## Keep it running

- **Power:** go to Settings › System › Power. Set sleep to "Never" when plugged in, and set closing the lid to "Do nothing".
- **Auto-start:** the Task Scheduler task `ax-agent-bot` runs `node dist\index.js` at log on through a hidden PowerShell window,
  starts in this folder, writes output to `data\bot.log`, and restarts every minute if it fails.
- **After changing code:** run `npm run build`, then `powershell -ExecutionPolicy Bypass -File scripts\restart-bot.ps1`.
  (Stopping the task by itself leaves node running, so the script stops both.)
  Don't run `npm run dev` while the task is running, or two bots will answer you.

## Phase 1 is done when

A message from your phone creates a thread and gets an echo reply, and the bot comes back after a reboot.
