# Uploads the broker's five secrets to Cloudflare. Prints names only, never values.
# Usage (from this folder): .\set-secrets.ps1
# Optional: .\set-secrets.ps1 -KeyFile C:\path\to\service-account.json
param([string]$KeyFile)

$ErrorActionPreference = 'Stop'
$repo = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$envFile = Join-Path $repo 'extension\.env.local'

if (-not $KeyFile) {
    $latest = Get-ChildItem (Join-Path $env:USERPROFILE 'Downloads') -Filter '*firebase-adminsdk*.json' -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $latest) { throw 'No *firebase-adminsdk*.json found in Downloads. Pass -KeyFile <path>.' }
    $KeyFile = $latest.FullName
}
Write-Host "Using key file: $(Split-Path $KeyFile -Leaf)"

$sa = Get-Content $KeyFile -Raw | ConvertFrom-Json
if (-not $sa.client_email -or -not $sa.private_key) { throw 'That file is not a service account key.' }

$vars = @{}
foreach ($line in Get-Content $envFile) {
    if ($line -match '^\s*(VITE_[A-Z_]+)\s*=\s*(.*)$') { $vars[$Matches[1]] = $Matches[2].Trim() }
}
$projectNumber = $vars['VITE_FIREBASE_MESSAGING_SENDER_ID']
$appId = $vars['VITE_FIREBASE_APP_ID']
if (-not $projectNumber -or -not $appId) { throw 'extension\.env.local is missing the sender ID or app ID.' }
if ($sa.project_id -ne $vars['VITE_FIREBASE_PROJECT_ID']) { throw 'Key file belongs to a different Firebase project than extension\.env.local.' }

$secrets = [ordered]@{
    FIREBASE_SERVICE_ACCOUNT_EMAIL = $sa.client_email
    FIREBASE_PRIVATE_KEY           = $sa.private_key
    FIREBASE_PROJECT_NUMBER        = $projectNumber
    FIREBASE_APP_ID                = $appId
    ALLOWED_EXTENSION_ORIGINS      = 'chrome-extension://haahmchilppklcbkmllgnmffkdiggpif'
}

$tmp = Join-Path $env:TEMP ("gl-secrets-" + [guid]::NewGuid().ToString('N') + '.json')
try {
    [IO.File]::WriteAllText($tmp, ($secrets | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding $false))
    Push-Location $PSScriptRoot
    npx --yes wrangler@4 secret bulk $tmp
    if ($LASTEXITCODE -ne 0) { throw 'wrangler secret bulk failed.' }
    Pop-Location
    Write-Host ('Uploaded: ' + ($secrets.Keys -join ', '))
} finally {
    if (Test-Path $tmp) { Remove-Item $tmp -Force }
}
Write-Host 'Done. You can delete the downloaded key file now; Cloudflare keeps its own copy.'
