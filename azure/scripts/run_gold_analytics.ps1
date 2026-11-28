<#
.SYNOPSIS
Creates operational Synapse Serverless SQL views over the verified 7-week Gold Parquet,
materializes precomputed Gold analytics Parquet tables via CETAS under gold/analytics/,
and publishes a lightweight gold/analytics/gold_analytics_summary.json for fast HTTP API reads.
#>
$ErrorActionPreference = "Stop"

$sqlServer = "syn-hdb-parking-ondemand.sql.azuresynapse.net"
$database = "hdb_parking"
$sqlFile = Join-Path $PSScriptRoot "..\synapse\sql\01_gold_analytics_cetas.sql"

$token = az account get-access-token --resource "https://database.windows.net/" --query accessToken -o tsv
if (-not $token) { throw "Failed to acquire Azure SQL access token." }

$conn = New-Object System.Data.SqlClient.SqlConnection
$conn.ConnectionString = "Server=tcp:$sqlServer,1433;Database=$database;Encrypt=True;TrustServerCertificate=False;Connection Timeout=45;"
$conn.AccessToken = $token

function Invoke-SqlBatch([System.Data.SqlClient.SqlConnection]$Connection, [string]$Sql) {
    $cmd = $Connection.CreateCommand()
    $cmd.CommandTimeout = 180
    $cmd.CommandText = $Sql
    $cmd.ExecuteNonQuery() | Out-Null
}

function Invoke-SqlQuery([System.Data.SqlClient.SqlConnection]$Connection, [string]$Sql) {
    $cmd = $Connection.CreateCommand()
    $cmd.CommandTimeout = 180
    $cmd.CommandText = $Sql
    $adapter = New-Object System.Data.SqlClient.SqlDataAdapter($cmd)
    $table = New-Object System.Data.DataTable
    [void]$adapter.Fill($table)
    $rows = @()
    foreach ($r in $table.Rows) {
        $obj = [ordered]@{}
        foreach ($col in $table.Columns) {
            $val = $r[$col.ColumnName]
            if ($val -is [DBNull]) { $val = $null }
            elseif ($val -is [DateTime]) { $val = $val.ToString("yyyy-MM-ddTHH:mm:ss+08:00") }
            $obj[$col.ColumnName] = $val
        }
        $rows += $obj
    }
    return ,$rows
}

try {
    for ($attempt = 1; $attempt -le 4; $attempt++) {
        try {
            $conn.Open()
            break
        } catch {
            if ($attempt -eq 4) { throw }
            Write-Output "Synapse Serverless SQL warming up (attempt $attempt); retrying in 8s..."
            Start-Sleep -Seconds 8
        }
    }
    Write-Output "Connected to Synapse Serverless SQL ($sqlServer / $database)."

    # 1. Execute view & external object definitions split on GO batches
    $rawSql = Get-Content -Path $sqlFile -Raw
    $batches = $rawSql -split "(?m)^\s*GO\s*$"
    foreach ($b in $batches) {
        $trimmed = $b.Trim()
        if ($trimmed) {
            Invoke-SqlBatch -Connection $conn -Sql $trimmed
        }
    }
    Write-Output "Applied operational Gold views and external Parquet definitions."

    # 2. Materialize precomputed Gold Parquet marts via CETAS (versioned folder so re-runs stay idempotent)
    $stamp = (Get-Date).ToUniversalTime().ToString("yyyyMMddTHHmmssZ")
    $cetasSpecs = @(
        @{ Table = "dbo.ext_gold_diurnal_profile"; Loc = "analytics/diurnal_profile_parquet/v_$stamp"; View = "dbo.vw_diurnal_occupancy_profile" },
        @{ Table = "dbo.ext_gold_carpark_pressure"; Loc = "analytics/carpark_pressure_parquet/v_$stamp"; View = "dbo.vw_carpark_pressure_ranking" },
        @{ Table = "dbo.ext_gold_hourly_island"; Loc = "analytics/hourly_island_series_parquet/v_$stamp"; View = "dbo.vw_hourly_occupancy_history" }
    )
    foreach ($spec in $cetasSpecs) {
        $dropSql = "IF OBJECT_ID('$($spec.Table)', 'U') IS NOT NULL DROP EXTERNAL TABLE $($spec.Table);"
        Invoke-SqlBatch -Connection $conn -Sql $dropSql
        $cetasSql = @"
CREATE EXTERNAL TABLE $($spec.Table)
WITH (
    LOCATION = '$($spec.Loc)',
    DATA_SOURCE = ds_hdb_gold,
    FILE_FORMAT = ff_hdb_parquet
)
AS SELECT * FROM $($spec.View);
"@
        Invoke-SqlBatch -Connection $conn -Sql $cetasSql
        Write-Output "CETAS materialized $($spec.Table) -> gold/$($spec.Loc)"
    }

    # 3. Export compact precomputed JSON summary for sub-50ms HTTP API reads
    $diurnal = Invoke-SqlQuery -Connection $conn -Sql "SELECT day_of_week, is_weekend, hour_of_day_sgt, sample_rows, avg_occupancy_pct FROM dbo.ext_gold_diurnal_profile ORDER BY day_of_week, hour_of_day_sgt"
    $topBusy = Invoke-SqlQuery -Connection $conn -Sql "SELECT TOP 15 carpark_number, address, car_park_type, observed_hours, ROUND(avg_total_lots, 0) AS avg_total_lots, avg_occupancy_pct, peak_occupancy_pct, pct_hours_near_full FROM dbo.ext_gold_carpark_pressure WHERE observed_hours >= 500 ORDER BY avg_occupancy_pct DESC"
    $topFree = Invoke-SqlQuery -Connection $conn -Sql "SELECT TOP 15 carpark_number, address, car_park_type, observed_hours, ROUND(avg_total_lots, 0) AS avg_total_lots, avg_occupancy_pct, peak_occupancy_pct, pct_hours_near_full FROM dbo.ext_gold_carpark_pressure WHERE observed_hours >= 500 ORDER BY avg_occupancy_pct ASC"
    $byType = Invoke-SqlQuery -Connection $conn -Sql "SELECT car_park_type, unique_carparks, observed_rows, avg_occupancy_pct FROM dbo.vw_parking_type_summary ORDER BY unique_carparks DESC"
    $totals = Invoke-SqlQuery -Connection $conn -Sql "SELECT COUNT_BIG(*) AS total_hours, MIN(hour_slot_sgt) AS first_slot_sgt, MAX(hour_slot_sgt) AS last_slot_sgt, AVG(occupancy_pct) AS avg_island_occupancy_pct FROM dbo.ext_gold_hourly_island"

    $summary = [ordered]@{
        schema_version = 1
        generated_at_utc = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
        source = "Synapse Serverless SQL CETAS over verified 7-week Gold Parquet"
        cetas_version = "v_$stamp"
        overview = $totals[0]
        diurnal_profile = $diurnal
        top_high_pressure_carparks = $topBusy
        top_low_pressure_carparks = $topFree
        parking_type_summary = $byType
    }

    $tmpFile = Join-Path $env:TEMP "gold_analytics_summary.json"
    $jsonText = $summary | ConvertTo-Json -Depth 8 -Compress
    [System.IO.File]::WriteAllText($tmpFile, $jsonText, (New-Object System.Text.UTF8Encoding($false)))
    az storage blob upload `
        --account-name sthdbparking `
        --container-name gold `
        --name "analytics/gold_analytics_summary.json" `
        --file $tmpFile `
        --overwrite true `
        --content-type "application/json" `
        --auth-mode login `
        --only-show-errors -o none
    Remove-Item $tmpFile -Force -ErrorAction SilentlyContinue
    Write-Output "Published gold/analytics/gold_analytics_summary.json successfully."
} finally {
    $conn.Close()
}
