"""Build the visit planner's postal-code index from HDB Existing Building GeoJSON.

Source: https://data.gov.sg/datasets/d_16b157c52ed637edd6ba1232e026258d/view
Usage: python scripts/build_hdb_block_index.py downloaded-buildings.geojson
"""

import argparse
import json
from pathlib import Path


def building_point(geometry):
    polygons = geometry["coordinates"]
    if geometry["type"] == "Polygon":
        polygons = [polygons]
    elif geometry["type"] != "MultiPolygon":
        raise ValueError(f"Unexpected building geometry: {geometry['type']}")

    # Use the centroid of the largest footprint's exterior as the block location.
    best = None
    for exterior, *_ in polygons:
        x0, y0 = exterior[0]
        ring = [(x - x0, y - y0) for x, y in exterior]
        area = mx = my = 0.0
        for (x, y), (nx, ny) in zip(ring, ring[1:]):
            cross = x * ny - nx * y
            area += cross
            mx += (x + nx) * cross
            my += (y + ny) * cross
        if area and (best is None or abs(area) > best[0]):
            best = (abs(area), round(y0 + my / (3 * area), 6), round(x0 + mx / (3 * area), 6))
    if not best:
        raise ValueError("Building has no measurable polygon")
    return best[1:]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("geojson", type=Path)
    args = parser.parse_args()
    index = {}
    for feature in json.loads(args.geojson.read_bytes())["features"]:
        props = feature["properties"]
        postal = str(props["POSTAL_COD"]).zfill(6)
        if len(postal) != 6 or not postal.isdigit() or postal == "000000":
            continue
        if postal in index:
            raise ValueError(f"Duplicate postal code {postal}")
        index[postal] = [str(props["BLK_NO"]), *building_point(feature["geometry"])]
    if not index:
        raise ValueError("No building addresses found")
    output = Path(__file__).resolve().parents[1] / "web/src/data/hdb-blocks.json"
    output.parent.mkdir(exist_ok=True)
    rows = [f'{json.dumps(key)}:{json.dumps(index[key], separators=(",", ":"))}' for key in sorted(index)]
    output.write_text("{\n" + ",\n".join(rows) + "\n}\n", encoding="utf-8", newline="\n")
    print(f"Wrote {len(index):,} HDB postal codes to {output}")


if __name__ == "__main__":
    main()
