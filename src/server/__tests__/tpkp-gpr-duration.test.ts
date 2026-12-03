import { beforeEach, describe, expect, it } from "vitest";
import { closeDb, ensureReady, mutateAppData, readAppData } from "@/server/db";
import {
  createManualProcurement,
  createProcurementSchedule,
  makeOfficialCalculationAndSchedule,
  recalculateGprSchedule,
  sendProcurementToCalculation,
  updateCalculation,
} from "@/server/repo";
import "./setup";

const DRILLING_HOURS = 2648.0544;

describe("p-tpkp GPR duration from estimate hours", () => {
  beforeEach(() => {
    closeDb();
    ensureReady();
  });

  it("gives Messoyakha drilling, ORCH demolition and piles a real 2×11 duration and rewrites zero dates", () => {
    makeOfficialCalculationAndSchedule("u-ruk", "p-tpkp");
    const schedule = readAppData().schedules.find((item) => item.procurementId === "p-tpkp");
    expect(schedule).toBeTruthy();
    const stages = schedule!.stages;
    expect(stages).toHaveLength(36);
    expect(schedule!.calendar).toMatchObject({
      weekendDays: [],
      hoursPerShift: 11,
      shiftsPerDay: 2,
    });

    const withDuration = stages.filter((stage) => (stage.durationDays ?? 0) > 0);
    const needsCrew = stages.filter((stage) => (stage.durationNote ?? "").includes("Нужна бригада"));
    expect(withDuration.length).toBeGreaterThan(0);
    expect(needsCrew.length).toBeGreaterThan(0);
    expect(withDuration.length + needsCrew.length).toBeLessThanOrEqual(stages.length);

    const drilling = stages.filter((stage) => /бурение скважин/iu.test(`${stage.sectionName ?? ""} ${stage.name}`));
    expect(drilling.length).toBeGreaterThanOrEqual(4);
    expect(drilling.every((stage) => (stage.durationDays ?? 0) >= 1)).toBe(true);
    expect(drilling.some((stage) => stage.start < stage.end)).toBe(true);
    const firstBore = drilling.find((stage) => /450 мм/.test(stage.name) && /п-12р/iu.test(stage.sectionName ?? ""));
    expect(firstBore?.crewSize).toBeGreaterThan(0);
    expect(firstBore?.durationDays).toBe(Math.ceil(DRILLING_HOURS / ((firstBore?.crewSize ?? 1) * 11 * 2)));
    expect(firstBore?.benchmarkSource).toMatch(/Нормативные часы сметы/);
    expect(firstBore?.durationShifts).toBe(2);

    const demolition = stages.filter((stage) => /демонтаж опорно-ригельной/iu.test(stage.sectionName ?? ""));
    expect(demolition.length).toBeGreaterThan(0);
    expect(demolition.every((stage) => (stage.durationDays ?? 0) >= 1 || (stage.durationNote ?? "").includes("Нужна бригада"))).toBe(true);

    const piles = stages.filter((stage) => /установка свай|оголовков свай/iu.test(stage.sectionName ?? ""));
    expect(piles.length).toBeGreaterThan(0);
    expect(piles.every((stage) => (stage.durationDays ?? 0) >= 1 || (stage.durationNote ?? "").includes("Нужна бригада") || stage.durationBasis === "unconfirmed")).toBe(true);
    // Another section is another front: piles are not chained after this bore.
    expect(piles.some((stage) => stage.start === firstBore?.start)).toBe(true);
    const installation = piles.filter((stage) => /установка свай/iu.test(stage.sectionName ?? "") && !/монтаж/iu.test(stage.name));
    expect(installation.length).toBeGreaterThan(0);
    const startsBySection = new Map<string, Set<string>>();
    for (const stage of installation) {
      const key = stage.sectionName ?? "";
      const starts = startsBySection.get(key) ?? new Set<string>();
      starts.add(stage.start);
      startsBySection.set(key, starts);
    }
    for (const starts of startsBySection.values()) expect(starts.size).toBe(1);

    const starts = new Set(withDuration.map((stage) => `${stage.start}..${stage.end}`));
    expect(starts.size).toBeGreaterThan(1);
    const today = new Date().toISOString().slice(0, 10);
    expect(withDuration.every((stage) => stage.start === today && stage.end === today)).toBe(false);

    const withoutNorm = stages.filter((stage) => stage.durationBasis === "unconfirmed");
    expect(withoutNorm.length).toBeGreaterThan(0);
    expect(withoutNorm.every((stage) => !((stage.durationDays ?? 0) > 0))).toBe(true);

    mutateAppData((data) => {
      const stored = data.schedules.find((item) => item.procurementId === "p-tpkp")!;
      stored.stages = stored.stages.map((stage) => ({
        ...stage,
        durationDays: 0,
        durationBasis: "unconfirmed",
        start: today,
        end: today,
      }));
      return data;
    });
    makeOfficialCalculationAndSchedule("u-ruk", "p-tpkp");
    const rebuilt = readAppData().schedules.find((item) => item.procurementId === "p-tpkp")!;
    const restored = rebuilt.stages.filter((stage) => (stage.durationDays ?? 0) > 0);
    expect(rebuilt.stages).toHaveLength(36);
    expect(restored.length).toBe(withDuration.length);
    expect(restored.length).toBeGreaterThan(0);
    expect(rebuilt.stages.some((stage) => /бурение скважин/iu.test(stage.name) && stage.start < stage.end)).toBe(true);
    expect(rebuilt.calendar).toMatchObject({ weekendDays: [], hoursPerShift: 11, shiftsPerDay: 2 });
  });

  it("keeps a one-day schedule and the real hour total when the button runs again", () => {
    const created = createManualProcurement("u-ruk", { title: "Один день", region: "Ямал" });
    sendProcurementToCalculation("u-ruk", created.id);
    const draft = readAppData().calculations.find((item) => item.procurementId === created.id && item.kind === "resource_draft")!;
    updateCalculation("u-ruk", draft.id, {
      positions: [
        { id: "w", code: "ФЕР-1", name: "Резка", unit: "рез", quantity: 1, rate: 0, isWorkItem: true, sourceSectionName: "Раздел 1", sourceWorkName: "Резка" },
        { id: "crew", code: "БР", name: "Бригада", unit: "чел", quantity: 12, rate: 0, resourceKind: "labor", sourceSectionName: "Раздел 1", sourceWorkName: "Резка" },
        { id: "h", code: "ЗТ", name: "Затраты труда рабочих", unit: "чел.-ч", quantity: 3.5, rate: 0, resourceKind: "labor", sourceSectionName: "Раздел 1", sourceWorkName: "Резка" },
      ],
    });
    createProcurementSchedule("u-ruk", created.id);
    const schedule = readAppData().schedules.find((item) => item.procurementId === created.id)!;
    expect(schedule.stages).toHaveLength(1);
    expect(schedule.stages[0]).toMatchObject({ durationDays: 1 });
    expect(schedule.stages[0]?.formulaVolume).toBeCloseTo(3.5, 5);
    expect(schedule.stages[0]?.start).toBe(schedule.stages[0]?.end);
    mutateAppData((data) => {
      const stored = data.schedules.find((item) => item.id === schedule.id)!;
      stored.stages[0] = { ...stored.stages[0]!, crewSize: 9 };
      return data;
    });
    createProcurementSchedule("u-ruk", created.id, { replaceUntagged: true });
    const kept = readAppData().schedules.find((item) => item.id === schedule.id)!;
    expect(kept.stages[0]?.crewSize).toBe(9);
    expect(kept.stages[0]?.formulaVolume).toBeCloseTo(3.5, 5);
    expect(kept.stages[0]?.durationDays).toBe(1);
  });

  it("recalculates an old GPR, keeps a typed crew and output, and does not touch the cost", () => {
    const created = createManualProcurement("u-ruk", { title: "Старый график", region: "Ямал" });
    sendProcurementToCalculation("u-ruk", created.id);
    const draft = readAppData().calculations.find((item) => item.procurementId === created.id && item.kind === "resource_draft")!;
    updateCalculation("u-ruk", draft.id, {
      positions: [
        { id: "w", code: "ФЕР-1", name: "Бурение скважин", unit: "м", quantity: 100, rate: 10, isWorkItem: true, sourceSectionName: "Раздел 1", sourceWorkName: "Бурение скважин" },
        { id: "h", code: "ЗТ", name: "Затраты труда рабочих", unit: "чел.-ч", quantity: 220, rate: 0, resourceKind: "labor", sourceSectionName: "Раздел 1", sourceWorkName: "Бурение скважин" },
      ],
    });
    createProcurementSchedule("u-ruk", created.id);
    const schedule = readAppData().schedules.find((item) => item.procurementId === created.id)!;
    const costBefore = readAppData().calculations.find((item) => item.id === draft.id)?.costSummary;
    mutateAppData((data) => {
      const stored = data.schedules.find((item) => item.id === schedule.id)!;
      delete stored.scheduleLogic;
      stored.stages[0] = {
        ...stored.stages[0]!,
        crewSize: 6,
        crewSizeManual: true,
        outputManual: true,
        dailyOutput: 50,
        resources: (stored.stages[0]!.resources ?? []).map((resource) => ({ ...resource, rate: 77 })),
      };
      return data;
    });
    recalculateGprSchedule("u-ruk", schedule.id);
    const after = readAppData();
    const next = after.schedules.find((item) => item.id === schedule.id)!;
    expect(next.scheduleLogic).toBe("sections-fs-crew");
    expect(next.stages[0]?.crewSize).toBe(6);
    expect(next.stages[0]?.dailyOutput).toBe(50);
    expect(next.stages[0]?.durationDays).toBe(Math.ceil(220 / (6 * 11 * 2)));

    const earth = createManualProcurement("u-ruk", { title: "Выработка не делится на бригаду", region: "Ямал" });
    sendProcurementToCalculation("u-ruk", earth.id);
    const earthDraft = readAppData().calculations.find((item) => item.procurementId === earth.id && item.kind === "resource_draft")!;
    updateCalculation("u-ruk", earthDraft.id, {
      positions: [
        { id: "e", code: "ФЕР-2", name: "Разработка грунта траншеи", unit: "м3", quantity: 1800, rate: 0, isWorkItem: true, sourceSectionName: "Земля", sourceWorkName: "Разработка грунта траншеи" },
      ],
    });
    createProcurementSchedule("u-ruk", earth.id);
    const earthSchedule = readAppData().schedules.find((item) => item.procurementId === earth.id)!;
    expect(earthSchedule.stages[0]?.durationDays).toBe(10);
    const earthAutoCrew = earthSchedule.stages[0]?.crewSize;
    mutateAppData((data) => {
      const stored = data.schedules.find((item) => item.id === earthSchedule.id)!;
      delete stored.scheduleLogic;
      stored.stages[0] = { ...stored.stages[0]!, crewSize: 9, dailyOutput: 90 };
      return data;
    });
    recalculateGprSchedule("u-ruk", earthSchedule.id);
    const earthAfter = readAppData().schedules.find((item) => item.id === earthSchedule.id)!;
    expect(earthAfter.stages[0]?.crewSize).toBe(earthAutoCrew);
    expect(earthAfter.stages[0]?.crewSizeManual).toBeFalsy();
    expect(earthAfter.stages[0]?.dailyOutput).toBe(90);
    expect(earthAfter.stages[0]?.durationDays).toBe(20);

    const generated = createManualProcurement("u-ruk", { title: "Справочная бригада не фиксируется", region: "Ямал" });
    sendProcurementToCalculation("u-ruk", generated.id);
    const generatedDraft = readAppData().calculations.find((item) => item.procurementId === generated.id && item.kind === "resource_draft")!;
    updateCalculation("u-ruk", generatedDraft.id, {
      positions: [
        { id: "w", code: "ФЕР-1", name: "Бурение скважин", unit: "м", quantity: 100, rate: 10, isWorkItem: true, sourceSectionName: "Раздел 1", sourceWorkName: "Бурение скважин" },
        { id: "h", code: "ЗТ", name: "Затраты труда рабочих", unit: "чел.-ч", quantity: 220, rate: 0, resourceKind: "labor", sourceSectionName: "Раздел 1", sourceWorkName: "Бурение скважин" },
      ],
    });
    createProcurementSchedule("u-ruk", generated.id);
    const generatedSchedule = readAppData().schedules.find((item) => item.procurementId === generated.id)!;
    const generatedCrew = generatedSchedule.stages[0]?.crewSize;
    const generatedDays = generatedSchedule.stages[0]?.durationDays;
    mutateAppData((data) => {
      const stored = data.schedules.find((item) => item.id === generatedSchedule.id)!;
      delete stored.scheduleLogic;
      return data;
    });
    recalculateGprSchedule("u-ruk", generatedSchedule.id);
    const generatedAfter = readAppData().schedules.find((item) => item.id === generatedSchedule.id)!;
    expect(generatedAfter.stages[0]?.crewSize).toBe(generatedCrew);
    expect(generatedAfter.stages[0]?.crewSizeManual).toBeFalsy();
    expect(generatedAfter.stages[0]?.outputManual).toBeFalsy();
    expect(generatedAfter.stages[0]?.durationDays).toBeCloseTo(generatedDays ?? 0, 2);
    expect(next.stages[0]?.resources?.some((resource) => resource.rate === 77)).toBe(true);
    expect(after.calculations.find((item) => item.id === draft.id)?.costSummary).toEqual(costBefore);
    expect(Number(next.stages[next.stages.length - 1]?.end.slice(0, 4))).toBeLessThan(2030);

    const empty = createManualProcurement("u-ruk", { title: "Только связь", region: "Ямал" });
    sendProcurementToCalculation("u-ruk", empty.id);
    createProcurementSchedule("u-ruk", empty.id);
    const bare = readAppData().schedules.find((item) => item.procurementId === empty.id)!;
    mutateAppData((data) => {
      const stored = data.schedules.find((item) => item.id === bare.id)!;
      delete stored.scheduleLogic;
      stored.stages = stored.stages.map((stage) => ({ ...stage, start: "2026-11-26", end: "2026-11-26" }));
      return data;
    });
    recalculateGprSchedule("u-ruk", bare.id);
    const moved = readAppData().schedules.find((item) => item.id === bare.id)!;
    const prep = moved.stages.find((stage) => stage.name.startsWith("Подготовка"))!;
    const work = moved.stages.find((stage) => stage.name.startsWith("Основные"))!;
    expect(work.dependsOn).toBe(prep.id);
    expect(work.start > prep.end).toBe(true);
  });

  it("does not let an old automatic crew of 2 rewrite a machine stage the note counted at 1", () => {
    const created = createManualProcurement("u-ruk", { title: "Траншея без парка", region: "Ямал" });
    sendProcurementToCalculation("u-ruk", created.id);
    const draft = readAppData().calculations.find((item) => item.procurementId === created.id && item.kind === "resource_draft")!;
    updateCalculation("u-ruk", draft.id, {
      positions: [
        {
          id: "trench",
          code: "ФЕР01-01-001",
          name: "Разработка грунта в траншеях с погрузкой в самосвалы",
          unit: "м3",
          quantity: 1000,
          rate: 0,
          isWorkItem: true,
          sourceSectionName: "Земляные",
          sourceWorkName: "Разработка грунта в траншеях с погрузкой в самосвалы",
          machineHours: 22600.43,
        },
      ],
    });
    createProcurementSchedule("u-ruk", created.id);
    const schedule = readAppData().schedules.find((item) => item.procurementId === created.id)!;
    const trench = schedule.stages.find((stage) => stage.name.includes("траншеях"))!;
    expect(trench.durationDays).toBeUndefined();
    expect(trench.durationNote).toMatch(/Для срока 30\/60\/90 сут\. нужно 35\/18\/12 машин/);
    mutateAppData((data) => {
      const stored = data.schedules.find((item) => item.id === schedule.id)!;
      delete stored.scheduleLogic;
      stored.stages = stored.stages.map((stage) => stage.id === trench.id ? { ...stage, crewSize: 2 } : stage);
      return data;
    });
    recalculateGprSchedule("u-ruk", schedule.id);
    const kept = readAppData().schedules.find((item) => item.id === schedule.id)!;
    const still = kept.stages.find((stage) => stage.name.includes("траншеях"))!;
    expect(still.durationDays ?? 0).toBe(0);
    expect(still.durationNote).toMatch(/Для срока 30\/60\/90 сут\. нужно 35\/18\/12 машин/);
    expect(still.durationNote).not.toMatch(/514/);
    mutateAppData((data) => {
      const stored = data.schedules.find((item) => item.id === schedule.id)!;
      delete stored.scheduleLogic;
      stored.stages = stored.stages.map((stage) => stage.id === still.id ? { ...stage, crewSize: 2, crewSizeManual: true } : stage);
      return data;
    });
    recalculateGprSchedule("u-ruk", schedule.id);
    const typed = readAppData().schedules.find((item) => item.id === schedule.id)!.stages.find((stage) => stage.name.includes("траншеях"))!;
    expect(typed.durationDays).toBe(514);
    expect(typed.mechanismCount).toBe(2);
    expect(typed.durationNote).toMatch(/\(2 × 11 ч × 2 смены\)\) = 514 дн\./);
  });

  it("does not turn an automatic crew into a manual one when the formula changes", () => {
    const created = createManualProcurement("u-ruk", { title: "Авто бригада", region: "Ямал" });
    sendProcurementToCalculation("u-ruk", created.id);
    const draft = readAppData().calculations.find((item) => item.procurementId === created.id && item.kind === "resource_draft")!;
    updateCalculation("u-ruk", draft.id, {
      positions: [
        { id: "w", code: "ФЕР-1", name: "Бурение скважин", unit: "м", quantity: 100, rate: 10, isWorkItem: true, sourceSectionName: "Раздел 1", sourceWorkName: "Бурение скважин" },
        { id: "h", code: "ЗТ", name: "Затраты труда рабочих", unit: "чел.-ч", quantity: 220, rate: 0, resourceKind: "labor", sourceSectionName: "Раздел 1", sourceWorkName: "Бурение скважин" },
      ],
    });
    createProcurementSchedule("u-ruk", created.id);
    const schedule = readAppData().schedules.find((item) => item.procurementId === created.id)!;
    const auto = schedule.stages[0]!;
    expect(auto.crewSizeManual).toBeFalsy();
    expect(auto.autoCrewSize).toBe(auto.crewSize);
    mutateAppData((data) => {
      const stored = data.schedules.find((item) => item.id === schedule.id)!;
      stored.stages[0] = { ...stored.stages[0]!, crewSize: (auto.crewSize ?? 0) + 3 };
      return data;
    });
    recalculateGprSchedule("u-ruk", schedule.id);
    const rebuilt = readAppData().schedules.find((item) => item.id === schedule.id)!.stages[0]!;
    expect(rebuilt.crewSize).toBe(auto.crewSize);
    expect(rebuilt.crewSizeManual).toBeFalsy();

    mutateAppData((data) => {
      const stored = data.schedules.find((item) => item.id === schedule.id)!;
      stored.stages[0] = { ...stored.stages[0]!, crewSize: 6, crewSizeManual: true };
      return data;
    });
    recalculateGprSchedule("u-ruk", schedule.id);
    const typed = readAppData().schedules.find((item) => item.id === schedule.id)!.stages[0]!;
    expect(typed.crewSize).toBe(6);
    expect(typed.crewSizeManual).toBe(true);
    expect(typed.durationDays).toBe(Math.ceil(220 / (6 * 11 * 2)));

    mutateAppData((data) => {
      const stored = data.schedules.find((item) => item.id === schedule.id)!;
      stored.stages[0] = { ...stored.stages[0]!, crewSize: 4, crewSizeManual: true, autoCrewSize: 4 };
      return data;
    });
    recalculateGprSchedule("u-ruk", schedule.id);
    const sameAsAuto = readAppData().schedules.find((item) => item.id === schedule.id)!.stages[0]!;
    expect(sameAsAuto.crewSize).toBe(auto.crewSize);
    expect(sameAsAuto.crewSizeManual).toBeFalsy();
  });
});
