import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  GPR_DURATION_FROM_OUTPUT,
  MAX_SCHEDULE_DAYS,
  applyLeverToStored,
  deadlineView,
  durationDaysFromOutput,
  durationFromStored,
  endAfterWorkingDays,
  formulaAfterVolumeChange,
  gesnHoursHint,
  matchSiteWorkKind,
  placeByDuration,
  placeStagePhases,
  ASSUMED_MACHINE_FLEET_MAX_SHIFTS,
  crewDurationQuote,
  machinesForTargetDays,
  gprUncrewedSummary,
  gprUnparkedMachinesSummary,
  manualDraftRowsNote,
  planCommercialStage,
  shiftsForDeadline,
  stageTracksVolumeRow,
  volumeStatusLabel,
  type ShiftOutputCandidate,
} from "@/lib/commercial-packages";
import { buildStagesFromEstimatePositions } from "@/lib/estimate-stages";
import { directoryCrew } from "@/lib/crew-benchmarks";
import { hoursOnPositions } from "@/lib/estimate-norm-hours";
import type { CalcPosition } from "@/lib/types";

const excavator: ShiftOutputCandidate = {
  catalog: "output",
  workName: "Разработка грунта экскаватором в отвал",
  unit: "1000 м3",
  outputPerShift11h: 10,
  mechanism: "Экскаватор Komatsu 220",
  soilName: "Песок",
  material: null,
  size: null,
  source: "Нормы выработки земля/дороги, смена 11 ч, Экскаватор Komatsu 220",
};

describe("commercial package duration", () => {
  it("divides volume by an 11-hour shift, two shifts and the mechanisms, and does not slice the TZ", () => {
    expect(durationDaysFromOutput({ volume: 200, outputPerShift11h: 10, shiftsPerDay: 2, mechanisms: 1 })).toBe(10);
    expect(durationDaysFromOutput({ volume: 200, outputPerShift11h: 10, shiftsPerDay: 1, mechanisms: 1 })).toBe(20);
    expect(endAfterWorkingDays("2026-12-01", 10, [])).toBe("2026-12-10");
    const positions: CalcPosition[] = [
      {
        id: "work",
        code: "ФЕР-1",
        name: "Разработка грунта экскаватором в отвал, Экскаватор Komatsu 220",
        unit: "1000 м3",
        quantity: 200,
        rate: 0,
        isWorkItem: true,
        sourceSectionName: "Земляные работы",
        sourceWorkName: "Разработка грунта экскаватором в отвал, Экскаватор Komatsu 220",
      },
      {
        id: "gesn",
        code: "ГЭСН 01-01-001",
        name: "Машинист",
        unit: "маш.-ч",
        quantity: 88,
        rate: 0,
        rateMissing: true,
        resourceKind: "equipment",
        sourceSectionName: "Земляные работы",
        sourceWorkName: "Разработка грунта экскаватором в отвал, Экскаватор Komatsu 220",
      },
      {
        id: "other",
        code: "ФЕР-2",
        name: "Штукатурка стен",
        unit: "м2",
        quantity: 50,
        rate: 0,
        isWorkItem: true,
        sourceSectionName: "Отделка",
        sourceWorkName: "Штукатурка стен",
      },
    ];
    const deadline = { start: "2026-12-01", end: "2026-12-30" };
    const stages = buildStagesFromEstimatePositions(positions, "2026-12-01T00:00:00.000Z", deadline, {
      weekendDays: [],
      shiftsPerDay: 2,
      lookups: [excavator],
    });
    const earth = stages.find((stage) => stage.name.includes("отвал"))!;
    const plaster = stages.find((stage) => stage.name.includes("Штукатурка"))!;
    expect(earth.durationBasis).toBe("output_shift");
    expect(earth.durationDays).toBe(10);
    expect(earth.durationShifts).toBe(2);
    expect(earth.start).toBe("2026-12-01");
    expect(earth.end).toBe("2026-12-10");
    expect(earth.gesnHoursHint).toBe(88);
    expect(earth.end).not.toBe("2026-12-15");
    expect(inclusive(earth.start, earth.end)).not.toBe(88);
    expect(inclusive(earth.start, earth.end)).not.toBe(Math.round(88 / 11));
    expect(plaster.durationBasis).toBe("unconfirmed");
    expect(plaster.durationDays).toBeUndefined();
    expect(plaster.start).toBe(plaster.end);
    expect(plaster.end).not.toBe(deadline.end);
    expect(GPR_DURATION_FROM_OUTPUT).toMatch(/не делится поровну/);
    const view = deadlineView({ stages, deadline, shiftsPerDay: 2 });
    expect(view.incomplete).toBe(true);
    expect(view.pathDays).toBe(10);
    expect(view.message).toMatch(/дата расчёта/);
    expect(view.message).toMatch(/мес\./);
    expect(view.message).toMatch(/документации/);
    expect(view.overrunDays).toBe(0);
  });

  it("staffs ОРЧ, pipe and drilling from file 4 and names the source", () => {
    const file = JSON.parse(fs.readFileSync(path.join(process.cwd(), "fixtures/client-norms/04-foto-rabochego-dnya-i-potrebnost-uchastkov.json"), "utf8")) as {
      dailyNormsAndCrewBenchmarks: {
        orchMountedPerDay_fromTimeStudy: number;
        pipeline: { fourWeldersMetersPerDay: number; note: string };
      };
    };
    expect(file.dailyNormsAndCrewBenchmarks.orchMountedPerDay_fromTimeStudy).toBe(4);
    expect(file.dailyNormsAndCrewBenchmarks.pipeline.fourWeldersMetersPerDay).toBe(120);
    const seeded = JSON.parse(fs.readFileSync(path.join(process.cwd(), "fixtures/client-norms/04-foto-rabochego-dnya-i-potrebnost-uchastkov.json"), "utf8")) as {
      crewBenchmarks: { drilling: Array<{ role: string; count: number; kind: string }> };
    };
    expect(seeded.crewBenchmarks.drilling).toEqual(directoryCrew("drilling"));
    expect(Math.max(...directoryCrew("drilling").filter((line) => line.kind === "labor").map((line) => line.count))).toBe(2);
    expect(matchSiteWorkKind("Монтаж трубы")).toBe("pipe");
    expect(matchSiteWorkKind("Бурение скважин")).toBe("drilling");
    expect(matchSiteWorkKind("Монтаж ОРЧ")).toBe("orch");
    expect(matchSiteWorkKind("Штукатурка стен")).toBeNull();

    const pipe = planCommercialStage({
      workName: "Монтаж трубы",
      unit: "м",
      volume: 240,
      shiftsPerDay: 2,
      lookups: [],
      gesnHoursHint: null,
    });
    expect(pipe.durationBasis).toBe("site_daily");
    expect(pipe.durationDays).toBe(2);
    expect(pipe.benchmarkSource).toContain("120 м");
    expect(pipe.benchmarkSource).toContain("0-68");
    expect(pipe.benchmarkCrew.find((line) => line.role.startsWith("Сварщики"))).toMatchObject({ count: 4, kind: "labor" });
    expect(pipe.benchmarkCrew.find((line) => line.role === "Трубоукладчик")).toMatchObject({ count: 1, kind: "equipment" });
    expect(pipe.note).toMatch(/не умножается/i);

    const drilling = planCommercialStage({
      workName: "Бурение скважин",
      unit: "шт",
      volume: 100,
      shiftsPerDay: 2,
      lookups: [],
      gesnHoursHint: 40,
    });
    expect(drilling.durationBasis).toBe("unconfirmed");
    expect(drilling.durationDays).toBeNull();
    expect(drilling.benchmarkSource).toContain("88-127");
    expect(drilling.benchmarkCrew.some((line) => line.role === "Экскаватор")).toBe(true);
    expect(drilling.gesnHoursHint).toBe(40);

    const orch = planCommercialStage({
      workName: "Монтаж ОРЧ",
      unit: "шт",
      volume: 8,
      shiftsPerDay: 2,
      lookups: [],
      gesnHoursHint: null,
    });
    expect(orch.durationDays).toBe(2);
    expect(orch.benchmarkSource).toContain("4 смонтированных ОРЧ");
    expect(orch.benchmarkCrew.find((line) => line.role.startsWith("Монтажники"))?.count).toBe(12);
  });

  it("offers another shift only below two and another mechanism when the path overruns the TZ", () => {
    const stage = {
      start: "2026-12-01",
      end: "2026-12-10",
      durationBasis: "output_shift" as const,
      durationDays: 10,
      formulaVolume: 100,
      outputPerShift11h: 10,
      statedLinks: 1,
      statedShifts: 1,
      mechanismCount: 1,
      durationShifts: 1,
      gesnHoursHint: 88,
    };
    const overrun = deadlineView({
      stages: [stage],
      deadline: { start: "2026-12-01", end: "2026-12-05" },
      shiftsPerDay: 1,
    });
    expect(overrun.overrunDays).toBe(5);
    expect(overrun.shiftAvailable).toBe(true);
    expect(overrun.mechanismAvailable).toBe(true);
    expect(overrun.message).toMatch(/Дольше на 5/);
    const shifted = applyLeverToStored(stage, "shift");
    expect(shifted.durationShifts).toBe(2);
    expect(shifted.durationDays).toBe(5);
    expect(shifted.gesnHoursHint).toBe(88);
    const placed = placeByDuration("2026-12-01", [], [shifted.durationDays ?? null]);
    expect(placed[0]).toEqual({ start: "2026-12-01", end: "2026-12-05" });
    const fitted = deadlineView({
      stages: [{ ...stage, ...shifted, ...placed[0] }],
      deadline: { start: "2026-12-01", end: "2026-12-05" },
      shiftsPerDay: 2,
    });
    expect(fitted.overrunDays).toBe(0);
    expect(fitted.shiftAvailable).toBe(false);
    const withMachine = applyLeverToStored({ ...stage, durationShifts: 2, durationDays: 5 }, "mechanism");
    expect(withMachine.mechanismCount).toBe(2);
    expect(withMachine.durationDays).toBe(2.5);
  });

  it("rejects a stage measured in millions of days without walking them", () => {
    expect(endAfterWorkingDays("2026-12-01", 10, [])).toBe("2026-12-10");
    expect(endAfterWorkingDays("2026-12-01", 10, [0, 6])).toBe("2026-12-14");
    expect(endAfterWorkingDays("2026-12-01", MAX_SCHEDULE_DAYS, []).startsWith("20")).toBe(true);
    expect(() => endAfterWorkingDays("2026-12-01", MAX_SCHEDULE_DAYS + 1, [])).toThrow(/слишком большой/);
    expect(() => endAfterWorkingDays("2026-12-01", 1e15, [])).toThrow(/слишком большой/);
    expect(() => endAfterWorkingDays("2026-12-01", 2, [0, 1, 2, 3, 4, 5, 6])).toThrow(/рабочих дней/);
  });

  it("does not offer another shift when the stages already use two", () => {
    const stage = {
      start: "2026-12-01",
      end: "2026-12-10",
      durationBasis: "output_shift" as const,
      durationDays: 10,
      durationShifts: 2,
    };
    expect(shiftsForDeadline([stage], undefined)).toBe(2);
    expect(shiftsForDeadline([stage], 1)).toBe(2);
    expect(shiftsForDeadline([], undefined)).toBe(2);
    expect(shiftsForDeadline([], 1)).toBe(1);
    const view = deadlineView({
      stages: [stage],
      deadline: { start: "2026-12-01", end: "2026-12-05" },
      shiftsPerDay: 1,
    });
    expect(view.overrunDays).toBe(5);
    expect(view.shiftAvailable).toBe(false);
    expect(view.mechanismAvailable).toBe(true);
  });

  it("keeps a VOR edit inside its section and restores duration after zero", () => {
    const norm = {
      durationBasis: "output_shift" as const,
      outputPerShift11h: 1,
      statedLinks: 1,
      statedShifts: 1,
      mechanismCount: 1,
      durationShifts: 2,
      formulaVolume: 10,
      planVolume: 10,
      formulaPerPhysical: 1,
    };
    expect(stageTracksVolumeRow(
      { name: "Земля", workName: "Земля", sectionName: "Раздел 2", volumeRowIds: ["vor-b"], volumeSource: "vor" },
      { id: "vor-a", name: "Земля", sourceSectionName: "Раздел 1" },
    )).toBe(false);
    expect(stageTracksVolumeRow(
      { name: "Земля", workName: "Земля", sectionName: "Раздел 1", volumeSource: "estimate" },
      { id: "vor-a", name: "Земля", sourceSectionName: "Раздел 1" },
    )).toBe(false);
    expect(stageTracksVolumeRow(
      { name: "Земля", workName: "Земля", sectionName: "Раздел 1", volumeRowIds: ["vor-a"], volumeSource: "vor" },
      { id: "vor-a", name: "Земля", sourceSectionName: "Раздел 1" },
    )).toBe(true);
    expect(formulaAfterVolumeChange(norm, 0)).toMatchObject({ formulaVolume: 0, durationDays: 0, formulaPerPhysical: 1, planVolume: 0 });
    expect(formulaAfterVolumeChange({ ...norm, formulaVolume: 0, planVolume: 0, formulaPerPhysical: 1 }, 20)).toMatchObject({
      formulaVolume: 20,
      durationDays: 10,
      planVolume: 20,
    });
  });

  it("turns estimate labor hours into days on a 2×11 calendar and does not slice the TZ", () => {
    const drilling = planCommercialStage({
      workName: "Бурение скважин диаметром 450 мм",
      unit: "м",
      volume: 716,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      normHours: 2648.0544,
      lookups: [],
      gesnHoursHint: 40,
    });
    expect(drilling.durationDays).toBeNull();
    expect(drilling.note).toMatch(/установок/);
    expect(drilling.note).toMatch(/парк задаёт ПТО/);
    expect(drilling.note).toMatch(/не входит/);
    const overridden = planCommercialStage({
      workName: "Бурение скважин диаметром 450 мм",
      unit: "м",
      volume: 716,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      normHours: 2648.0544,
      crewSize: 4,
      lookups: [],
      gesnHoursHint: 40,
    });
    expect(overridden.durationDays).toBe(Math.ceil(2648.0544 / (4 * 22)));
    expect(overridden.mechanismCount).toBe(4);

    const short = planCommercialStage({
      workName: "Заполнение раствором пустот между стенкой скважины и телом сваи",
      unit: "м3",
      volume: 1.53,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      normHours: 3.519,
      lookups: [],
      gesnHoursHint: null,
    });
    expect(short.durationDays).toBeNull();
    expect(short.formulaVolume).toBeCloseTo(3.519, 5);
    expect(short.durationBasis).toBe("unconfirmed");
    expect(short.note).toMatch(/Нужна бригада/);
    const withCrew = planCommercialStage({
      workName: "Заполнение раствором пустот между стенкой скважины и телом сваи",
      unit: "м3",
      volume: 1.53,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      normHours: 3.519,
      crewSize: 1,
      lookups: [],
      gesnHoursHint: null,
    });
    expect(withCrew.durationDays).toBe(1);
    expect(withCrew.durationBasis).toBe("output_shift");
    const withMachine = applyLeverToStored({ ...withCrew, start: "2026-12-01", end: "2026-12-01" }, "mechanism");
    expect(withMachine.formulaVolume).toBeCloseTo(3.519, 5);
    expect(withMachine.durationDays).toBe(1);
    const doubled = formulaAfterVolumeChange({ ...withCrew, planVolume: 1.53, formulaPerPhysical: 3.519 / 1.53 }, 3.06);
    expect(doubled.formulaVolume).toBeCloseTo(7.038, 5);
    expect(doubled.durationDays).toBe(1);
    expect(hoursOnPositions([
      { name: "Бригада", unit: "чел", quantity: 12 },
      { name: "Затраты труда рабочих", unit: "чел.-ч", quantity: 4 },
    ])).toBe(4);

    const untouched = planCommercialStage({
      workName: "Бурение скважин",
      unit: "шт",
      volume: 100,
      shiftsPerDay: 2,
      lookups: [],
      gesnHoursHint: 40,
    });
    expect(untouched.durationDays).toBeNull();
    expect(untouched.durationBasis).toBe("unconfirmed");

    const catalogWins = planCommercialStage({
      workName: "Разработка грунта экскаватором в отвал, Экскаватор Komatsu 220",
      unit: "1000 м3",
      volume: 200,
      shiftsPerDay: 2,
      normHours: 88,
      lookups: [excavator],
      gesnHoursHint: 88,
    });
    expect(catalogWins.durationDays).toBe(10);
    expect(catalogWins.benchmarkSource).not.toMatch(/Нормативные часы/);

    const pipe = planCommercialStage({
      workName: "Монтаж трубы",
      unit: "м",
      volume: 240,
      shiftsPerDay: 2,
      normHours: 999,
      lookups: [],
      gesnHoursHint: null,
    });
    expect(pipe.durationDays).toBe(2);
    expect(pipe.durationBasis).toBe("site_daily");

    const deadline = { start: "2026-12-01", end: "2026-12-30" };
    const stages = buildStagesFromEstimatePositions([
      {
        id: "drill",
        code: "ФЕР05-01-055-05",
        name: "Бурение скважин диаметром 450 мм",
        unit: "м",
        quantity: 716,
        rate: 0,
        isWorkItem: true,
        sourceSectionName: "Раздел 1. Бурение скважин",
        sourceWorkName: "Бурение скважин диаметром 450 мм",
      },
      {
        id: "idle",
        code: "ФЕР-9",
        name: "Погрузка",
        unit: "т",
        quantity: 1,
        rate: 0,
        isWorkItem: true,
        sourceSectionName: "Раздел 9. Погрузка без нормы",
        sourceWorkName: "Погрузка",
      },
    ], "2026-11-26T00:00:00.000Z", deadline, {
      weekendDays: [],
      shiftsPerDay: 2,
      hoursPerShift: 11,
      lookups: [],
      normHours: [{
        sectionName: "Раздел 1. Бурение скважин",
        workName: "Бурение скважин диаметром 450 мм",
        laborHours: 2648.0544,
        machineHours: 0,
      }],
    });
    const bore = stages.find((stage) => stage.name.includes("Бурение"))!;
    const idle = stages.find((stage) => stage.name === "Погрузка")!;
    expect(bore.durationDays).toBeUndefined();
    expect(bore.durationNote).toMatch(/установок/);
    expect(bore.durationNote).toMatch(/не входит/);
    expect(bore.start).toBe("2026-12-01");
    expect(bore.end).not.toBe(deadline.end);
    expect(idle.durationBasis).toBe("unconfirmed");
    expect(idle.durationDays).toBeUndefined();
    expect(idle.start).toBe(idle.end);
    expect(idle.end).not.toBe(deadline.end);
  });

  it("marks a directory crew as an assumption and leaves an unknown trade without one", () => {
    const concrete = planCommercialStage({
      workName: "Бетонирование фундаментной плиты",
      unit: "м3",
      volume: 40,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      customerHours: { labor: 100, machine: 40 },
      lookups: [],
      gesnHoursHint: null,
    });
    expect(concrete.durationDays).toBe(Math.ceil(100 / (4 * 11 * 2)));
    expect(concrete.note).toMatch(/Типовая бригада, допущение, подтвердить ПТО/);
    expect(concrete.note).toMatch(/Производительность не пересчитана/);
    expect(concrete.note).toMatch(/ЗТм к чел.-ч не прибавлены/);
    expect(concrete.benchmarkCrew.find((line) => line.role === "Бетонщики")?.count).toBe(4);
    const earth = planCommercialStage({
      workName: "Разработка грунта экскаватором",
      unit: "м3",
      volume: 100,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      customerHours: { labor: 318.91, machine: 20 },
      lookups: [],
      gesnHoursHint: null,
    });
    expect(earth.durationDays).toBe(Math.ceil(318.91 / (2 * 11 * 2)));
    expect(earth.mechanismCount).toBe(2);
    expect(durationFromStored(earth)).toBe(earth.durationDays);
    const unknown = planCommercialStage({
      workName: "Огнезащитная обработка",
      unit: "м2",
      volume: 10,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      customerHours: { labor: 80, machine: 0 },
      lookups: [],
      gesnHoursHint: null,
    });
    expect(unknown.durationDays).toBeNull();
    expect(unknown.note).toMatch(/Нужна бригада/);
    expect(unknown.note).toMatch(/не входит/);
    const insulation = planCommercialStage({
      workName: "Теплоизоляция покрытия",
      unit: "м2",
      volume: 20,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      customerHours: { labor: 90, machine: 0 },
      lookups: [],
      gesnHoursHint: null,
    });
    expect(insulation.durationDays).toBe(Math.ceil(90 / (4 * 11 * 2)));
    expect(insulation.benchmarkCrew.find((line) => line.role === "Изолировщики")?.count).toBe(4);
    expect(insulation.note).toMatch(/Типовая бригада, допущение, подтвердить ПТО/);
    const operatorOnly = planCommercialStage({
      workName: "Работа экскаватора",
      workCode: "ФЕР01-01-001",
      unit: "маш.-ч",
      volume: 10,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      customerHours: { labor: 0, machine: 0, operator: 44 },
      lookups: [],
      gesnHoursHint: null,
    });
    const shortQuote = crewDurationQuote(44, 1, 11, 2, "маш.-ч");
    expect(operatorOnly.durationDays).toBe(shortQuote.days);
    expect(operatorOnly.mechanismCount).toBe(1);
    expect(operatorOnly.note).toContain(shortQuote.note);
    expect(operatorOnly.note).toMatch(/Число машин 1, допущение, подтвердить ПТО/);
    expect(operatorOnly.benchmarkCrew).toEqual([]);
    const trenchHours = 22600.43;
    const stated = planCommercialStage({
      workName: "Разработка грунта в траншеях с погрузкой в самосвалы",
      unit: "м3",
      volume: 1000,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      machineCount: 2,
      customerHours: { labor: 0, machine: trenchHours, operator: 0 },
      lookups: [],
      gesnHoursHint: null,
    });
    const statedQuote = crewDurationQuote(trenchHours, 2, 11, 2, "маш.-ч");
    expect(statedQuote.days).toBe(514);
    expect(stated.durationDays).toBe(statedQuote.days);
    expect(stated.mechanismCount).toBe(2);
    expect(stated.note).toContain(statedQuote.note);
    expect(stated.note).not.toMatch(/\(1 ×/);
    const assumed = planCommercialStage({
      workName: "Разработка грунта в траншеях с погрузкой в самосвалы",
      unit: "м3",
      volume: 1000,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      customerHours: { labor: 0, machine: trenchHours, operator: 0 },
      lookups: [],
      gesnHoursHint: null,
    });
    expect(assumed.durationDays).toBeNull();
    expect(assumed.mechanismCount).toBeNull();
    expect(machinesForTargetDays(trenchHours, 11, 2, 30)).toBe(35);
    expect(machinesForTargetDays(trenchHours, 11, 2, 60)).toBe(18);
    expect(machinesForTargetDays(trenchHours, 11, 2, 90)).toBe(12);
    expect(assumed.note).toMatch(/Для срока 30\/60\/90 сут\. нужно 35\/18\/12 машин/);
    expect(assumed.note).toMatch(/парк задаёт ПТО/);
    expect(assumed.note).toMatch(/Графа ЭМ суммирует все машины позиции/);
    expect(assumed.note).toMatch(/не входит/);
    expect(assumed.note).not.toMatch(/Оценка при 1 машине/);
    expect(gprUnparkedMachinesSummary([{ durationNote: assumed.note, durationDays: null, formulaVolume: trenchHours }])).toMatch(/1 этап, 22\s?600,43 маш\.-ч/);
    expect(gprUnparkedMachinesSummary([{ durationNote: assumed.note, durationDays: null, formulaVolume: trenchHours }])).toMatch(/машинные этапы не учтены/);
    const limitHours = ASSUMED_MACHINE_FLEET_MAX_SHIFTS * 11;
    const onLimit = planCommercialStage({
      workName: "Работа экскаватора",
      unit: "маш.-ч",
      volume: 1,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      customerHours: { labor: 0, machine: limitHours, operator: 0 },
      lookups: [],
      gesnHoursHint: null,
    });
    expect(onLimit.durationDays).toBe(crewDurationQuote(limitHours, 1, 11, 2, "маш.-ч").days);
    const overLimit = planCommercialStage({
      workName: "Работа экскаватора",
      unit: "маш.-ч",
      volume: 1,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      customerHours: { labor: 0, machine: limitHours + 11, operator: 0 },
      lookups: [],
      gesnHoursHint: null,
    });
    expect(overLimit.durationDays).toBeNull();
    const ugly = planCommercialStage({
      workName: "Теплоизоляция покрытия",
      unit: "м2",
      volume: 20,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      customerHours: { labor: 176.48000000000002, machine: 0 },
      lookups: [],
      gesnHoursHint: null,
    });
    expect(ugly.note).toMatch(/176\.48 чел\.-ч/);
    expect(ugly.note).not.toMatch(/0000002/);
    expect(gprUncrewedSummary([{ durationNote: unknown.note, durationDays: null, laborHours: 80 }])).toMatch(/1 этап, 80 чел\.-ч/);
    const finishing = planCommercialStage({
      workName: "Прочие работы",
      workCode: "ФЕР15-01-001",
      unit: "м2",
      volume: 10,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      customerHours: { labor: 44, machine: 0 },
      lookups: [],
      gesnHoursHint: null,
    });
    expect(finishing.durationDays).toBe(Math.ceil(44 / (4 * 11 * 2)));
    expect(finishing.benchmarkCrew.find((line) => line.role === "Отделочники")?.count).toBe(4);
    const demolition = planCommercialStage({
      workName: "Демонтаж покрытия",
      unit: "м2",
      volume: 10,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      customerHours: { labor: 44, machine: 0 },
      lookups: [],
      gesnHoursHint: null,
    });
    expect(demolition.benchmarkCrew.find((line) => line.role === "Демонтажники")?.count).toBe(4);
    const pipeRemoval = planCommercialStage({
      workName: "Демонтаж трубопровода",
      unit: "м",
      volume: 10,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      customerHours: { labor: 220, machine: 0 },
      lookups: [],
      gesnHoursHint: null,
    });
    expect(pipeRemoval.durationDays).toBe(Math.ceil(220 / (10 * 11 * 2)));
    expect(manualDraftRowsNote([{ code: "LAB-1" }, { code: "LAB-2" }, { code: "ФЕР01" }])).toMatch(/LAB-1 и LAB-2/);
    expect(manualDraftRowsNote([{ code: "ФЕР01" }])).toBeNull();
    const hours = { labor: 88, machine: 0 };
    const cable = planCommercialStage({
      workName: "Прокладка кабеля в траншее",
      unit: "м",
      volume: 100,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      customerHours: hours,
      lookups: [],
      gesnHoursHint: null,
    });
    expect(cable.benchmarkCrew.find((line) => line.role.includes("Электро"))?.count).toBe(4);
    expect(cable.durationDays).toBe(Math.ceil(88 / (4 * 11 * 2)));
    const ground = planCommercialStage({
      workName: "Монтаж заземления",
      unit: "шт",
      volume: 10,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      customerHours: hours,
      lookups: [],
      gesnHoursHint: null,
    });
    expect(ground.benchmarkCrew.some((line) => line.role.includes("Электро"))).toBe(true);
    const foundation = planCommercialStage({
      workName: "Устройство фундамента",
      unit: "м3",
      volume: 20,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      customerHours: hours,
      lookups: [],
      gesnHoursHint: null,
    });
    expect(foundation.benchmarkCrew.find((line) => line.role === "Монтажники")?.count).toBe(4);
    const base = planCommercialStage({
      workName: "Устройство щебеночного основания",
      unit: "м3",
      volume: 50,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      customerHours: hours,
      lookups: [],
      gesnHoursHint: null,
    });
    expect(base.benchmarkCrew.some((line) => line.role === "Экскаватор")).toBe(true);
  });

  it("keeps a volume row unconfirmed until someone confirms it", () => {
    expect(volumeStatusLabel(undefined)).toBe("не подтверждено");
    expect(volumeStatusLabel("unconfirmed")).toBe("не подтверждено");
    expect(volumeStatusLabel("confirmed")).toBe("подтверждено");
    expect(gesnHoursHint([{ quantity: 88, unit: "чел.-ч", quantityBasis: "total_hours" }])).toBe(88);
    expect(gesnHoursHint([{ quantity: 10, unit: "м3", quantityBasis: "material_qty" }])).toBeNull();
  });

  it("gives a large earth, cable and grounding package a duration, a crew and a phase order", () => {
    const line = (id: string, section: string, name: string, unit: string, quantity: number) => ({
      id, code: id, name, unit, quantity, rate: 0, isWorkItem: true,
      sourceSectionName: section, sourceWorkName: name,
    });
    const stages = buildStagesFromEstimatePositions([
      line("earth-a", "Земляные работы", "Разработка грунта траншеи А", "м3", 1800),
      line("earth-b", "Буровые работы", "Бурение скважин участка Б", "м", 480),
      line("base", "Основание", "Устройство щебеночного основания", "м3", 1200),
      line("cable", "Сети", "Прокладка кабеля в траншее", "м", 600),
      line("ground", "Электрика", "Монтаж заземления", "шт", 60),
    ], "2026-12-01T00:00:00.000Z", null, { weekendDays: [], shiftsPerDay: 2, hoursPerShift: 11, lookups: [] });
    const earth = stages.find((stage) => stage.name.startsWith("Разработка"))!;
    const bore = stages.find((stage) => stage.name.includes("Бурение"))!;
    const base = stages.find((stage) => stage.name.includes("щебеноч"))!;
    const cable = stages.find((stage) => stage.name.includes("кабел"))!;
    const ground = stages.find((stage) => stage.name.includes("заземл"))!;
    expect(earth.durationDays).toBe(10);
    expect(bore.durationDays).toBe(20);
    expect(bore.start).toBe(earth.start);
    expect(base.start).toBe(earth.start);
    expect(cable.durationDays).toBe(10);
    expect(cable.start).toBe(earth.start);
    expect(ground.start).toBe(earth.start);
    expect(base.dependsOn).toBeUndefined();
    expect(cable.dependencyType).toBeUndefined();
    expect(earth.benchmarkCrew?.some((crew) => crew.kind === "equipment")).toBe(true);
    expect(cable.benchmarkCrew?.some((crew) => crew.role.includes("Электро"))).toBe(true);
    expect(earth.resources ?? []).toHaveLength(0);
    expect(cable.resources ?? []).toHaveLength(0);
    expect(new Set(stages.map((stage) => stage.start)).size).toBe(1);
    const idle = placeStagePhases("2026-12-01", [], [
      { phase: 1, durationDays: 10 },
      { phase: 2, durationDays: null },
      { phase: 3, durationDays: 5 },
    ]);
    // A phase with no duration holds one marker day: the order and the links survive.
    expect(idle[1]?.start).toBe("2026-12-11");
    expect(idle[2]?.start).toBe("2026-12-12");
    expect(idle[2]?.dependsOn).toBe(1);
    expect(idle[1]?.dependsOn).toBe(0);
  });

  it("assigns only the named link crews and leaves the other trades without one", () => {
    const hours = { labor: 66, machine: 0 };
    const stage = (workName: string) => planCommercialStage({
      workName,
      unit: "шт",
      volume: 1,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      customerHours: hours,
      lookups: [],
      gesnHoursHint: null,
    });
    const cases: Array<[string, number, RegExp]> = [
      ["Разборка опор из шпальных клеток (1 шпала - 0,125 м3)", 2, /Е25-1/],
      ["Очистка участка от мусора", 1, /Е20-1-255/],
      ["Обеспыливание поверхности", 3, /Е8-1-15/],
      ["Огрунтовка металлических поверхностей за один раз: грунтовкой ЭП-057", 3, /Е8-1-15/],
      ["Конструкция сварная", 4, /Е5-1-6/],
      ["Полка-кронштейн из угловой стали", 3, /Е5-1-18/],
      ["Установка выносных кронштейнов на: опорах", 3, /Е5-1-18/],
      ["Устройство водосбросных сооружений с проезжей части: из продольных лотков", 3, /Е4-1-20/],
      ["Устройство стен подвалов и подпорных стен железобетонных высотой: до 3 м", 2, /Низкая уверенность/],
      ["Установка полиэтиленовых электросварных муфт диаметром: 400 мм", 2, /Е9-2-7/],
      ["Подвеска проводов ВЛ 6-10 кВ в населенной местности сечением: свыше 35", 3, /ТК I-4-10/],
    ];
    for (const [name, heads, source] of cases) {
      const planned = stage(name);
      expect(planned.durationDays, name).toBe(Math.ceil(66 / (heads * 11 * 2)));
      expect(planned.benchmarkCrew.some((line) => line.kind === "labor" && line.count === heads), name).toBe(true);
      expect(planned.note, name).toMatch(source);
      expect(planned.note, name).toMatch(/Допущение, подтвердить ПТО/);
    }
    expect(stage("Разборка опор из шпальных клеток (1 шпала - 0,125 м3)").note).toMatch(/состав звена, не всей бригады/);
    expect(stage("Подвеска проводов ВЛ 6-10 кВ в населенной местности сечением: свыше 35").note).not.toMatch(/состав звена/);
    for (const name of [
      "Уплотнение грунта пневматическими трамбовками, группа грунтов: 3, 4",
      "Уплотнение грунта трамбовками",
      "Работа на отвале",
      "Вывоз мусора",
      "Установка баков",
      "Сверление отверстий под анкеры",
      "Разъединители 10 кВ",
      "Высокопрочные болты",
      "Силикатизация грунтов",
      "Асфальтобетон с добавкой 27-07",
      "Гаражи, контейнерные здания",
    ]) {
      expect(stage(name).durationDays, name).toBeNull();
      expect(stage(name).note, name).toMatch(/Нужна бригада/);
    }
    expect(stage("Бетонирование монолитной плиты").benchmarkCrew.find((line) => line.role === "Бетонщики")?.count).toBe(4);
    expect(stage("Устройство монолитного фундамента").benchmarkCrew.find((line) => line.role === "Монтажники")?.count).toBe(4);
    expect(stage("Разработка грунта экскаватором").benchmarkCrew.find((line) => line.role === "Машинист экскаватора")?.count).toBe(2);
    expect(stage("Монтаж полиэтиленового трубопровода").benchmarkCrew.find((line) => line.role === "Монтажники")?.count).toBe(10);
    expect(stage("Сварка стыков металлоконструкций").benchmarkCrew.find((line) => line.role === "Сварщики")?.count).toBe(2);
    expect(stage("Демонтаж металлических конструкций").benchmarkCrew.find((line) => line.role === "Демонтажники")?.count).toBe(4);
    const bore = planCommercialStage({
      workName: "Бурение скважин диаметром 450 мм",
      unit: "м",
      volume: 716,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      customerHours: { labor: 2648.0544, machine: 0 },
      lookups: [],
      gesnHoursHint: null,
    });
    expect(bore.durationDays).toBeNull();
    expect(bore.note).toMatch(/Для срока 30\/60\/90 сут\. нужно/);
    expect(bore.note).toMatch(/установок/);
    const normOnly = (workName: string) => planCommercialStage({
      workName,
      unit: "м3",
      volume: 10,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      normHours: 66,
      lookups: [],
      gesnHoursHint: null,
    });
    expect(normOnly("Бетонирование монолитной плиты").note).toMatch(/Нужна бригада/);
    expect(normOnly("Устройство монолитного фундамента").note).toMatch(/Нужна бригада/);
    expect(normOnly("Сварка стыков металлоконструкций").note).toMatch(/Нужна бригада/);
    expect(normOnly("Демонтаж металлических конструкций").note).toMatch(/Нужна бригада/);
    expect(normOnly("Конструкция сварная").durationDays).toBe(Math.ceil(66 / (4 * 11 * 2)));
    expect(normOnly("Конструкция сварная").note).toMatch(/Е5-1-6/);
    const withCode = (workName: string, workCode: string) => planCommercialStage({
      workName,
      workCode,
      unit: "м3",
      volume: 10,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      customerHours: { labor: 66, machine: 0 },
      lookups: [],
      gesnHoursHint: null,
    });
    const tamper = withCode("Уплотнение грунта пневматическими трамбовками, группа грунтов: 3, 4", "ФЕР01-02-001");
    expect(tamper.durationDays).toBeNull();
    expect(tamper.note).toMatch(/Нужна бригада/);
    expect(tamper.benchmarkCrew.some((line) => line.role.includes("экскаватор"))).toBe(false);
    const spoil = withCode("Работа на отвале", "ФЕР01-01-001");
    expect(spoil.durationDays).toBeNull();
    expect(spoil.note).toMatch(/Нужна бригада/);
    expect(withCode("Разработка грунта экскаватором в отвал", "ФЕР01-01-001").benchmarkCrew.find((line) => line.role === "Машинист экскаватора")?.count).toBe(2);
    const cleanup = withCode("Очистка участка от мусора", "ФЕР01-01-001");
    expect(cleanup.durationDays).toBe(Math.ceil(66 / (1 * 11 * 2)));
    expect(cleanup.note).toMatch(/Е20-1-255/);
    const walls = withCode("Устройство стен подвалов и подпорных стен железобетонных высотой: до 3 м", "ФЕР06-01-001");
    expect(walls.durationDays).toBe(Math.ceil(66 / (2 * 11 * 2)));
    expect(walls.note).toMatch(/Е4-1-49/);
    expect(walls.benchmarkCrew.some((line) => line.role === "Бетонщики")).toBe(false);
    const welded = withCode("Конструкция сварная", "ГЭСНм08-03-001");
    expect(welded.durationDays).toBe(Math.ceil(66 / (4 * 11 * 2)));
    expect(welded.note).toMatch(/Е5-1-6/);
    expect(welded.benchmarkCrew.some((line) => line.role.includes("Электро"))).toBe(false);
    const slab = withCode("Устройство монолитного перекрытия", "ФЕР06-01-001");
    expect(slab.durationDays).toBe(Math.ceil(66 / (4 * 11 * 2)));
    expect(slab.benchmarkCrew.find((line) => line.role === "Бетонщики")?.count).toBe(4);
    expect(slab.note).not.toMatch(/Е4-1-49/);
    const monolithWall = withCode("Устройство монолитных стен", "ФЕР06-01-001");
    expect(monolithWall.durationDays).toBe(Math.ceil(66 / (2 * 11 * 2)));
    expect(monolithWall.note).toMatch(/Е4-1-49/);
    for (const [name, code] of [
      ["Монтаж трансформаторов", "ГЭСНм08-01-001"],
      ["Монтаж электрооборудования", "ГЭСНр67-01-001"],
    ] as const) {
      const planned = withCode(name, code);
      expect(planned.benchmarkCrew.find((line) => line.role === "Электромонтажники")?.count, name).toBe(4);
      expect(planned.benchmarkCrew.some((line) => line.role === "Монтажники"), name).toBe(false);
    }
    for (const [name, code] of [
      ["Сверление отверстий в железобетоне под анкеры", "ФЕР46-01-001"],
      ["Разъединители 10 кВ", "ГЭСНм08-01-001"],
      ["Гаражи, контейнерные здания", "ФЕР46-02-001"],
    ] as const) {
      const planned = withCode(name, code);
      expect(planned.durationDays, name).toBeNull();
      expect(planned.note, name).toMatch(/Нужна бригада/);
    }
    expect(withCode("Работа без узнаваемого названия", "ФЕР15-01-001").benchmarkCrew.find((line) => line.role === "Отделочники")?.count).toBe(4);
    expect(withCode("Работа без узнаваемого названия", "ГЭСН26-01-001").benchmarkCrew.find((line) => line.role === "Изолировщики")?.count).toBe(4);
  });
});

function inclusive(start: string, end: string): number {
  return Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86400000) + 1;
}
