CREATE DATABASE hdb_parking
COLLATE Latin1_General_100_BIN2_UTF8;

CREATE OR ALTER VIEW dbo.vw_carpark_features_smoke AS
SELECT
    hour_slot_sgt AS hour_slot,
    carpark_number,
    total_lots,
    lots_available,
    occupancy_rate,
    [hour] AS hour_of_day_sgt,
    target_occupancy_1h,
    lag_168h
FROM OPENROWSET(
    BULK 'https://sthdbparking.dfs.core.windows.net/gold/smoke/20261109_10/carpark_features_parquet/part-*.parquet',
    FORMAT = 'PARQUET'
)
WITH (
    hour_slot_sgt datetime2,
    carpark_number varchar(32),
    total_lots int,
    lots_available int,
    occupancy_rate float,
    [hour] int,
    target_occupancy_1h float,
    lag_168h float
) AS gold;

SELECT
    COUNT_BIG(*) AS gold_rows,
    COUNT_BIG(DISTINCT hour_slot) AS hour_slots,
    COUNT_BIG(DISTINCT carpark_number) AS carparks,
    COUNT_BIG(target_occupancy_1h) AS rows_with_1h_target,
    COUNT_BIG(lag_168h) AS rows_with_168h_lag,
    MIN(hour_slot) AS first_slot,
    MAX(hour_slot) AS last_slot
FROM dbo.vw_carpark_features_smoke;