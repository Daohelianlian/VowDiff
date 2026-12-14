$ErrorActionPreference = 'Stop'
$releaseId = '@@RELEASE_ID@@'
$files = @{
  # @@BACKEND_FILES@@
}
$assets = @{
  # @@FRONTEND_ASSETS@@
}
if ($releaseId -notmatch '^[0-9a-f-]{36}$' -or !$files.ContainsKey('index.mjs') -or !$assets.Count) {
  throw 'Run the generated install-backend.ps1 from release:prepare.'
}

$root = 'C:\ProgramData\VowDiff'
$stage = Join-Path $root ('releases\' + $releaseId)
$source = Join-Path $stage 'server'
$target = Join-Path $root 'server'
$config = Join-Path $root '.env'
$task = 'VowDiff-API'
$node = (Get-Command node.exe -ErrorAction Stop).Source
if (!(Test-Path -LiteralPath $config -PathType Leaf)) { throw 'VowDiff environment file is missing.' }
New-Item -ItemType Directory -Path $source -Force | Out-Null

function Get-Sha256([string]$path) {
  $stream = [IO.File]::OpenRead($path)
  $digest = [Security.Cryptography.SHA256]::Create()
  try { [BitConverter]::ToString($digest.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
  finally {
    $digest.Dispose()
    $stream.Dispose()
  }
}

foreach ($name in $assets.Keys) {
  $asset = Join-Path $stage ('verified-' + $name)
  Invoke-WebRequest -Uri ('https://web-j.escnsoft.com/vowdiff/assets/' + $name) -UseBasicParsing -TimeoutSec 15 -OutFile $asset
  if ((Get-Sha256 $asset) -ne $assets[$name]) {
    throw ('Published asset checksum mismatch: ' + $name)
  }
}

$changes = @()
foreach ($name in $files.Keys | Sort-Object) {
  $staged = Join-Path $source $name
  $bytes = [Convert]::FromBase64String($files[$name].Content)
  $compressed = [IO.MemoryStream]::new($bytes)
  $gzip = [IO.Compression.GZipStream]::new($compressed, [IO.Compression.CompressionMode]::Decompress)
  $out = [IO.File]::Create($staged)
  try { $gzip.CopyTo($out) }
  finally {
    $out.Dispose()
    $gzip.Dispose()
    $compressed.Dispose()
  }
  if ((Get-Sha256 $staged) -ne $files[$name].Sha256) {
    throw ('Staged file checksum mismatch: ' + $name)
  }
  & $node --check $staged
  if ($LASTEXITCODE -ne 0) { throw ('Node syntax check failed: ' + $name) }
  $current = Join-Path $target $name
  if (!(Test-Path -LiteralPath $current -PathType Leaf) -or
      (Get-Sha256 $current) -ne $files[$name].Sha256) {
    $changes += $name
  }
}

function Wait-Api {
  for ($attempt = 0; $attempt -lt 20; $attempt++) {
    try {
      $status = (Invoke-WebRequest -Uri 'http://127.0.0.1:4318/healthz' -UseBasicParsing -TimeoutSec 2).StatusCode
      if ($status -eq 200) { return $true }
    } catch {}
    Start-Sleep -Milliseconds 350
  }
  return $false
}

$verify = Join-Path $stage 'verify-api.mjs'
@'
const base = 'http://127.0.0.1:4318/api';
const request = (path, options) => fetch(base + path, { signal: AbortSignal.timeout(10000), ...options });
const login = await request('/session', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ password: process.env.VOWDIFF_CLIENT_PASSWORD }),
});
if (!login.ok) throw new Error('API login status: ' + login.status);
const headers = { Authorization: 'Bearer ' + (await login.json()).token };
try {
  for (const path of ['/drive/entries', '/albums']) {
    const response = await request(path, { headers });
    if (!response.ok || !Array.isArray(await response.json())) throw new Error(path + ' HTTP ' + response.status);
  }
} finally {
  await request('/session', { headers, method: 'DELETE' }).catch(() => {});
}
'@ | Set-Content -LiteralPath $verify -Encoding UTF8

function Confirm-Api {
  if (!(Wait-Api)) { throw 'API health check failed.' }
  & $node "--env-file=$config" $verify
  if ($LASTEXITCODE -ne 0) { throw 'Authenticated API verification failed.' }
}

if ($changes.Count -eq 0) {
  Confirm-Api
  Write-Output ("VOWDIFF_RELEASE_OK {0} (already active)" -f $releaseId)
  return
}
if (!(Wait-Api)) { throw 'Current API is unhealthy. Deployment stopped before changing the service.' }
$backup = Join-Path $stage ('backup-' + [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss-fff'))
New-Item -ItemType Directory -Path $backup | Out-Null
foreach ($name in $changes) {
  $current = Join-Path $target $name
  if (Test-Path -LiteralPath $current) { Copy-Item -LiteralPath $current -Destination (Join-Path $backup $name) }
}

$copied = $false
try {
  Stop-ScheduledTask -TaskName $task
  for ($attempt = 0; $attempt -lt 20; $attempt++) {
    if (!(Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort 4318 -State Listen -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 300
  }
  if (Get-NetTCPConnection -LocalAddress '127.0.0.1' -LocalPort 4318 -State Listen -ErrorAction SilentlyContinue) {
    throw 'Port 4318 is still in use after stopping the API.'
  }
  $copied = $true
  foreach ($name in $changes) { Copy-Item -LiteralPath (Join-Path $source $name) -Destination (Join-Path $target $name) -Force }
  Start-ScheduledTask -TaskName $task
  Confirm-Api
  Write-Output ("VOWDIFF_RELEASE_OK {0} backup={1}" -f $releaseId, $backup)
} catch {
  $reason = $_.Exception.Message
  if ($copied) {
    Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue
    foreach ($name in $changes) {
      $saved = Join-Path $backup $name
      $current = Join-Path $target $name
      if (Test-Path -LiteralPath $saved) { Copy-Item -LiteralPath $saved -Destination $current -Force }
      elseif (Test-Path -LiteralPath $current) { Remove-Item -LiteralPath $current -Force }
    }
  }
  if ((Get-ScheduledTask -TaskName $task).State -ne 'Running') { Start-ScheduledTask -TaskName $task }
  if (!(Wait-Api)) { throw ("Deployment and rollback failed. Backup: {0}. Cause: {1}" -f $backup, $reason) }
  throw ("Deployment failed. Previous API is healthy. Cause: {0}" -f $reason)
}
