import { describe, expect, it } from "vitest";
import { constructionPhaseInfo, workTypeHint } from "@/lib/commercial-packages";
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
    expect(frame.start).toBe(cushion.start);
    expect(fire.start).toBe(cushion.start);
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

  it("piles: pile works go after drilling, whatever case the word «свая» is in", () => {
    // The hole is mentioned, but the work is grouting a pile, not drilling.
    expect(constructionPhaseInfo("Заполнение раствором пустот между стенкой скважины и телом сваи").phase).toBe(3);
    expect(constructionPhaseInfo("Погружение сваи в лидерную скважину").phase).toBe(3);
    expect(constructionPhaseInfo("Устройство буронабивных свай").phase).toBe(3);
    // Drilling stays drilling, even when it names what the hole is for.
    expect(constructionPhaseInfo("Бурение скважин под сваи").phase).toBe(1);
    expect(constructionPhaseInfo("Бурение лидерных скважин").phase).toBe(1);
    // «сварка» is not «свая».
    expect(constructionPhaseInfo("Сварка стыков").phase).toBe(4);
  });

  it("conditions after the colon do not decide the work phase", () => {
    // «при шнековом бурении» is a condition; the section «Установка свай» decides.
    expect(constructionPhaseInfo(
      "Свободный спуск или подъем обсадных труб в трубах большего диаметра: при шнековом бурении",
      "Установка свай СП-1",
    )).toEqual({ phase: 3, source: "section" });
    // «с земли» is a condition; the work is a монтаж.
    expect(constructionPhaseInfo("Монтаж металлических конструкций: с земли").phase).toBe(4);
    // Without a section the conditions are still used rather than the default.
    expect(constructionPhaseInfo("Спуск обсадных труб: при шнековом бурении")).toEqual({ phase: 1, source: "name" });
  });

  it("pile package: drilling, then pile installation, then pile heads", () => {
    const stages = stagesOf([
      line("1", "Бурение скважин под опоры", "Бурение скважин диаметром 350 мм вращательным способом", "м", 240),
      line("2", "Установка свай СП-1", "Заполнение раствором пустот между стенкой скважины и телом сваи", "м3", 4),
      line("3", "Установка свай СП-1", "Свободный спуск обсадных труб в трубах большего диаметра: при шнековом бурении", "м", 240),
      line("4", "Приведение оголовков свай", "Сварка обсадных труб наружным диаметром: до 219 мм", "шт", 40),
    ]);
    const drilling = byName(stages, "Бурение скважин");
    const grout = byName(stages, "Заполнение раствором");
    const casing = byName(stages, "Свободный спуск");
    const heads = byName(stages, "Сварка обсадных");
    expect(grout.start).toBe(drilling.start);
    expect(casing.start).toBe(grout.start);
    expect(heads.start).toBe(drilling.start);
    expectHonestPlan(stages);
  });

  it("backfill follows excavation and a pressure test, even when the estimate lists it earlier", () => {
    const stages = stagesOf([
      line("b1", "Земляные", "Обратная засыпка траншеи", "м3", 400),
      line("b2", "Земляные", "Разработка грунта траншеи", "м3", 1800),
      line("b3", "Труба", "Укладка трубы", "м", 300),
      line("b4", "Труба", "Гидроиспытание трубопровода", "м", 300),
    ]);
    const fill = byName(stages, "Обратная засыпка");
    const cut = byName(stages, "Разработка");
    const pipe = byName(stages, "Укладка");
    const test = byName(stages, "Гидроиспытание");
    expect(fill.start > cut.end).toBe(true);
    expect(fill.dependsOn).toBe(cut.id);
    expect(test.start > pipe.end).toBe(true);
    expect(fill.dependsOn).not.toBe(test.id);
    expect(fill.dependencyType).toBe("FS");
    expect(workTypeHint("Монтаж металлических конструкций: с земли")).toBe("install");
    expect(workTypeHint("Бурение скважин под сваи")).toBe("drilling");
    expect(workTypeHint("Устройство буронабивных свай")).toBe("piles");
  });

  it("formwork is installed before concrete on a building estimate", () => {
    const stages = stagesOf([
      line("f1", "Каркас", "Бетонирование плиты перекрытия", "м3", 40),
      line("f2", "Каркас", "Монтаж опалубки плиты", "м2", 200),
      line("f3", "Каркас", "Армирование плиты", "т", 6),
    ]);
    const pour = byName(stages, "Бетонирование");
    const form = byName(stages, "опалубки");
    expect(pour.start > form.end).toBe(true);
    expect(pour.dependencyType).toBe("FS");
    expectHonestPlan(stages);
  });
});
