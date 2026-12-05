import { beforeEach, describe, expect, it } from "vitest";
import { PATCH as patchGpr } from "@/app/api/gpr/route";
import { PATCH as patchRaschety } from "@/app/api/raschety/route";
import { aggregateLaborHours } from "@/lib/work-core";
import { createSession } from "@/server/auth";
import { closeDb, ensureReady, mutateAppData, readAppData } from "@/server/db";
import { createManualProcurement, createProcurementSchedule, sendProcurementToCalculation } from "@/server/repo";
import "./setup";

/**
 * Anonymized copy of a customer sheet: 226 works.
 * Same ciphers, multiplier units and quantities. Names and sections are neutral.
 * rate 0 with rateMissing false and costRole customer_source, as the draft stores works.
 */
const WORKS: Array<[string, string, number]> = [
  ["09-03-002-05", "1т", 3.7], ["09-03-002-12", "1т", 2.3], ["09-05-002-02", "10 т", 0.23],
  ["09-03-002-12", "1т", 0.61], ["09-05-002-02", "10 т", 0.061], ["09-03-015-01", "1т", 4.77],
  ["09-05-002-04", "10 т", 0.477], ["09-03-002-12", "1т", 1.3], ["09-05-002-02", "10 т", 0.13],
  ["09-02-002-03", "1т", 8.4], ["09-02-002-03", "1т", 0.7], ["09-03-014-01", "1т", 0.87],
  ["09-05-002-01", "10 т", 0.087], ["09-03-014-01", "1т", 0.1], ["09-05-002-01", "10 т", 0.01],
  ["09-03-014-01", "1т", 0.51], ["09-05-002-01", "10 т", 0.051], ["09-04-006-01", "1т", 1.94],
  ["09-04-006-01", "1т", 0.35], ["09-04-006-01", "1т", 0.79], ["09-03-014-01", "1т", 0.33],
  ["09-05-002-01", "10 т", 0.033], ["09-03-014-01", "1т", 0.15], ["09-05-002-01", "10 т", 0.015],
  ["09-03-014-01", "1т", 0.26], ["09-05-002-01", "10 т", 0.026], ["09-04-317-01", "100 м2", 1.4984],
  ["09-05-306-01", "1т", 0.42], ["09-04-011-01", "1т", 0.86], ["09-03-030-01", "1т", 5.72],
  ["09-03-029-01", "1т", 0.62], ["09-04-006-01", "1т", 0.48], ["09-03-015-01", "1т", 1.02],
  ["09-05-002-04", "10 т", 0.102], ["09-04-006-01", "1т", 0.13], ["09-03-015-01", "1т", 0.13],
  ["09-05-002-04", "10 т", 0.013], ["09-05-306-03", "1т", 0.3095], ["09-03-039-05", "1т", 0.18],
  ["09-02-002-03", "1т", 0.1], ["13-03-002-11", "100 м2", 13.5073], ["01-01-013-02", "1000 м3", 0.2284],
  ["01-02-057-03", "100 м3", 1.352], ["01-01-013-02", "1000 м3", 0.1352], ["07-05-030-11", "100 шт", 0.04],
  ["08-01-002-02", "1 м3", 160.7], ["06-01-001-01", "100 м3", 0.159], ["06-01-001-16", "100 м3", 1.049],
  ["06-01-015-03", "1т", 0.174], ["06-01-013-01", "100 м2", 0.027], ["06-01-013-02", "100 м2", 0.027],
  ["06-01-001-01", "100 м3", 0.0044], ["06-01-001-16", "100 м3", 0.0075], ["09-05-306-04", "1т", 0.01434],
  ["13-03-002-11", "100 м2", 0.0037], ["06-01-015-08", "1т", 0.046], ["06-01-015-08", "1т", 0.06456],
  ["06-01-015-08", "1т", 0.02278], ["06-01-015-08", "1т", 0.0177], ["06-01-015-07", "1т", 0.0042],
  ["06-01-015-08", "1т", 0.04656], ["13-03-002-11", "100 м2", 0.0481], ["11-01-004-09", "100 м2", 0.027],
  ["08-01-008-03", "100 м2", 0.027], ["53-20-01", "100 м3", 0.1782], ["08-02-007-01", "1т", 0.14392],
  ["53-20-01", "100 м3", 0.0575], ["08-02-007-01", "1т", 0.10724], ["11-01-004-06", "100 м2", 0.2325],
  ["11-01-011-01", "100 м2", 0.2325], ["11-01-011-05", "100 м2", 0.2325], ["11-01-011-06", "100 м2", 0.2325],
  ["11-01-011-01", "100 м2", 0.2325], ["11-01-004-06", "100 м2", 0.2325], ["06-01-015-10", "1т", 0.07161],
  ["11-01-015-01", "100 м2", 0.2325], ["11-01-015-02", "100 м2", 0.2325], ["11-01-401-01", "100 м2", 0.2325],
  ["62-42-02", "100 м2", 0.9483], ["15-02-016-03", "100 м2", 0.9483], ["26-01-164-02", "100 м2", 0.0942],
  ["26-01-164-02", "100 м2", 0.1828], ["26-01-301-01", "1 м3", 4.994], ["10-04-020-02", "100 м2", 0.2125],
  ["15-01-057-01", "100 м2", 0.2125], ["15-04-006-03", "100 м2", 0.9483], ["15-06-010-03", "100 м2", 0.9483],
  ["15-04-006-03", "100 м2", 0.9483], ["15-06-001-05", "100 м2", 0.9483], ["15-04-007-01", "100 м2", 0.9483],
  ["62-42-02", "100 м2", 0.2325], ["61-26-01", "100 м2", 0.2325], ["15-04-006-01", "100 м2", 0.2325],
  ["26-01-162-02", "100 м2", 0.0163], ["15-04-007-02", "100 м2", 0.2325], ["11-01-004-06", "100 м2", 0.9902],
  ["11-01-011-05", "100 м2", 0.0125], ["11-01-011-06", "100 м2", 0.0125], ["11-01-011-05", "100 м2", 0.9777],
  ["11-01-011-06", "100 м2", 0.9777], ["11-01-011-01", "100 м2", 0.9777], ["06-01-015-10", "1т", 0.00385],
  ["11-01-011-01", "100 м2", 0.0125], ["11-01-011-02", "100 м2", 0.0125], ["11-01-004-06", "100 м2", 0.9902],
  ["06-01-015-10", "1т", 0.30498], ["11-01-015-01", "100 м2", 0.9902], ["11-01-015-02", "100 м2", 0.9902],
  ["11-01-401-01", "100 м2", 0.9902], ["11-01-011-03", "100 м2", 0.004], ["11-01-011-04", "100 м2", 0.004],
  ["11-01-004-05", "100 м2", 0.0175], ["06-01-015-10", "1т", 0.00539], ["11-01-011-01", "100 м2", 0.0175],
  ["11-01-011-02", "100 м2", 0.0175], ["11-01-004-05", "100 м2", 0.0175], ["11-01-011-01", "100 м2", 0.004],
  ["11-01-027-06", "100 м2", 0.0175], ["06-01-001-19", "100 м3", 0.003], ["09-05-306-01", "1т", 0.00901],
  ["09-05-306-01", "1т", 0.01085], ["09-05-306-04", "1т", 0.00251], ["20-02-017-07", "1 шт", 1],
  ["13-03-002-11", "100 м2", 0.0116], ["11-01-004-05", "100 м2", 0.0061], ["06-01-015-10", "1т", 0.00188],
  ["11-01-011-01", "100 м2", 0.0061], ["11-01-011-02", "100 м2", 0.0061], ["11-01-011-01", "100 м2", 0.0061],
  ["11-01-004-06", "100 м2", 0.0061], ["11-01-027-06", "100 м2", 0.0061], ["62-42-02", "100 м2", 0.771],
  ["26-01-302-01", "100 м2", 0.3368], ["15-01-160-03", "100 м2", 0.2719], ["15-01-057-01", "100 м2", 0.2719],
  ["15-06-010-03", "100 м2", 0.2223], ["15-04-006-03", "100 м2", 0.2223], ["15-06-001-05", "100 м2", 0.2223],
  ["15-04-007-01", "100 м2", 0.2223], ["15-01-019-05", "100 м2", 0.2758], ["10-01-047-04", "100 м2", 0.0199],
  ["10-01-047-01", "100 м2", 0.0246], ["09-04-013-01", "1 м2", 1.99], ["20-02-017-05", "1 шт", 1],
  ["53-11-01", "100 м", 0.035], ["07-01-044-03", "1т", 0.00572], ["07-01-044-03", "1т", 0.00368],
  ["13-03-002-11", "100 м2", 0.0165], ["09-05-306-04", "1т", 0.0274], ["09-05-306-04", "1т", 0.00875],
  ["13-03-002-11", "100 м2", 0.002], ["09-04-317-01", "100 м2", 0.0342], ["12-01-004-09", "100 м", 0.057],
  ["12-01-017-01", "100 м2", 0.0179], ["12-01-017-02", "100 м2", 0.0179], ["09-05-306-01", "1т", 0.00596],
  ["09-04-317-02", "100 м2", 0.061], ["46-07-122-01", "м", 0.1793], ["26-01-301-01", "1 м3", 26.75],
  ["26-01-055-02", "100 м2", 7.2674], ["10-01-012-08", "100 м2", 0.0776], ["15-01-057-01", "100 м2", 1.3372],
  ["09-05-306-01", "1т", 0.0101], ["09-04-317-02", "100 м2", 0.0524], ["09-04-317-01", "100 м2", 0.0478],
  ["53-11-01", "100 м", 0.1293], ["12-01-002-10", "100 м2", 0.0323], ["09-05-306-04", "1т", 0.01375],
  ["09-04-317-02", "100 м2", 0.0603], ["09-05-306-01", "1т", 0.04742], ["12-01-002-10", "100 м2", 0.1294],
  ["12-01-002-10", "100 м2", 0.1507], ["26-01-055-02", "100 м2", 0.1736], ["26-01-039-01", "1 м3", 0.5],
  ["09-05-306-01", "1т", 0.15795], ["46-07-122-01", "м", 0.2512], ["46-07-122-03", "м", 0.1256],
  ["12-01-004-09", "100 м", 0.1256], ["09-04-317-01", "100 м2", 0.0358], ["46-07-122-01", "м", 0.1256],
  ["12-01-002-10", "100 м2", 0.0314], ["12-01-002-10", "100 м2", 0.0502], ["26-01-039-01", "1 м3", 38.44],
  ["26-01-055-02", "100 м2", 3.4399], ["10-01-022-08", "100 м2", 0.0865], ["15-01-057-02", "100 м2", 1.4928],
  ["09-04-317-01", "100 м2", 0.0407], ["09-05-306-04", "1т", 0.0862], ["26-01-055-02", "100 м2", 0.1423],
  ["26-01-301-01", "1 м3", 0.742], ["12-01-004-09", "100 м", 0.096], ["09-04-317-01", "100 м2", 0.0252],
  ["46-07-122-01", "м", 0.048], ["26-01-055-02", "100 м2", 0.0764], ["26-01-301-01", "1 м3", 1.88],
  ["61-28-01", "100 м2", 0.0777], ["15-02-001-01", "100 м2", 0.0777], ["09-05-306-01", "1т", 0.16277],
  ["12-01-002-10", "100 м2", 0.1361], ["12-01-002-10", "100 м2", 0.1166], ["12-01-004-09", "100 м", 0.1296],
  ["09-04-317-01", "100 м2", 0.0447], ["26-01-055-02", "100 м2", 0.1426], ["26-01-301-01", "1 м3", 0.77],
  ["09-05-306-04", "1т", 0.01326], ["09-04-317-01", "100 м2", 0.07], ["09-04-317-02", "100 м2", 0.0829],
  ["26-01-055-02", "100 м2", 0.1542], ["26-01-301-01", "1 м3", 0.52], ["46-07-122-01", "м", 0.1296],
  ["12-01-016-02", "100 м2", 0.2642], ["12-01-114-10", "100 м2", 0.2642], ["12-01-017-01", "100 м2", 0.2642],
  ["12-01-017-02", "100 м2", 0.2642], ["12-01-002-09", "100 м2", 0.2642], ["12-01-016-02", "100 м2", 1.2017],
  ["12-01-002-09", "100 м2", 1.2017], ["12-01-016-02", "100 м2", 0.3476], ["12-01-002-09", "100 м2", 0.3476],
  ["12-01-013-05", "100 м2", 0.3476], ["11-01-004-09", "100 м2", 0.0437], ["08-01-008-03", "100 м2", 0.0437],
  ["08-02-007-01", "1т", 0.02157], ["53-20-04", "100 м3", 0.02671], ["08-02-007-01", "1т", 0.0127],
  ["09-05-306-04", "1т", 0.00492],
];

const SECTION = "Демонтаж покрытий";
const WORK_NAME = "Работа";

function asUser(userId: string, path: string, body: unknown) {
  return new Request(`http://local${path}`, {
    method: "PATCH",
    headers: {
      authorization: `Bearer ${createSession(userId)}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

describe("recalculate buttons on an unrated GESN sheet", () => {
  beforeEach(() => {
    closeDb();
    ensureReady();
  });

  it("prices the works, keeps unrated materials visible, and stretches the graph", async () => {
    expect(WORKS).toHaveLength(226);
    const pricedHours = WORKS.filter((row) => aggregateLaborHours(WORK_NAME, SECTION, row[1], row[2], row[0]) > 0);
    expect(pricedHours.length / WORKS.length).toBeGreaterThanOrEqual(0.9);

    const created = createManualProcurement("u-super", { title: "Общестроительные работы, смета без ставок", region: "Север" });
    sendProcurementToCalculation("u-super", created.id);
    const procurement = readAppData().procurements.find((item) => item.id === created.id)!;
    const draftId = procurement.calculationId!;
    const materials = Array.from({ length: 37 }, (_, index) => ({
      id: `mat-${index + 1}`,
      code: `01-${String(index + 1).padStart(4, "0")}`,
      name: `Материал ${index + 1}`,
      unit: index % 3 === 0 ? "кг" : index % 3 === 1 ? "м3" : "т",
      quantity: 1 + index,
      rate: 0,
      rateMissing: true,
      resourceKind: "material" as const,
      sourceSectionName: SECTION,
      sourceWorkName: WORK_NAME,
    }));
    mutateAppData((data) => {
      const draft = data.calculations.find((item) => item.id === draftId)!;
      draft.kind = "resource_draft";
      draft.resourceScheduleParams = {
        personHourRate: 1400,
        personnelShiftsPerDay: 2,
        hoursPerShift: 11,
        equipmentShiftsPerDay: 2,
        overheadRate: 0.43,
        profitMarkupOnCostWithOh: 0.4,
        districtCoefficient: 1.8,
        northernPayrollShare: 0.8,
      };
      draft.dataFlags = [...new Set([...(draft.dataFlags ?? []), "unified_resource_tree", "official_43_10_40"])];
      draft.positions = [
        ...WORKS.map((row, index) => ({
          id: `work-${index + 1}`,
          costRole: "customer_source" as const,
          code: row[0],
          name: WORK_NAME,
          unit: row[1],
          quantity: row[2],
          rate: 0,
          rateMissing: false,
          isWorkItem: true,
          sourceSectionName: SECTION,
          sourceWorkName: WORK_NAME,
        })),
        ...materials,
      ];
      return data;
    });
    createProcurementSchedule("u-super", created.id);

    const priced = await patchRaschety(asUser("u-super", "/api/raschety", {
      id: draftId,
      recomputeCost: true,
      costPatch: {
        vatPercent: null,
        profitMethod: "markup",
        useResourceScheduleEconomics: true,
        profitRate: 0.4,
        resourceScheduleParams: readAppData().calculations.find((item) => item.id === draftId)!.resourceScheduleParams,
      },
    }));
    expect(priced.status).toBe(200);
    const draft = readAppData().calculations.find((item) => item.id === draftId)!;
    const works = draft.positions.filter((position) => position.isWorkItem);
    expect(works).toHaveLength(226);
    const withHours = works.filter((position) => aggregateLaborHours(position.name, position.sourceSectionName ?? "", position.unit, position.quantity, position.code) > 0);
    expect(withHours.length / works.length).toBeGreaterThanOrEqual(0.9);
    const lines = draft.workQuote?.lines ?? [];
    const quotedWorks = lines.filter((line) => line.origin === "general_norm").reduce((sum, line) => sum + line.sourceCount, 0);
    expect(quotedWorks / works.length).toBeGreaterThanOrEqual(0.9);
    expect(lines.some((line) => line.note.includes("общестрой норма") && line.note.includes("по главе ГЭСН"))).toBe(true);
    expect(lines.some((line) => line.phase === "Подготовка" && line.sourceCount === works.length)).toBe(false);
    const quoteTotal = lines.reduce((sum, line) => sum + (line.amount ?? 0), 0);
    const tariff = Math.round(1400 * 1.8 * 100) / 100;
    const expectedQuote = Math.round(WORKS.reduce((sum, row) => {
      const hours = aggregateLaborHours(WORK_NAME, SECTION, row[1], row[2], row[0]);
      return sum + Math.round(hours * tariff * 100) / 100;
    }, 0) * 100) / 100;
    expect(quoteTotal).toBeCloseTo(expectedQuote, 2);
    const summary = draft.costSummary!;
    expect(summary.C0).toBeGreaterThan(0);
    expect(summary.priceExVat / summary.C0).toBeGreaterThan(1.49);
    expect(summary.priceExVat / summary.C0).toBeLessThan(1.51);
    const missingTariffs = (summary.incomplete ?? []).filter((flag) => flag.startsWith("missing_tariff:"));
    expect(missingTariffs.length).toBeGreaterThanOrEqual(37);

    const scheduleId = readAppData().procurements.find((item) => item.id === created.id)!.gprId!;
    expect((await patchGpr(asUser("u-super", "/api/gpr", { id: scheduleId, action: "recalculateSchedule" }))).status).toBe(200);
    const schedule = readAppData().schedules.find((item) => item.id === scheduleId)!;
    expect(schedule.stages.length).toBeGreaterThan(1);
    expect(schedule.stages.length).toBeLessThan(12);
    expect(schedule.stages.map((stage) => stage.name)).toEqual(expect.arrayContaining(["Земляные работы", "Конструкции", "Покрытия и отделка"]));
    const dated = schedule.stages.filter((stage) => (stage.durationDays ?? 0) >= 1);
    expect(dated.length).toBe(schedule.stages.length);
    const ordered = [...schedule.stages].sort((left, right) => left.start.localeCompare(right.start) || left.end.localeCompare(right.end));
    const span = (Date.parse(`${ordered[ordered.length - 1]!.end}T00:00:00Z`) - Date.parse(`${ordered[0]!.start}T00:00:00Z`)) / 86400000;
    expect(span).toBeGreaterThan(14);
    const starts = ordered.map((stage) => stage.start);
    expect(new Set(starts).size).toBeGreaterThan(1);
    for (let index = 1; index < ordered.length; index += 1) {
      expect(ordered[index]!.start >= ordered[index - 1]!.start).toBe(true);
    }
  });
});
