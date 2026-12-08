# Restarts the bot's scheduled task. Stopping the task alone leaves node running, so this stops node too.
Stop-ScheduledTask -TaskName ax-agent-bot
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'dist\\index\.js' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Start-Sleep -Seconds 1
Start-ScheduledTask -TaskName ax-agent-bot
Start-Sleep -Seconds 8
$running = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'dist\\index\.js' }).Count
Write-Output "Bot processes running: $running"
Get-Content (Join-Path $PSScriptRoot '..\data\bot.log') -Tail 3
