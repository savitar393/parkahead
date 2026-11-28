<#
.SYNOPSIS
Packages azure/functions/ into a clean deployment zip and deploys to func-hdb-parking
using Azure Functions Flex Consumption remote build.
#>
$ErrorActionPreference = "Stop"

$funcDir = (Resolve-Path (Join-Path $PSScriptRoot "..\functions")).Path
$zipPath = Join-Path $env:TEMP "hdb-functions-deploy.zip"
if (Test-Path $zipPath) { Remove-Item $zipPath -Force }

python -c "
import pathlib, zipfile
root = pathlib.Path(r'$funcDir')
out = pathlib.Path(r'$zipPath')
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as zf:
    for p in sorted(root.rglob('*')):
        if p.is_dir() or '__pycache__' in p.parts or p.suffix == '.pyc':
            continue
        zf.write(p, p.relative_to(root).as_posix())
print(f'Packaged {out} ({out.stat().st_size} bytes)')
"

az functionapp deployment source config-zip `
    -g rg-hdb-parking `
    -n func-hdb-parking `
    --src $zipPath `
    --build-remote true `
    --only-show-errors

Remove-Item $zipPath -Force -ErrorAction SilentlyContinue
az functionapp function list -g rg-hdb-parking -n func-hdb-parking --query "[].{name:name, trigger:config.bindings[0].type}" -o table --only-show-errors
