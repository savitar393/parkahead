"""Pure-Python SVY21 (EPSG:3414) to WGS84 (EPSG:4326) coordinate converter.

Uses the official Singapore Land Authority (SLA) Transverse Mercator parameters
on the WGS84 ellipsoid so Azure Functions needs no heavy native GIS packages.
"""

from __future__ import annotations

import math

# WGS84 ellipsoid constants
_A = 6378137.0
_F = 1.0 / 298.257223563
_B = _A * (1.0 - _F)
_E2 = 2.0 * _F - _F * _F
_E4 = _E2 * _E2
_E6 = _E4 * _E2
_A0 = 1.0 - (_E2 / 4.0) - (3.0 * _E4 / 64.0) - (5.0 * _E6 / 256.0)
_A2 = (3.0 / 8.0) * (_E2 + (_E4 / 4.0) + (15.0 * _E6 / 128.0))
_A4 = (15.0 / 256.0) * (_E4 + (3.0 * _E6 / 4.0))
_A6 = 35.0 * _E6 / 3072.0

# SVY21 projection origin
_ORIGIN_LAT_RAD = math.radians(1.0 + 22.0 / 60.0)
_ORIGIN_LON_RAD = math.radians(103.0 + 50.0 / 60.0)
_FALSE_NORTHING = 38744.572
_FALSE_EASTING = 28001.642
_K = 1.0


def _calc_m(lat_rad: float) -> float:
    return _A * (
        _A0 * lat_rad
        - _A2 * math.sin(2.0 * lat_rad)
        + _A4 * math.sin(4.0 * lat_rad)
        - _A6 * math.sin(6.0 * lat_rad)
    )


_M_ORIGIN = _calc_m(_ORIGIN_LAT_RAD)


def svy21_to_wgs84(x_easting: float, y_northing: float) -> tuple[float, float] | None:
    """Convert SVY21 (x_coord / Easting, y_coord / Northing) to (lat, lon) in WGS84.

    Returns None for invalid or out-of-Singapore coordinates.
    """
    if not (math.isfinite(x_easting) and math.isfinite(y_northing)):
        return None
    if x_easting <= 0 or y_northing <= 0:
        return None

    n_prime = y_northing - _FALSE_NORTHING
    m_prime = _M_ORIGIN + (n_prime / _K)
    n = (_A - _B) / (_A + _B)
    n2 = n * n
    n3 = n2 * n
    n4 = n2 * n2

    g = _A * (1.0 - n) * (1.0 - n2) * (1.0 + (9.0 * n2 / 4.0) + (225.0 * n4 / 64.0)) * (math.pi / 180.0)
    sigma = (m_prime * math.pi) / (180.0 * g)

    lat_prime = (
        sigma
        + ((3.0 * n / 2.0) - (27.0 * n3 / 32.0)) * math.sin(2.0 * sigma)
        + ((21.0 * n2 / 16.0) - (55.0 * n4 / 32.0)) * math.sin(4.0 * sigma)
        + (151.0 * n3 / 96.0) * math.sin(6.0 * sigma)
        + (1097.0 * n4 / 512.0) * math.sin(8.0 * sigma)
    )

    sin_lat = math.sin(lat_prime)
    sin2_lat = sin_lat * sin_lat
    rho = (_A * (1.0 - _E2)) / math.pow(1.0 - _E2 * sin2_lat, 1.5)
    v = _A / math.sqrt(1.0 - _E2 * sin2_lat)
    psi = v / rho
    psi2 = psi * psi
    psi3 = psi2 * psi
    psi4 = psi3 * psi

    t = math.tan(lat_prime)
    t2 = t * t
    t4 = t2 * t2
    t6 = t4 * t2

    e_prime = x_easting - _FALSE_EASTING
    x = e_prime / (_K * v)
    x2 = x * x
    x3 = x2 * x
    x5 = x3 * x2
    x7 = x5 * x2

    lat_term1 = (t / (_K * rho)) * (e_prime * x / 2.0)
    lat_term2 = (t / (_K * rho)) * (e_prime * x3 / 24.0) * (-4.0 * psi2 + 9.0 * psi * (1.0 - t2) + 12.0 * t2)
    lat_term3 = (t / (_K * rho)) * (e_prime * x5 / 720.0) * (
        8.0 * psi4 * (11.0 - 24.0 * t2)
        - 12.0 * psi3 * (21.0 - 71.0 * t2)
        + 15.0 * psi2 * (15.0 - 98.0 * t2 + 15.0 * t4)
        + 180.0 * psi * (5.0 * t2 - 3.0 * t4)
        + 360.0 * t4
    )
    lat_term4 = (t / (_K * rho)) * (e_prime * x7 / 40320.0) * (1385.0 + 3633.0 * t2 + 4095.0 * t4 + 1575.0 * t6)
    lat = math.degrees(lat_prime - lat_term1 + lat_term2 - lat_term3 + lat_term4)

    sec_lat = 1.0 / math.cos(lat_prime)
    lon_term1 = x * sec_lat
    lon_term2 = (x3 * sec_lat / 6.0) * (psi + 2.0 * t2)
    lon_term3 = (x5 * sec_lat / 120.0) * (
        -4.0 * psi3 * (1.0 - 6.0 * t2)
        + psi2 * (9.0 - 68.0 * t2)
        + 72.0 * psi * t2
        + 24.0 * t4
    )
    lon_term4 = (x7 * sec_lat / 5040.0) * (61.0 + 662.0 * t2 + 1320.0 * t4 + 720.0 * t6)
    lon = math.degrees(_ORIGIN_LON_RAD + lon_term1 - lon_term2 + lon_term3 - lon_term4)

    # Sanity bounds for Singapore
    if not (1.10 <= lat <= 1.55 and 103.55 <= lon <= 104.15):
        return None
    return round(lat, 6), round(lon, 6)


def haversine_meters(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great-circle distance between two WGS84 points in meters."""
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2.0) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2.0) ** 2
    return 2.0 * r * math.asin(min(1.0, math.sqrt(a)))
