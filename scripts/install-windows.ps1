# Windows PowerShell 5.1
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

function Invoke-Checked {
    param([string]$Executable, [string[]]$Arguments, [string]$Action)

    & $Executable @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$Action failed (exit code $LASTEXITCODE)."
    }
}

function Install-Runtime {
    param([string]$PackageId)

    $winget = Get-Command winget.exe -CommandType Application -ErrorAction SilentlyContinue
    if (-not $winget) {
        throw 'WinGet is unavailable. Install or update App Installer from the Microsoft Store, then run setup again.'
    }
    Write-Host "Installing $PackageId ..."
    Invoke-Checked $winget.Source @(
        'install', '--id', $PackageId, '--exact', '--source', 'winget', '--silent',
        '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity'
    ) "Installing $PackageId with WinGet"

    # Setup changes the persistent PATH. Refresh this console without requiring a restart.
    $env:Path = @(
        $env:Path
        [Environment]::GetEnvironmentVariable('Path', 'Machine')
        [Environment]::GetEnvironmentVariable('Path', 'User')
    ) -join [IO.Path]::PathSeparator
}

function Find-Node {
    $ErrorActionPreference = 'Continue'
    $candidates = (Get-Command node.exe -All -CommandType Application -ErrorAction SilentlyContinue).Source
    foreach ($node in $candidates) {
        $npm = Join-Path (Split-Path -Parent $node) 'npm.cmd'
        if (-not (Test-Path -LiteralPath $npm -PathType Leaf)) { continue }
        $version = & $node -p 'process.versions.node' 2>$null
        if ($LASTEXITCODE -eq 0 -and $version -match '^\d+\.\d+\.\d+$' -and
            [version]$version -ge [version]'22.12.0') {
            return $node
        }
    }
}

function Find-Python {
    param([string]$VenvPython)

    $ErrorActionPreference = 'Continue'
    $probe = 'import sys; sys.exit(not ((3, 11) <= sys.version_info[:2] <= (3, 13) and sys.maxsize > 2**32))'
    if (Test-Path -LiteralPath $VenvPython -PathType Leaf) {
        & $VenvPython -c $probe 2>$null
        if ($LASTEXITCODE -eq 0) { return @{ Executable = $VenvPython; Prefix = @() } }
        throw 'The existing .venv needs a working 64-bit Python 3.11-3.13. Move .venv aside and run setup again.'
    }

    $launcher = Get-Command py.exe -CommandType Application -ErrorAction SilentlyContinue
    if ($launcher) {
        foreach ($version in '-3.13', '-3.12', '-3.11') {
            & $launcher.Source $version -c $probe 2>$null
            if ($LASTEXITCODE -eq 0) { return @{ Executable = $launcher.Source; Prefix = @($version) } }
        }
    }
    $candidates = (Get-Command python.exe -All -CommandType Application -ErrorAction SilentlyContinue).Source
    foreach ($python in $candidates) {
        # Do not open the Microsoft Store via the uninstalled Python alias.
        if ($python -like '*\Microsoft\WindowsApps\python.exe') { continue }
        & $python -c $probe 2>$null
        if ($LASTEXITCODE -eq 0) { return @{ Executable = $python; Prefix = @() } }
    }
}

try {
    Set-Location -LiteralPath (Split-Path -Parent $PSScriptRoot)
    $venvPython = Join-Path $PWD.Path '.venv\Scripts\python.exe'

    $node = Find-Node
    if (-not $node) {
        Install-Runtime 'OpenJS.NodeJS.LTS'
        $node = Find-Node
        if (-not $node) { throw 'Node.js 22.12 or newer was not found. Reopen setup and check the WinGet result.' }
    }
    $nodeDirectory = Split-Path -Parent $node
    $env:Path = $nodeDirectory + [IO.Path]::PathSeparator + $env:Path

    $python = Find-Python $venvPython
    if (-not $python) {
        Install-Runtime 'Python.Python.3.13'
        $python = Find-Python $venvPython
        if (-not $python) { throw '64-bit Python 3.13 was not found. Reopen setup and check the WinGet result.' }
    }
    if (-not (Test-Path -LiteralPath $venvPython -PathType Leaf)) {
        Write-Host 'Creating the project Python environment ...'
        Invoke-Checked $python.Executable ($python.Prefix + @('-m', 'venv', '.venv')) 'Creating .venv'
    }

    Write-Host 'Installing Python dependencies ...'
    Invoke-Checked $venvPython @('-m', 'pip', 'install', '-r', 'requirements.txt') 'Installing Python dependencies'

    Write-Host 'Installing frontend dependencies ...'
    $npm = Join-Path $nodeDirectory 'npm.cmd'
    Invoke-Checked $npm @('ci', '--include=dev') 'Running npm ci'

    Write-Host 'Installation complete. Starting the preview ...'
    Invoke-Checked (Join-Path $PWD.Path 'start-preview.cmd') @() 'Starting the preview'
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
