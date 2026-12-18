# Restarts the bot's scheduled task. Stopping the task alone leaves node running, so this stops node too.
# The running bot holds a local port (LOCK_PORT in .env, default 47821), so the process holding it is the bot,
# however it was started (Task Scheduler, npm start or npm run dev). Other node apps are left alone.
$root = Join-Path $PSScriptRoot '..'
$port = 47821
$envFile = Join-Path $root '.env'
if (Test-Path $envFile) {
  $line = Get-Content $envFile | Where-Object { $_ -match '^\s*LOCK_PORT\s*=\s*(\d+)' } | Select-Object -First 1
  if ($line -and $line -match '(\d+)') { $port = [int]$Matches[1] }
}

function Get-BotProcessId {
  Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
    Select-Object -ExpandProperty OwningProcess -Unique
}

Stop-ScheduledTask -TaskName ax-agent-bot
Get-BotProcessId | ForEach-Object { Stop-Process -Id $_ -Force }
Start-Sleep -Seconds 1
Start-ScheduledTask -TaskName ax-agent-bot
Start-Sleep -Seconds 8
$botPid = @(Get-BotProcessId)
if ($botPid.Count) { Write-Output "Bot running (process $($botPid -join ', '))." } else { Write-Output "Bot is not running yet. Check data\bot.log." }
Get-Content (Join-Path $root 'data\bot.log') -Tail 3
