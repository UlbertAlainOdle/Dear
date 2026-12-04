[CmdletBinding()]
param(
    [string]$Spark,
    [string]$OriginalProject = 'D:\Dear\Talk\mistral_models\Code'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath (Join-Path $OriginalProject 'knowledge_base\tts\settings.json') -PathType Leaf)) {
    $OriginalProject = Read-Host 'Folder of the old Saya project (contains knowledge_base)'
}
$voiceDirectory = Join-Path $OriginalProject 'knowledge_base\tts'
$settingsPath = Join-Path $voiceDirectory 'settings.json'
$settings = Get-Content -LiteralPath $settingsPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($settings.mode -ne 'clone' -or $settings.voice_id -notmatch '^[a-f0-9]{32}$') {
    throw 'The old Saya settings do not select a saved voice clone.'
}
$voice = Join-Path $voiceDirectory ('voices\' + $settings.voice_id)
$files = @($settingsPath, "$voice.json", "$voice.wav")
foreach ($file in $files) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing file: $file" }
}

$clientProfile = Join-Path $env:LOCALAPPDATA 'Saya'
$remembered = Join-Path $clientProfile 'desktop-spark.txt'
$configured = Join-Path $clientProfile 'settings.json'
if (-not $Spark -and (Test-Path -LiteralPath $remembered -PathType Leaf)) {
    $Spark = (Get-Content -LiteralPath $remembered -Raw).Trim()
}
if (-not $Spark -and (Test-Path -LiteralPath $configured -PathType Leaf)) {
    $previous = Get-Content -LiteralPath $configured -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($previous.PSObject.Properties['Spark']) { $Spark = $previous.Spark }
}
if (-not $Spark) { $Spark = Read-Host 'Previously working Spark SSH alias or user@host' }
if ($Spark -notmatch '^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?[A-Za-z0-9][A-Za-z0-9_.-]*$') {
    throw 'Enter your established Spark SSH address or alias.'
}

$ssh = (Get-Command ssh.exe -CommandType Application).Source
$scp = (Get-Command scp.exe -CommandType Application).Source
$remote = 'bash /home/saya/Dear/saya-next/scripts/spark-qwen-voice.sh'
$inbox = [string](& $ssh $Spark "$remote receive")
if ($LASTEXITCODE -ne 0 -or $inbox -notmatch '^/home/saya/Dear/\.saya-tools/spark-qwen-voice/inbox/voice\.[a-zA-Z0-9]{8}$') {
    throw 'Spark did not return a private voice inbox.'
}
& $scp @files "${Spark}:$inbox/"
if ($LASTEXITCODE -ne 0) { throw 'The voice files could not be copied to Spark.' }
& $ssh $Spark "$remote import $inbox"
if ($LASTEXITCODE -ne 0) { throw 'Spark could not verify the original voice. Keep the original Windows files.' }
Write-Host 'Spark verified and retained the original voice files. You can close this window.'
