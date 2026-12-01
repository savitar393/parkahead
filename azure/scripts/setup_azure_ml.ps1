<#
.SYNOPSIS
Provisions a cost-optimized Azure Machine Learning workspace (`aml-hdb-parking`)
in rg-hdb-parking (East Asia) with NO billable ACR, reusing sthdbparkingfunc and
func-hdb-parking Application Insights, plus a scale-to-zero CPU Compute Cluster
(`cpu-cluster`, Standard_DS2_v2, min=0, max=1) with least-privilege RBAC on ADLS Gen2.
#>
$ErrorActionPreference = "Stop"

$sub = "7c31f226-2412-4277-9dac-a84d22b3e2e6"
$rg = "rg-hdb-parking"
$loc = "eastasia"
$kvName = "kv-hdb-park-ea01"
$amlName = "aml-hdb-parking"
$computeName = "cpu-cluster"
$lakeId = "/subscriptions/$sub/resourceGroups/$rg/providers/Microsoft.Storage/storageAccounts/sthdbparking"
$funcStorageId = "/subscriptions/$sub/resourceGroups/$rg/providers/Microsoft.Storage/storageAccounts/sthdbparkingfunc"
$appInsightsId = "/subscriptions/$sub/resourceGroups/$rg/providers/Microsoft.Insights/components/func-hdb-parking"
$adfPrincipal = "f26e7311-db88-47f1-b6ff-07f884125cbd"

Write-Output "=== 1. CREATE KEY VAULT (required by Azure ML Workspace, RBAC-enabled) ==="
$kvExists = az keyvault list -g $rg --query "[?name=='$kvName'].id | [0]" -o tsv --only-show-errors
if (-not $kvExists) {
    az keyvault create -g $rg -n $kvName -l $loc --enable-rbac-authorization true --only-show-errors -o none
}
$kvId = az keyvault show -g $rg -n $kvName --query id -o tsv --only-show-errors
Write-Output "Key Vault: $kvId"

Write-Output "=== 2. CREATE AZURE ML WORKSPACE (Basic, NO ACR -> avoids $5/mo fixed fee) ==="
$wsUrl = "https://management.azure.com/subscriptions/$sub/resourceGroups/$rg/providers/Microsoft.MachineLearningServices/workspaces/${amlName}?api-version=2024-04-01"
$wsBody = @{
    location = $loc
    sku = @{ name = "Basic"; tier = "Basic" }
    identity = @{ type = "SystemAssigned" }
    properties = @{
        friendlyName = "HDB Parking Forecast ML"
        description = "Cost-optimized Azure ML workspace for LightGBM vs HGB training, MLflow tracking, and model promotion."
        storageAccount = $funcStorageId
        keyVault = $kvId
        applicationInsights = $appInsightsId
        publicNetworkAccess = "Enabled"
    }
} | ConvertTo-Json -Depth 6
$wsFile = Join-Path $env:TEMP "aml_ws.json"
[System.IO.File]::WriteAllText($wsFile, $wsBody, (New-Object System.Text.UTF8Encoding($false)))
az rest --method put --url $wsUrl --body "@$wsFile" --query "{name:name, state:properties.provisioningState, principalId:identity.principalId}" -o json --only-show-errors
Remove-Item $wsFile -Force -ErrorAction SilentlyContinue

# Wait until workspace is Succeeded
for ($i = 0; $i -lt 20; $i++) {
    $ws = az rest --method get --url $wsUrl --query "{state:properties.provisioningState, principalId:identity.principalId, id:id}" -o json --only-show-errors | ConvertFrom-Json
    if ($ws.state -eq "Succeeded") { break }
    Start-Sleep -Seconds 6
}
Write-Output "AML Workspace Succeeded. PrincipalId: $($ws.principalId)"

Write-Output "=== 3. CREATE SCALE-TO-ZERO CPU COMPUTE CLUSTER (Standard_DS2_v2, min=0, max=1) ==="
$compUrl = "https://management.azure.com/subscriptions/$sub/resourceGroups/$rg/providers/Microsoft.MachineLearningServices/workspaces/${amlName}/computes/${computeName}?api-version=2024-04-01"
$compBody = @{
    location = $loc
    identity = @{ type = "SystemAssigned" }
    properties = @{
        computeType = "AmlCompute"
        description = "Scale-to-zero 2-core CPU cluster for LightGBM vs HGB comparison."
        properties = @{
            vmSize = "Standard_DS2_v2"
            vmPriority = "Dedicated"
            scaleSettings = @{
                minNodeCount = 0
                maxNodeCount = 1
                nodeIdleTimeBeforeScaleDown = "PT3M"
            }
            enableNodePublicIp = $true
        }
    }
} | ConvertTo-Json -Depth 8
$compFile = Join-Path $env:TEMP "aml_compute.json"
[System.IO.File]::WriteAllText($compFile, $compBody, (New-Object System.Text.UTF8Encoding($false)))
az rest --method put --url $compUrl --body "@$compFile" --query "{name:name, state:properties.provisioningState}" -o json --only-show-errors
Remove-Item $compFile -Force -ErrorAction SilentlyContinue

for ($i = 0; $i -lt 20; $i++) {
    $comp = az rest --method get --url $compUrl --query "{state:properties.provisioningState, principalId:identity.principalId}" -o json --only-show-errors | ConvertFrom-Json
    if ($comp.state -eq "Succeeded") { break }
    Start-Sleep -Seconds 6
}
Write-Output "Compute Cluster Succeeded. PrincipalId: $($comp.principalId)"

Write-Output "=== 4. ASSIGN LEAST-PRIVILEGE RBAC FOR AML COMPUTE & ADF ==="
# AML Compute & Workspace Managed Identities on workspace storage (sthdbparkingfunc)
az role assignment create --assignee-object-id $comp.principalId --assignee-principal-type ServicePrincipal --role "Storage Blob Data Contributor" --scope $funcStorageId -o none --only-show-errors
az role assignment create --assignee-object-id $ws.principalId --assignee-principal-type ServicePrincipal --role "Storage Blob Data Contributor" --scope $funcStorageId -o none --only-show-errors
az role assignment create --assignee-object-id $ws.principalId --assignee-principal-type ServicePrincipal --role "Key Vault Administrator" --scope $kvId -o none --only-show-errors
# AML Compute Managed Identity: read bronze/ & silver/ (aux + live compaction), read+write gold/, models/, and serving/
az role assignment create --assignee-object-id $comp.principalId --assignee-principal-type ServicePrincipal --role "Storage Blob Data Reader" --scope "$lakeId/blobServices/default/containers/bronze" -o none --only-show-errors
az role assignment create --assignee-object-id $comp.principalId --assignee-principal-type ServicePrincipal --role "Storage Blob Data Reader" --scope "$lakeId/blobServices/default/containers/silver" -o none --only-show-errors
az role assignment create --assignee-object-id $comp.principalId --assignee-principal-type ServicePrincipal --role "Storage Blob Data Contributor" --scope "$lakeId/blobServices/default/containers/gold" -o none --only-show-errors
az role assignment create --assignee-object-id $comp.principalId --assignee-principal-type ServicePrincipal --role "Storage Blob Data Contributor" --scope "$lakeId/blobServices/default/containers/models" -o none --only-show-errors
az role assignment create --assignee-object-id $comp.principalId --assignee-principal-type ServicePrincipal --role "Storage Blob Data Contributor" --scope "$lakeId/blobServices/default/containers/serving" -o none --only-show-errors
# Allow AML Compute to log MLflow runs to AML Workspace
az role assignment create --assignee-object-id $comp.principalId --assignee-principal-type ServicePrincipal --role "AzureML Data Scientist" --scope $ws.id -o none --only-show-errors
# Allow ADF Managed Identity to submit training jobs to AML Workspace
az role assignment create --assignee-object-id $adfPrincipal --assignee-principal-type ServicePrincipal --role "AzureML Data Scientist" --scope $ws.id -o none --only-show-errors

Write-Output "Azure ML workspace, scale-to-zero cluster, and RBAC are ready."
