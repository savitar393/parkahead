import blockIndexUrl from "../data/hdb-blocks.json?url";
import type { DestinationAnchor } from "./parking";

type BuildingIndex = Record<string, [block: string, lat: number, lon: number]>;
let indexRequest: Promise<BuildingIndex> | undefined;

export async function findHdbBlock(postal: string): Promise<DestinationAnchor | null> {
  indexRequest ??= fetch(blockIndexUrl).then(async (response) => {
    if (!response.ok) throw new Error("Building directory unavailable");
    return await response.json() as BuildingIndex;
  }).catch((error) => {
    indexRequest = undefined;
    throw error;
  });
  const entry = (await indexRequest)[postal];
  if (!entry) return null;
  const [number, lat, lon] = entry;
  return { label: `Block ${number}`, lat, lon, kind: "block" };
}
