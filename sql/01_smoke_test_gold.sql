SELECT
    COUNT_BIG(*) AS gold_rows,
    COUNT_BIG(DISTINCT hour_slot_sgt) AS hour_slots,
    COUNT_BIG(DISTINCT carpark_number) AS carparks,
    COUNT_BIG(target_occupancy_1h) AS rows_with_1h_target,
    COUNT_BIG(lag_168h) AS rows_with_168h_lag
FROM OPENROWSET(
    BULK 'https://sthdbparking.dfs.core.windows.net/gold/smoke/20261109_10/carpark_features_parquet/part-*.parquet',
    FORMAT = 'PARQUET'
)
WITH (
    hour_slot_sgt datetime2,
    carpark_number varchar(32) COLLATE Latin1_General_100_BIN2_UTF8,
    target_occupancy_1h float,
    lag_168h float
) AS gold;