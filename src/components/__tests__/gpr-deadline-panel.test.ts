import { describe, expect, it } from "vitest";
import { stagesWithoutDuration } from "@/components/gpr-deadline-panel";

describe("stages without a counted duration", () => {
  it("uses one list for the collapsed heading count and the rows", () => {
    const stages = stagesWithoutDuration([
      { durationDays: 12, durationNote: "по выработке", durationBasis: "output" },
      { durationDays: null, durationNote: "Нет нормы выработки и нормативных часов для этой работы.", durationBasis: "unconfirmed" },
      { durationDays: 0, durationNote: "Нужна бригада.", durationBasis: "unconfirmed" },
      { durationDays: null, durationNote: "Число машин не задано.", durationBasis: "unconfirmed" },
    ]);
    expect(stages).toHaveLength(3);
    expect(`Этапы без нормы (${stages.length})`).toBe("Этапы без нормы (3)");
    expect(stages.map((stage) => stage.durationNote)).toEqual([
      "Нет нормы выработки и нормативных часов для этой работы.",
      "Нужна бригада.",
      "Число машин не задано.",
    ]);
  });
});
