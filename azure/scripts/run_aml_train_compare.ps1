<#
.SYNOPSIS
Registers a zero-ACR Python 3.11 Azure ML environment (public image, no ACR needed),
uploads azure/ml/ as an AML Code Asset, links it to ADF pipeline pl_hdb_mlops_drift_retrain_adf,
and submits a LightGBM vs HistGradientBoosting comparison + promotion job on cpu-cluster.
#>
param(
    [switch]$ForcePromote,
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
$codeName = "hdb-train-compare"

Write-Output "=== 1. REGISTER ZERO-ACR PYTHON 3.11 ENVIRONMENT ==="
$envBody = @{
    properties = @{
        description = "Public Python 3.11 image for LightGBM vs HGB training (no ACR required)."
        image = "mcr.microsoft.com/devcontainers/python:3.11"
        osType = "Linux"
    }
} | ConvertTo-Json -Depth 6
$envFile = Join-Path $env:TEMP "aml_env.json"
[System.IO.File]::WriteAllText($envFile, $envBody, (New-Object System.Text.UTF8Encoding($false)))
az rest --method put --url "$wsBase/environments/$envName/versions/${envVer}?api-version=2024-04-01" --body "@$envFile" --query "{id:id, state:properties.provisioningState}" -o json --only-show-errors
Remove-Item $envFile -Force -ErrorAction SilentlyContinue

Write-Output "=== 2. UPLOAD azure/ml/*.py TO WORKSPACE STORAGE & REGISTER CODE ASSET ==="
az storage container-rm create -g $rg --storage-account $storageAcc --name azureml-code --public-access off -o none --only-show-errors
$mlDir = (Resolve-Path (Join-Path $PSScriptRoot "..\ml")).Path
foreach ($pyName in @("train_compare.py", "enrichment.py", "compact_live_silver.py")) {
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
        description = "HDB LightGBM vs HGB training, MLflow evaluation, and winner promotion."
    }
} | ConvertTo-Json -Depth 6
$codeFile = Join-Path $env:TEMP "aml_code.json"
[System.IO.File]::WriteAllText($codeFile, $codeBody, (New-Object System.Text.UTF8Encoding($false)))
$codeRes = az rest --method put --url "$wsBase/codes/$codeName/versions/${CodeVersion}?api-version=2024-04-01" --body "@$codeFile" --query "{id:id}" -o json --only-show-errors | ConvertFrom-Json
Remove-Item $codeFile -Force -ErrorAction SilentlyContinue
if (-not $codeRes -or -not $codeRes.id) { throw "Failed to register Azure ML Code Asset." }
Write-Output "Registered Code Asset: $($codeRes.id)"

Write-Output "=== 3. SUBMIT AZURE ML TRAINING & COMPARISON JOB ==="
$jobId = "hdb-compare-" + (Get-Date).ToUniversalTime().ToString("yyyyMMddTHHmmss")
$promoFlag = if ($ForcePromote) { " --force-promote" } else { "" }
$cmd = "pip install --quiet numpy==1.26.4 pandas==2.2.3 pyarrow==17.0.0 lightgbm==4.6.0 scikit-learn==1.6.1 joblib==1.4.2 azure-identity azure-storage-blob mlflow==2.17.2 azureml-mlflow && python train_compare.py$promoFlag"
$jobBody = @{
    properties = @{
        jobType = "Command"
        displayName = $jobId
        experimentName = "hdb-parking-forecast-compare"
        computeId = "/subscriptions/$sub/resourceGroups/$rg/providers/Microsoft.MachineLearningServices/workspaces/$amlName/computes/cpu-cluster"
        environmentId = "/subscriptions/$sub/resourceGroups/$rg/providers/Microsoft.MachineLearningServices/workspaces/$amlName/environments/$envName/versions/$envVer"
        codeId = $codeRes.id
        command = $cmd
        identity = @{
            identityType = "Managed"
        }
    }
} | ConvertTo-Json -Depth 8
$jobFile = Join-Path $env:TEMP "aml_job.json"
[System.IO.File]::WriteAllText($jobFile, $jobBody, (New-Object System.Text.UTF8Encoding($false)))
az rest --method put --url "$wsBase/jobs/${jobId}?api-version=2024-04-01" --body "@$jobFile" --query "{name:name, status:properties.status}" -o json --only-show-errors
Remove-Item $jobFile -Force -ErrorAction SilentlyContinue

Write-Output "Polling job $jobId until terminal state..."
for ($i = 0; $i -lt 45; $i++) {
    Start-Sleep -Seconds 15
    $st = az rest --method get --url "$wsBase/jobs/${jobId}?api-version=2024-04-01" --query "{status:properties.status, studio:properties.services.Studio.endpoint}" -o json --only-show-errors | ConvertFrom-Json
    Write-Output "[$i] Status: $($st.status)"
    if ($st.status -in @("Completed", "Failed", "Canceled")) {
        Write-Output "Studio URL: $($st.studio)"
        break
    }
}
