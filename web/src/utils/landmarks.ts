import landmarksData from "../data/sg-landmarks.json";
import type { DestinationAnchor } from "./parking";

export type LandmarkKind = "mrt" | "mall" | "hospital";

export interface SgLandmark {
  name: string;
  kind: LandmarkKind;
  lat: number;
  lon: number;
  aliases?: string[];
}

export const SG_LANDMARKS: SgLandmark[] = landmarksData as SgLandmark[];

export function landmarkKindLabel(kind: LandmarkKind): string {
  switch (kind) {
    case "mrt":
      return "MRT";
    case "mall":
      return "Mall / Hub";
    case "hospital":
      return "Hospital";
  }
}

export function landmarkToAnchor(lm: SgLandmark): DestinationAnchor {
  return {
    label: lm.name,
    lat: lm.lat,
    lon: lm.lon,
    kind: "landmark",
  };
}

/**
 * Search curated Singapore MRT stations, major malls, and public hospitals by name,
 * MRT station code (e.g. EW5, NS16, DT32), or common acronym (e.g. SGH, TTSH, NUH, OTH).
 */
export function searchLandmarks(query: string, limit = 5): SgLandmark[] {
  const q = query.trim().toLowerCase();
  if (q.length < 2) return [];

  const exact: SgLandmark[] = [];
  const prefix: SgLandmark[] = [];
  const partial: SgLandmark[] = [];

  for (const lm of SG_LANDMARKS) {
    const nameLower = lm.name.toLowerCase();
    const aliasesLower = (lm.aliases ?? []).map((a) => a.toLowerCase());
    if (nameLower === q || aliasesLower.includes(q)) {
      exact.push(lm);
    } else if (nameLower.startsWith(q) || aliasesLower.some((a) => a.startsWith(q))) {
      prefix.push(lm);
    } else if (nameLower.includes(q) || aliasesLower.some((a) => a.includes(q))) {
      partial.push(lm);
    }
  }

  return [...exact, ...prefix, ...partial].slice(0, limit);
}

/** Walking ETA in minutes assuming ~4.5 km/h (75 m/min) pedestrian speed. */
export function walkingMinutes(distanceM: number): number {
  return Math.max(1, Math.round(distanceM / 75));
}
