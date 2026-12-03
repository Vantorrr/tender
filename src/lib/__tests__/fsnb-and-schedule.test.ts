import { describe, expect, it } from "vitest";
import { planCommercialStage } from "@/lib/commercial-packages";
import { buildStagesFromEstimatePositions, deadlineDateFromText, scheduleDurationReading } from "@/lib/estimate-stages";
import { collectionCrewKey, parseRateCipher } from "@/lib/fsnb-collections";

describe("rate cipher and schedule text", () => {
  it("reads any normative prefix and only assigns a confirmed crew", () => {
    expect(parseRateCipher("ТЕР06-01-001")).toEqual({ family: "building", chapter: 6 });
    expect(parseRateCipher("ГЭСН01-01-001")).toEqual({ family: "building", chapter: 1 });
    expect(parseRateCipher("ФирЕР26-01-001")).toEqual({ family: "building", chapter: 26 });
    expect(parseRateCipher("ГЭСНм08-03-001")).toEqual({ family: "equipment", chapter: 8 });
    expect(parseRateCipher("ГЭСНр62-01-001")).toEqual({ family: "repair", chapter: 62 });
    expect(parseRateCipher("ГЭСНп01-01-001")).toEqual({ family: "commissioning", chapter: 1 });
    expect(parseRateCipher("ФСНБ01-02-003")).toEqual({ family: "building", chapter: 1 });
    expect(collectionCrewKey("ТЕР06-01-001")).toBe("concrete");
    expect(collectionCrewKey("ГЭСНм08-03-001")).toBe("cable");
    expect(collectionCrewKey("ГЭСН04-01-001")).toBeNull();
    expect(collectionCrewKey("ГЭСНп01-01-001")).toBeNull();
    const byCipher = planCommercialStage({
      workName: "Работа без узнаваемого названия",
      workCode: "ТЕР06-01-001",
      unit: "м3",
      volume: 10,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      customerHours: { labor: 88, machine: 0 },
      lookups: [],
      gesnHoursHint: null,
    });
    expect(byCipher.benchmarkCrew.find((line) => line.role === "Бетонщики")?.count).toBe(4);
    expect(byCipher.durationDays).toBe(Math.ceil(88 / (4 * 11 * 2)));
    const noCrew = planCommercialStage({
      workName: "Работа без узнаваемого названия",
      workCode: "ГЭСН03-01-001",
      unit: "м3",
      volume: 10,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      customerHours: { labor: 40, machine: 0 },
      lookups: [],
      gesnHoursHint: null,
    });
    expect(noCrew.durationDays).toBeNull();
    expect(noCrew.note).toMatch(/Нужна бригада/);
  });

  it("reads a separate labor row into the crew directory", () => {
    const stages = buildStagesFromEstimatePositions([
      { id: "w", code: "ЕР-1", name: "Окраска фасада", unit: "м2", quantity: 10, rate: 1, isWorkItem: true, sourceSectionName: "Отделка", sourceWorkName: "Окраска фасада" },
      { id: "h", code: "ЗТ", name: "ЗТ", unit: "чел.-ч", quantity: 66, rate: 0, resourceKind: "labor", sourceSectionName: "Отделка", sourceWorkName: "Окраска фасада" },
    ], "2026-12-03T00:00:00.000Z", null, { weekendDays: [], shiftsPerDay: 2, hoursPerShift: 11, lookups: [] });
    expect(stages[0]?.durationDays).toBe(Math.ceil(66 / (3 * 11 * 2)));
    expect(stages[0]?.durationNote).toMatch(/Е8-1-15/);
  });

  it("keeps drilling out of the schedule and asks for rigs", () => {
    const planned = planCommercialStage({
      workName: "Бурение скважин",
      workCode: "ГЭСН04-01-001",
      unit: "м",
      volume: 100,
      shiftsPerDay: 2,
      hoursPerShift: 11,
      customerHours: { labor: 484, machine: 0 },
      lookups: [],
      gesnHoursHint: null,
    });
    expect(planned.durationDays).toBeNull();
    expect(planned.note).toMatch(/Для срока 30\/60\/90 сут\. нужно/);
    expect(planned.note).toMatch(/установок/);
    expect(planned.note).toMatch(/не входит/);
  });

  it("reads the contract phrases and labels the conversion", () => {
    expect(scheduleDurationReading("Выполнить в течение 120 (ста двадцати) календарных дней.")).toEqual({
      calendarDays: 120,
      method: "120 календарных дней, как в тексте.",
    });
    expect(scheduleDurationReading("Срок выполнения работ — 90 рабочих дней.")).toEqual({
      calendarDays: 126,
      method: "90 рабочих дней пересчитаны в 126 календарных: × 7/5, пятидневная неделя.",
    });
    expect(scheduleDurationReading("5 месяцев с даты подписания.")).toMatchObject({ calendarDays: 150 });
    expect(scheduleDurationReading("5 месяцев с даты подписания договора.")).toMatchObject({ calendarDays: 150 });
    expect(scheduleDurationReading("5 месяцев с даты подписания.")?.method).toMatch(/30 дней/);
    expect(deadlineDateFromText("Срок работ до 15.10.2027.")).toBe("2027-10-15");
    expect(deadlineDateFromText("Срок работ с 01.03.2027 до 15.10.2027.")).toBe("2027-10-15");
    expect(deadlineDateFromText("Окончание не позднее 30 ноября 2027 г.")).toBe("2027-11-30");
    expect(deadlineDateFromText("Срок подачи заявки не позднее 15 ноября 2026 г.")).toBeNull();
    expect(deadlineDateFromText("Срок подачи заявок до 01.11.2026. Срок работ до 15.10.2027.")).toBe("2027-10-15");
    expect(deadlineDateFromText("Срок работ до 15.10.2027. Срок подачи заявок не позднее 01.11.2026.")).toBe("2027-10-15");
    expect(scheduleDurationReading("Оплата в течение 60 календарных дней после приемки.")).toBeNull();
    expect(scheduleDurationReading("Заявки рассматриваются в течение 10 календарных дней. Срок выполнения работ составляет 90 календарных дней.")?.calendarDays).toBe(90);
    expect(scheduleDurationReading("Договор действует 12 месяцев с даты подписания. Срок выполнения работ — 90 календарных дней.")?.calendarDays).toBe(90);
  });
});
