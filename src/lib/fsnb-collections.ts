import { foldNormSearch } from "@/lib/client-norms";
import type { CrewBenchmarkKey } from "@/lib/crew-benchmarks";
import type { WorkType } from "@/lib/commercial-packages";

export type RateFamily = "building" | "equipment" | "repair" | "commissioning";

export interface RateCipher {
  family: RateFamily;
  chapter: number;
}

/**
 * Building collections 01–47 of ФСНБ-2022 (ФЕР/ТЕР/ГЭСН share the numbers).
 * A crew key is set only where this project already has a confirmed link.
 * Chapters without a confirmed composition stay without a headcount.
 */
function list47(entries: Record<number, WorkType | CrewBenchmarkKey>): Array<WorkType | CrewBenchmarkKey | null> {
  return Array.from({ length: 48 }, (_, chapter) => entries[chapter] ?? null);
}

const BUILDING_WORK = list47({
  1: "earth", 2: "earth", 4: "drilling", 5: "piles", 6: "concrete",
  15: "unknown", 27: "landscape", 36: "earth", 37: "concrete", 47: "landscape",
}) as Array<WorkType | null>;

/** Confirmed crews only. A missing chapter stays «Нужна бригада». */
const BUILDING_CREW = list47({
  1: "earth", 6: "concrete", 15: "finishing", 26: "insulation", 46: "demolition", 47: "landscape",
}) as Array<CrewBenchmarkKey | null>;

/** ГЭСНр 51–69. Crew only where the same trade already has a confirmed link. */
const REPAIR_WORK: Record<number, WorkType> = {
  51: "earth",
  52: "unknown",
  53: "unknown",
  54: "unknown",
  55: "unknown",
  56: "unknown",
  57: "unknown",
  58: "unknown",
  59: "unknown",
  60: "unknown",
  61: "unknown",
  62: "unknown",
  63: "unknown",
  64: "unknown",
  65: "unknown",
  66: "unknown",
  67: "unknown",
  68: "landscape",
  69: "unknown",
};

const REPAIR_CREW: Record<number, CrewBenchmarkKey> = {
  51: "earth",
  62: "painting",
  67: "cable",
  68: "landscape",
};

/** ГЭСНм / ФЕРм. Only electrical equipment (08) has the confirmed electrician link. */
const EQUIPMENT_CREW: Record<number, CrewBenchmarkKey> = {
  8: "cable",
};

/** «ФирЕР» folds to «фириер»: the firm mark sits in front of «ЕР». */
export function parseRateCipher(code: string): RateCipher | null {
  const mark = foldNormSearch(code).replace(/\s+/g, "").replace(/^фир(?=ер)/u, "ф");
  const match = /^(?:фер|тер|гэсн|фснб)(м|р|п)?(\d{2})/u.exec(mark);
  if (!match) return null;
  const chapter = Number(match[2]);
  if (!Number.isInteger(chapter) || chapter <= 0) return null;
  const suffix = match[1] ?? "";
  const family: RateFamily = suffix === "м" ? "equipment" : suffix === "р" ? "repair" : suffix === "п" ? "commissioning" : "building";
  return { family, chapter };
}

export function collectionWorkType(code: string): WorkType | null {
  const parsed = parseRateCipher(code);
  if (!parsed) return null;
  if (parsed.family === "building") return BUILDING_WORK[parsed.chapter] ?? null;
  if (parsed.family === "repair") return REPAIR_WORK[parsed.chapter] ?? null;
  if (parsed.family === "equipment") return parsed.chapter === 8 ? "unknown" : null;
  return null;
}

/** Null means the collection has no confirmed crew. Do not invent a headcount of 1. */
export function collectionCrewKey(code: string): CrewBenchmarkKey | null {
  const parsed = parseRateCipher(code);
  if (!parsed) return null;
  if (parsed.family === "building") return BUILDING_CREW[parsed.chapter] ?? null;
  if (parsed.family === "repair") return REPAIR_CREW[parsed.chapter] ?? null;
  if (parsed.family === "equipment") return EQUIPMENT_CREW[parsed.chapter] ?? null;
  return null;
}

export function isDrillingCipher(code: string): boolean {
  const parsed = parseRateCipher(code);
  return parsed?.family === "building" && parsed.chapter === 4;
}
