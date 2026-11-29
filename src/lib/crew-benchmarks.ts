import seed from "@/lib/crew-benchmarks.json";

export type CrewBenchmarkKey = keyof typeof seed;

export interface DirectoryCrewLine {
  role: string;
  count: number;
  kind: "labor" | "equipment";
}

/** Crew from the file-4 directory seed. A saved stage crewSize overrides this count. */
export function directoryCrew(key: CrewBenchmarkKey): DirectoryCrewLine[] {
  return seed[key].map((line) => ({
    role: line.role,
    count: line.count,
    kind: line.kind === "equipment" ? "equipment" : "labor",
  }));
}
