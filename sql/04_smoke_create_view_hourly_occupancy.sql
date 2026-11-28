CREATE OR ALTER VIEW dbo.vw_hourly_occupancy_smoke AS
WITH hourly AS (
    SELECT
        hour_slot_sgt,
        COUNT_BIG(*) AS carparks_observed,
        SUM(CAST(total_lots AS bigint)) AS total_lots,
        SUM(CAST(lots_available AS bigint)) AS lots_available
    FROM dbo.vw_carpark_features_smoke
    GROUP BY hour_slot_sgt
)
SELECT
    hour_slot_sgt,
    carparks_observed,
    total_lots,
    lots_available,
    CAST(
        100.0 * (total_lots - lots_available) / NULLIF(total_lots, 0)
        AS decimal(6, 2)
    ) AS occupancy_pct
FROM hourly;

SELECT hour_slot_sgt, occupancy_pct
FROM dbo.vw_hourly_occupancy_smoke
ORDER BY hour_slot_sgt;