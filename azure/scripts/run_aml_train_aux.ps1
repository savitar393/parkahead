<#
.SYNOPSIS
Uploads azure/ml/ multi-vehicle training modules as an Azure ML Code Asset and submits
the Motorcycle ('Y') & Heavy Vehicle ('H') LightGBM training + Bronze compaction job on cpu-cluster.
#>
param(
    [switch]$ForceCompact,
    [string]$CodeVersion = "1"
)
$ErrorActionPreference = "Stop"

$sub = "7c31f226-2412-4277-9dac-a84d22b3e2e6"
$rg = "rg-hdb-parking"
$amlName = "aml-hdb-parking"
$storageAcc = "sthdbparkingfunc"
$wsBase = "https://management.azure.com/subscriptions/$sub/resourceGroups/$rg/providers/Microsoft.MachineLearningServices/workspaces/$amlName"
$envName = "hdb-py311-public"
$envVer = "1"
$codeName = "hdb-train-aux"

Write-Output "=== 1. UPLOAD azure/ml/ AUX MODULES & REGISTER CODE ASSET ==="
$mlDir = (Resolve-Path (Join-Path $PSScriptRoot "..\ml")).Path
foreach ($pyName in @("train_aux_lots.py", "compact_aux_lots.py", "enrichment.py")) {
    $srcPath = Join-Path $mlDir $pyName
    az storage blob upload `
        --account-name $storageAcc `
        --container-name azureml-code `
        --name "$codeName/v$CodeVersion/$pyName" `
        --file $srcPath `
        --overwrite true `
        --auth-mode key `
        --only-show-errors -o none
}

$codeUri = "https://$storageAcc.blob.core.windows.net/azureml-code/$codeName/v$CodeVersion/"
$codeBody = @{
    properties = @{
        codeUri = $codeUri
        isAnonymous = $false
        description = "HDB Motorcycle (Y) & Heavy Vehicle (H) Bronze compaction, LightGBM multi-horizon training, and 169h feature cache seeding."
    }
} | ConvertTo-Json -Depth 6
$codeFile = Join-Path $env:TEMP "aml_aux_code.json"
[System.IO.File]::WriteAllText($codeFile, $codeBody, (New-Object System.Text.UTF8Encoding($false)))
$codeRes = az rest --method put --url "$wsBase/codes/$codeName/versions/${CodeVersion}?api-version=2024-04-01" --body "@$codeFile" --query "{id:id}" -o json --only-show-errors | ConvertFrom-Json
Remove-Item $codeFile -Force -ErrorAction SilentlyContinue
if (-not $codeRes -or -not $codeRes.id) { throw "Failed to register Azure ML Code Asset." }
Write-Output "Registered Code Asset: $($codeRes.id)"

Write-Output "=== 2. SUBMIT AZURE ML MULTI-VEHICLE TRAINING JOB ==="
$jobId = "hdb-aux-train-" + (Get-Date).ToUniversalTime().ToString("yyyyMMddTHHmmss")
$compactFlag = if ($ForceCompact) { " --force-compact" } else { "" }
$cmd = "pip install --quiet numpy==1.26.4 pandas==2.2.3 pyarrow==17.0.0 lightgbm==4.6.0 scikit-learn==1.6.1 azure-identity azure-storage-blob mlflow==2.17.2 azureml-mlflow && python train_aux_lots.py$compactFlag"
$jobBody = @{
    properties = @{
        jobType = "Command"
        displayName = $jobId
        experimentName = "hdb-parking-aux-lots-forecast"
        computeId = "/subscriptions/$sub/resourceGroups/$rg/providers/Microsoft.MachineLearningServices/workspaces/$amlName/computes/cpu-cluster"
        environmentId = "/subscriptions/$sub/resourceGroups/$rg/providers/Microsoft.MachineLearningServices/workspaces/$amlName/environments/$envName/versions/$envVer"
        codeId = $codeRes.id
        command = $cmd
        identity = @{
            identityType = "Managed"
        }
    }
} | ConvertTo-Json -Depth 8
$jobFile = Join-Path $env:TEMP "aml_aux_job.json"
[System.IO.File]::WriteAllText($jobFile, $jobBody, (New-Object System.Text.UTF8Encoding($false)))
az rest --method put --url "$wsBase/jobs/${jobId}?api-version=2024-04-01" --body "@$jobFile" --query "{name:name, status:properties.status}" -o json --only-show-errors
Remove-Item $jobFile -Force -ErrorAction SilentlyContinue

Write-Output "Polling job $jobId until terminal state..."
for ($i = 0; $i -lt 50; $i++) {
    Start-Sleep -Seconds 15
    $st = az rest --method get --url "$wsBase/jobs/${jobId}?api-version=2024-04-01" --query "{status:properties.status, studio:properties.services.Studio.endpoint}" -o json --only-show-errors | ConvertFrom-Json
    Write-Output "[$i] Status: $($st.status)"
    if ($st.status -in @("Completed", "Failed", "Canceled")) {
        Write-Output "Studio URL: $($st.studio)"
        break
    }
}
