-- Synapse Serverless SQL: Operational Gold views & CETAS Parquet precomputation
-- Database: hdb_parking on syn-hdb-parking-ondemand.sql.azuresynapse.net

USE hdb_parking;
GO

-- 1. Operational 7-week Gold features view (2,172,066 rows, 1,175 hours, 1,999 carparks)
CREATE OR ALTER VIEW dbo.vw_carpark_features_history AS
SELECT
    gold.hour_slot AS hour_slot_utc,
    DATEADD(hour, 8, gold.hour_slot) AS hour_slot_sgt,
    gold.carpark_number,
    gold.total_lots,
    gold.lots_available,
    gold.occupancy_rate,
    gold.[hour] AS hour_of_day_sgt,
    gold.day_of_week,
    gold.is_weekend,
    gold.lag_1h,
    gold.lag_24h,
    gold.lag_168h,
    gold.target_occupancy_1h,
    gold.address,
    gold.car_park_type,
    gold.type_of_parking_system
FROM OPENROWSET(
    BULK 'https://sthdbparking.dfs.core.windows.net/gold/history/20260921T0000_20261109T0000/159abf0e-02a2-4bd1-bb2d-0b308ebabc9b/carpark_features_parquet/part-*.parquet',
    FORMAT = 'PARQUET'
)
WITH (
    hour_slot datetime2,
    carpark_number varchar(32),
    total_lots int,
    lots_available int,
    occupancy_rate float,
    [hour] int,
    day_of_week int,
    is_weekend bit,
    lag_1h float,
    lag_24h float,
    lag_168h float,
    target_occupancy_1h float,
    address varchar(256),
    car_park_type varchar(64),
    type_of_parking_system varchar(64)
) AS gold;
GO

-- 2. Capacity-weighted island-wide hourly occupancy series
CREATE OR ALTER VIEW dbo.vw_hourly_occupancy_history AS
SELECT
    hour_slot_sgt,
    COUNT_BIG(*) AS carparks_observed,
    SUM(CAST(total_lots AS bigint)) AS total_lots,
    SUM(CAST(lots_available AS bigint)) AS lots_available,
    CAST(
        100.0 * (SUM(CAST(total_lots AS bigint)) - SUM(CAST(lots_available AS bigint)))
        / NULLIF(SUM(CAST(total_lots AS bigint)), 0)
        AS decimal(6, 2)
    ) AS occupancy_pct
FROM dbo.vw_carpark_features_history
GROUP BY hour_slot_sgt;
GO

-- 3. Diurnal occupancy heatmap (day_of_week x hour_of_day_sgt, capacity-weighted)
CREATE OR ALTER VIEW dbo.vw_diurnal_occupancy_profile AS
SELECT
    day_of_week,
    is_weekend,
    hour_of_day_sgt,
    COUNT_BIG(*) AS sample_rows,
    CAST(
        100.0 * (SUM(CAST(total_lots AS bigint)) - SUM(CAST(lots_available AS bigint)))
        / NULLIF(SUM(CAST(total_lots AS bigint)), 0)
        AS decimal(6, 2)
    ) AS avg_occupancy_pct
FROM dbo.vw_carpark_features_history
GROUP BY day_of_week, is_weekend, hour_of_day_sgt;
GO

-- 4. Per-carpark pressure ranking (mean occupancy, peak occupancy, near-full frequency)
CREATE OR ALTER VIEW dbo.vw_carpark_pressure_ranking AS
SELECT
    carpark_number,
    MAX(address) AS address,
    MAX(car_park_type) AS car_park_type,
    COUNT_BIG(*) AS observed_hours,
    AVG(CAST(total_lots AS float)) AS avg_total_lots,
    CAST(100.0 * AVG(occupancy_rate) AS decimal(6, 2)) AS avg_occupancy_pct,
    CAST(100.0 * MAX(occupancy_rate) AS decimal(6, 2)) AS peak_occupancy_pct,
    CAST(
        100.0 * SUM(CASE WHEN occupancy_rate >= 0.90 THEN 1 ELSE 0 END) / NULLIF(COUNT_BIG(*), 0)
        AS decimal(6, 2)
    ) AS pct_hours_near_full
FROM dbo.vw_carpark_features_history
GROUP BY carpark_number;
GO

-- 5. Parking type capacity & pressure breakdown
CREATE OR ALTER VIEW dbo.vw_parking_type_summary AS
SELECT
    COALESCE(NULLIF(LTRIM(RTRIM(car_park_type)), ''), 'UNKNOWN') AS car_park_type,
    COUNT(DISTINCT carpark_number) AS unique_carparks,
    COUNT_BIG(*) AS observed_rows,
    CAST(
        100.0 * (SUM(CAST(total_lots AS bigint)) - SUM(CAST(lots_available AS bigint)))
        / NULLIF(SUM(CAST(total_lots AS bigint)), 0)
        AS decimal(6, 2)
    ) AS avg_occupancy_pct
FROM dbo.vw_carpark_features_history
GROUP BY COALESCE(NULLIF(LTRIM(RTRIM(car_park_type)), ''), 'UNKNOWN');
GO

-- 6. External Data Source + Parquet File Format for CETAS materialization into gold/analytics/
IF NOT EXISTS (SELECT * FROM sys.external_file_formats WHERE name = 'ff_hdb_parquet')
    CREATE EXTERNAL FILE FORMAT ff_hdb_parquet WITH (FORMAT_TYPE = PARQUET);
GO

IF NOT EXISTS (SELECT * FROM sys.external_data_sources WHERE name = 'ds_hdb_gold')
    CREATE EXTERNAL DATA SOURCE ds_hdb_gold WITH (
        LOCATION = 'https://sthdbparking.dfs.core.windows.net/gold'
    );
GO
