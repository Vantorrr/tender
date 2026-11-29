import { describe, expect, it } from "vitest";
import { repositionByDependencies } from "@/lib/commercial-packages";

type Row = Parameters<typeof repositionByDependencies>[0][number];

function stage(id: string, durationDays: number, dependsOn?: string, start = "2026-12-01"): Row {
  return { id, start, end: start, durationDays, durationBasis: "output_shift", ...(dependsOn ? { dependsOn, dependencyType: "FS" as const } : {}) };
}

describe("repositionByDependencies", () => {
  it("keeps stages of one phase parallel and chains the next phase after the longest", () => {
    const out = repositionByDependencies([
      stage("a", 2),
      stage("b", 4, "a"),
      stage("c", 6, "a"),
      stage("d", 3, "c"),
    ], []);
    const by = Object.fromEntries(out.map((row) => [row.id, row]));
    expect(by.a).toMatchObject({ start: "2026-12-01", end: "2026-12-02" });
    expect(by.b.start).toBe("2026-12-03");
    expect(by.c.start).toBe("2026-12-03");
    expect(by.c.end).toBe("2026-12-08");
    expect(by.d.start).toBe("2026-12-09");
  });

  it("follows links, not array order", () => {
    const out = repositionByDependencies([stage("late", 2, "first"), stage("first", 3)], []);
    expect(out[1]).toMatchObject({ start: "2026-12-01", end: "2026-12-03" });
    expect(out[0].start).toBe("2026-12-04");
  });

  it("moves successors when a duration grows and respects weekends", () => {
    const rows = [stage("a", 6), stage("b", 1, "a")];
    const out = repositionByDependencies(rows, [0, 6]);
    expect(out[0].end).toBe("2026-12-08");
    expect(out[1].start).toBe("2026-12-09");
  });

  it("leaves stages without a duration basis alone and survives a cycle", () => {
    const plain: Row = { id: "p", start: "2026-12-05", end: "2026-12-06" };
    expect(repositionByDependencies([plain], [])[0]).toBe(plain);
    const out = repositionByDependencies([stage("x", 2, "y"), stage("y", 2, "x")], []);
    expect(out).toHaveLength(2);
  });
});
