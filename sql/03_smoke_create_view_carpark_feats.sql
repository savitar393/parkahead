CREATE OR ALTER VIEW dbo.vw_carpark_features_smoke AS
SELECT
    gold.hour_slot_sgt AS hour_slot,
    DATEADD(hour, 8, gold.hour_slot_sgt) AS hour_slot_sgt,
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
    MIN(hour_slot_sgt) AS first_slot_sgt,
    MAX(hour_slot_sgt) AS last_slot_sgt,
    COUNT_BIG(CASE
        WHEN hour_slot_sgt IS NULL
          OR hour_of_day_sgt IS NULL
          OR DATEPART(hour, hour_slot_sgt) <> hour_of_day_sgt
        THEN 1
    END) AS hour_mismatches
FROM dbo.vw_carpark_features_smoke;