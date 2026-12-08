# ax-agent-bot — Phase 1

This is a Discord bot that turns messages from your phone into queued jobs. In Phase 1 the jobs only echo back. Phase 2 swaps the echo for the Claude Agent SDK.

## What works in Phase 1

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
- **Auto-start:** run `npm run build` first. Then in Task Scheduler, create a task that runs at log on with
  `node dist\index.js`, set "Start in" to this folder, and turn on "Restart if the task fails".
  You can use pm2 instead: `npm i -g pm2`, then `pm2 start dist/index.js --name ax-bot`.

## Phase 1 is done when

A message from your phone creates a thread and gets an echo reply, and the bot comes back after a reboot.
