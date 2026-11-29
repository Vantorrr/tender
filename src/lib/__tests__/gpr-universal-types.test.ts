import { describe, expect, it } from "vitest";
import { constructionPhaseInfo } from "@/lib/commercial-packages";
import { buildStagesFromEstimatePositions } from "@/lib/estimate-stages";
import type { GprStage } from "@/lib/types";

const OPTIONS = { weekendDays: [], shiftsPerDay: 2, hoursPerShift: 11, lookups: [] };
const NOW = "2026-12-01T00:00:00.000Z";

function line(id: string, section: string, name: string, unit: string, quantity: number) {
  return {
    id, code: id, name, unit, quantity, rate: 0, isWorkItem: true,
    sourceSectionName: section, sourceWorkName: name,
  };
}

function stagesOf(rows: Array<ReturnType<typeof line>>): GprStage[] {
  return buildStagesFromEstimatePositions(rows, NOW, null, OPTIONS);
}

function byName(stages: GprStage[], part: string): GprStage {
  const stage = stages.find((item) => item.name.includes(part));
  expect(stage).toBeDefined();
  return stage!;
}

function expectHonestPlan(stages: GprStage[]) {
  for (const stage of stages) {
    if (stage.durationBasis === "unconfirmed") {
      expect(stage.durationDays).toBeUndefined();
      expect((stage.durationNote ?? "").length).toBeGreaterThan(10);
    }
  }
}

describe("GPR from different kinds of estimates", () => {
  it("road: earth works, base, asphalt and landscaping go in technological order", () => {
    const stages = stagesOf([
      line("r1", "Дорога", "Разработка грунта в корыте", "м3", 3600),
      line("r2", "Дорога", "Устройство щебеночного основания", "м3", 2400),
      line("r3", "Дорога", "Устройство асфальтобетонного покрытия", "м2", 9000),
      line("r4", "Дорога", "Благоустройство обочин", "м2", 1200),
    ]);
    const earth = byName(stages, "корыте");
    const base = byName(stages, "основания");
    const asphalt = byName(stages, "асфальтобетон");
    const finish = byName(stages, "Благоустройство");
    expect(earth.durationDays).toBe(20);
    expect(base.start > earth.end).toBe(true);
    expect(asphalt.start > base.end).toBe(true);
    expect(finish.start > asphalt.end).toBe(true);
    expect(base.dependencyType).toBe("FS");
    expect(asphalt.durationBasis).toBe("unconfirmed");
    expectHonestPlan(stages);
  });

  it("pipeline: trench, pipe laying, welding and pressure test", () => {
    const stages = stagesOf([
      line("p1", "Трубопровод", "Разработка траншеи", "м3", 5400),
      line("p2", "Трубопровод", "Монтаж трубопровода", "м", 1200),
      line("p3", "Трубопровод", "Сварка стыков", "стык", 400),
      line("p4", "Трубопровод", "Опрессовка трубопровода", "м", 1200),
    ]);
    const trench = byName(stages, "траншеи");
    const pipe = byName(stages, "Монтаж трубопровода");
    expect(pipe.start > trench.end).toBe(true);
    expect(pipe.durationBasis).toBe("site_daily");
    expect(pipe.durationDays).toBe(10);
    expect(new Set(stages.map((stage) => stage.start)).size).toBeGreaterThan(2);
    expectHonestPlan(stages);
  });

  it("concrete: foundation first, then reinforcement and finishing, with no norm marked", () => {
    const stages = stagesOf([
      line("c1", "Фундаменты", "Устройство монолитного фундамента", "м3", 80),
      line("c2", "Фундаменты", "Армирование плиты", "т", 12),
      line("c3", "Сдача", "Приёмка и сдача объекта", "компл", 1),
    ]);
    const foundation = byName(stages, "фундамента");
    const rebar = byName(stages, "Армирование");
    expect(foundation.durationDays).toBe(10);
    expect(rebar.durationBasis).toBe("unconfirmed");
    expect(rebar.durationNote).toBeDefined();
    expectHonestPlan(stages);
  });

  it("steel frame: monitoring of a work with no output norm is flagged, not left blank", () => {
    const stages = stagesOf([
      line("s1", "Основание", "Устройство подушки из песка", "м3", 600),
      line("s2", "Каркас", "Монтаж металлоконструкций каркаса", "т", 140),
      line("s3", "Отделка", "Огнезащитная обработка", "м2", 3000),
    ]);
    const cushion = byName(stages, "подушки");
    const frame = byName(stages, "металлоконструкций");
    const fire = byName(stages, "Огнезащитная");
    expect(frame.start > cushion.end).toBe(true);
    expect(fire.start > frame.end).toBe(true);
    expect(frame.durationBasis).toBe("unconfirmed");
    expect(frame.durationNote).toContain("Нет нормы выработки");
    expectHonestPlan(stages);
  });

  it("cable route and site works: an unknown name is flagged for a human check", () => {
    const stages = stagesOf([
      line("k1", "Кабель", "Прокладка кабеля в траншее", "м", 1200),
      line("k2", "Площадка", "Устройство площадки склада", "м2", 500),
    ]);
    const cable = byName(stages, "кабеля");
    const site = byName(stages, "площадки");
    expect(cable.phaseNote).toBeUndefined();
    expect(site.phaseNote).toContain("Порядок работ не определён");
    expectHonestPlan(stages);
  });

  it("a section name does not drag a later work into the preparation phase", () => {
    expect(constructionPhaseInfo("Монтаж оборудования", "Подготовительные работы")).toEqual({ phase: 4, source: "name" });
    expect(constructionPhaseInfo("Прочие работы", "Подготовительные работы")).toEqual({ phase: 0, source: "section" });
    expect(constructionPhaseInfo("Прочие работы", "")).toEqual({ phase: 3, source: "default" });
    expect(constructionPhaseInfo("Демонтаж старых опор").phase).toBe(0);
  });
});
