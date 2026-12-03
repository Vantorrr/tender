import ExcelJS from "exceljs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { closeDb, ensureReady, readAppData } from "@/server/db";
import { analyzeUpload } from "@/server/grand-smeta";
import { buildStagesFromEstimatePositions } from "@/lib/estimate-stages";
import { inspectLsrWorkbook, reportLsrDirectory } from "@/server/lsr-sheet";
import { createDocument, createManualProcurement, makeOfficialCalculationAndSchedule, sendProcurementToCalculation } from "@/server/repo";
import { saveUpload } from "@/server/uploads";
import "./setup";

function put(ws: ExcelJS.Worksheet, row: number, values: Array<[number, string | number]>) {
  for (const [col, value] of values) ws.getCell(row, col).value = value;
}

async function form4Buffer(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("ЛСР");
  put(ws, 1, [[1, "Форма 4я"]]);
  put(ws, 11, [[1, "ЛОКАЛЬНАЯ СМЕТА № 02-01-08.01-2026-ЭС-РД-С01"]]);
  put(ws, 12, [[1, "Вынос сетей"]]);
  put(ws, 23, [
    [1, "№ п/п"],
    [2, "Шифр и номер позиции норматива"],
    [3, "Объем"],
    [4, "Стоимость единицы"],
    [7, "Общая стоимость"],
    [12, "Общая стоимость"],
    [15, "Затраты труда рабочих"],
  ]);
  put(ws, 24, [
    [2, "Наименование работ и затрат"],
    [4, "всего"],
    [7, "в базисных ценах"],
    [12, "в текущих ценах"],
    [15, "чел.-ч"],
  ]);
  put(ws, 26, Array.from({ length: 15 }, (_, index) => [index + 1, index + 1] as [number, number]));
  put(ws, 28, [[2, "Раздел 1. Вынос электрических сетей"]]);
  put(ws, 30, [
    [1, 2],
    [2, "ФирЕР01-02-056-09"],
    [3, "0,654038 (3737,36*0,0175) / 100"],
    [4, 8840.19],
    [7, 5782],
    [10, 25.313],
    [12, 146358],
    [15, 318.91],
  ]);
  put(ws, 31, [
    [2, "Разработка грунта вручную в траншеях"],
    [3, "100 м3 грунта"],
    [15, 20],
  ]);
  put(ws, 32, [[2, "ФирЕР-2004 пр.3 п.4. Производство строительных работ"]]);
  put(ws, 33, [[2, "Накладные расходы 111% ФОТ (от 146 358)"], [3, "68 %"], [7, 7077], [12, 162457]]);
  put(ws, 34, [[2, "Сметная прибыль 10% ФОТ (от 146 358)"], [3, "28 %"], [7, 2914], [12, 14636]]);
  put(ws, 35, [[2, "Всего с НР и СП"], [7, 20399], [12, 323451]]);
  put(ws, 37, [
    [1, 3],
    [2, "ФирЕР01-01-001"],
    [3, "3,73736 3737,36 / 1000"],
    [7, 1000],
    [12, 20000],
  ]);
  put(ws, 38, [[2, "Разработка грунта экскаватором"], [3, "1000 м3 грунта"]]);
  put(ws, 40, [
    [1, 4],
    [2, "ФирСЦ-408-0006"],
    [3, "-2,5"],
    [4, 400],
    [7, -1000],
    [12, -2500],
  ]);
  put(ws, 41, [[2, "Щебень"], [3, "м3"]]);
  put(ws, 43, [
    [1, 5],
    [2, "Прейскурант на продукцию карьера"],
    [3, "12,5"],
    [4, 80],
    [12, 1000],
  ]);
  put(ws, 44, [[3, "тн"]]);
  put(ws, 46, [
    [1, "1 О"],
    [2, "Интернет-ресурс поставщика"],
    [3, "2"],
    [12, 18877],
  ]);
  put(ws, 47, [[3, "шт"]]);
  put(ws, 49, [
    [1, 6],
    [2, "ФирЕРм46-02-001"],
    [3, "4"],
    [12, 800],
  ]);
  put(ws, 50, [[2, "Демонтаж/опоры"], [3, "10 м"]]);
  put(ws, 52, [
    [1, 7],
    [2, "ФирЕР08-01-001"],
    [3, "0,5"],
    [12, 500],
  ]);
  put(ws, 53, [[2, "Устройство основания"], [3, "1 м3 основания"]]);
  put(ws, 55, [
    [1, 8],
    [2, "ФирЕР22-01-001"],
    [3, "1"],
    [12, 900],
  ]);
  put(ws, 56, [[2, "Монтаж трубопровода"], [3, "компл"]]);
  const current = 146358 + 20000 - 2500 + 1000 + 18877 + 800 + 500 + 900;
  put(ws, 58, [[2, "Итого прямые затраты по смете в текущих ценах"], [12, current]]);
  put(ws, 59, [[2, "Накладные расходы"], [12, 10000]]);
  put(ws, 60, [[2, "Сметная прибыль"], [12, 5000]]);
  put(ws, 61, [[2, "ВЗиС"], [12, 20000]]);
  put(ws, 62, [[2, "Зимнее удорожание"], [12, 8000]]);
  put(ws, 63, [[2, "Снегоборьба"], [12, 2000]]);
  put(ws, 64, [[2, "Автомобильные дороги"], [12, 3000]]);
  put(ws, 65, [[2, "Северная надбавка"], [12, 2000]]);
  put(ws, 66, [[2, "ВСЕГО по смете"], [7, 19399539], [12, current + 10000 + 5000 + 35000]]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

async function brokenForm4(): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("ЛСР");
  put(ws, 1, [[1, "Форма 4я"]]);
  put(ws, 2, [[1, "ЛОКАЛЬНАЯ СМЕТА № 1"]]);
  put(ws, 8, [[1, "Наименование"], [2, "Количество"], [3, "Ед."]]);
  put(ws, 9, [[1, "Итог"], [2, 0], [3, "шт"]]);
  put(ws, 10, [[1, "ЗД2, ЗД3"], [2, 102102370], [3, "шт"]]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe("form 4 local estimate", () => {
  beforeEach(() => {
    closeDb();
    ensureReady();
  });

  it("reads multiline ciphers, norm units and the control total", async () => {
    const report = await inspectLsrWorkbook(await form4Buffer());
    const earth = report.positions.find((row) => row.code === "ФирЕР01-02-056-09");
    expect(earth).toMatchObject({
      name: "Разработка грунта вручную в траншеях",
      normUnit: "100 м3 грунта",
      normQuantity: 0.654038,
      quantity: 65.4038,
      unit: "м3 грунта",
      sectionName: "Раздел 1. Вынос электрических сетей",
      isWorkItem: true,
      currentTotal: 146358,
      laborHours: 318.91,
      machineHours: 20,
    });
    expect(earth?.quantityBasis).toMatch(/0\.654038 × 100/);
    expect(earth?.quantityBasis).toMatch(/100 м3 грунта/);
    expect(earth?.quantityBasis).toMatch(/не из формулы/);

    const bulk = report.positions.find((row) => row.code === "ФирЕР01-01-001");
    expect(bulk).toMatchObject({ normQuantity: 3.73736, normUnit: "1000 м3 грунта", quantity: 3737.36, unit: "м3 грунта" });
    expect(bulk?.quantityBasis).toMatch(/× 1000/);

    const asIs = report.positions.find((row) => row.name.includes("основания"));
    expect(asIs).toMatchObject({ normUnit: "1 м3 основания", normQuantity: 0.5, quantity: 0.5, unit: "м3 основания" });
    expect(asIs?.quantityBasis).toMatch(/множитель 1/);

    expect(report.positions.find((row) => row.code === "ФирСЦ-408-0006")).toMatchObject({
      name: "Щебень",
      quantity: -2.5,
      unit: "м3",
      resourceKind: "material",
      currentTotal: -2500,
    });
    expect(report.positions.find((row) => row.code.startsWith("Прейскурант"))).toMatchObject({
      quantity: 12.5,
      unit: "тн",
      resourceKind: "material",
    });
    expect(report.positions.find((row) => row.name.startsWith("Интернет-ресурс"))).toMatchObject({
      code: "О",
      quantity: 2,
      unit: "шт",
      resourceKind: "other",
    });
    expect(report.positions.find((row) => row.code === "ФирЕРм46-02-001")).toMatchObject({
      name: "Демонтаж/опоры",
      quantity: 40,
      unit: "м",
      isWorkItem: true,
    });
    expect(report.positions.some((row) => /накладн|прибыл|всего с нр|фирЕР-2004/iu.test(`${row.code} ${row.name}`))).toBe(false);
    expect(report.positionsCurrentSum).toBe(185935);
    expect(report.statedTotalCurrent).toBe(185935 + 10000 + 5000 + 35000);
    expect(report.comparison).toMatch(/Накладные 10000/);
    expect(report.comparison).toMatch(/расхождение сверки 0/);
    expect(report.comparison).toMatch(/расхождение позиций и прямых 0/);
    expect(report.laborHourSum).toBeCloseTo(318.91, 2);
    expect(report.positions.find((row) => row.name === "Монтаж трубопровода")).toMatchObject({ unit: "компл", isWorkItem: true });
    const stages = buildStagesFromEstimatePositions(report.positions.map((position, index) => ({
      id: `p-${index + 1}`,
      code: position.code,
      name: position.name,
      unit: position.unit,
      quantity: position.quantity,
      rate: position.rate,
      isWorkItem: position.isWorkItem,
      resourceKind: position.resourceKind,
      sourceSectionName: position.sectionName,
      sourceWorkName: position.workName,
      laborHours: position.laborHours,
      machineHours: position.machineHours,
    })), "2026-12-03T00:00:00.000Z", null, {
      weekendDays: [],
      shiftsPerDay: 2,
      hoursPerShift: 11,
      lookups: [],
    });
    const earthStage = stages.find((stage) => stage.name.includes("Разработка грунта вручную"));
    expect(earthStage?.benchmarkSource).toMatch(/Нормативные часы сметы заказчика, графа 15/);
    expect(earthStage?.durationDays).toBe(Math.ceil(318.91 / (2 * 11 * 2)));
    expect(earthStage?.durationNote).toMatch(/ЗТм к чел.-ч не прибавлены/);
    const pipe = stages.find((stage) => stage.name === "Монтаж трубопровода");
    expect(pipe?.durationNote).toMatch(/Единицы не совпадают/);
    expect(pipe?.durationDays ?? 0).toBe(0);
    expect(stages.some((stage) => stage.name === "Щебень" || stage.name.startsWith("Интернет-ресурс"))).toBe(false);
    expect(report.positions).toHaveLength(8);
  });

  it("does not build a draft or a schedule from an unreadable local estimate", async () => {
    const bytes = await brokenForm4();
    const analysis = await analyzeUpload("ЛСР-пусто.xlsx", "xlsx", bytes, { useLlm: false, heavyOcr: false });
    expect(analysis.positions).toEqual([]);
    expect(analysis.analyticalNote).toMatch(/не удалось разобрать смету «ЛСР-пусто\.xlsx»/);
    expect(analysis.analysis.parseError).toMatch(/граф 1–15/);
    const created = createManualProcurement("u-ruk", { title: "Пульпопровод", region: "Ямал" });
    const procurement = readAppData().procurements.find((item) => item.id === created.id)!;
    const stored = await saveUpload("lsr-empty", "ЛСР-пусто.xlsx", bytes);
    createDocument("u-ruk", {
      orgId: procurement.orgId,
      procurementId: created.id,
      title: "ЛСР-пусто",
      fileName: "ЛСР-пусто.xlsx",
      fileType: "xlsx",
      category: "general",
      storedPath: stored.storedPath,
      prepared: analysis,
    });
    expect(readAppData().documents.find((item) => item.fileName === "ЛСР-пусто.xlsx")?.category).toBe("estimate");
    expect(() => makeOfficialCalculationAndSchedule("u-ruk", created.id)).toThrow(/не удалось разобрать смету «ЛСР-пусто\.xlsx»/);
    expect(readAppData().calculations.some((item) => item.procurementId === created.id)).toBe(false);
    expect(readAppData().schedules.some((item) => item.procurementId === created.id)).toBe(false);
  });

  it("prints a directory report with the control gap", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lsr-form4-"));
    fs.writeFileSync(path.join(dir, "б-смета.xlsx"), await form4Buffer());
    const text = await reportLsrDirectory(dir);
    expect(text.split("\n")[0]).toBe("файл\tпозиций\tпозиций с чел.-ч\tсумма чел.-ч\tсумма позиций\tВСЕГО по смете\tсверка");
    expect(text).toMatch(/б-смета\.xlsx\t8\t/);
    expect(text).toMatch(/расхождение сверки 0/);
  });

  it("keeps a grouped volume and a name that only starts like a cipher", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("ЛСР");
    put(ws, 1, [[1, "Форма 4я"]]);
    put(ws, 2, [[1, "ЛОКАЛЬНАЯ СМЕТА № 9"]]);
    put(ws, 3, [[3, "Объем"], [2, "Шифр"]]);
    put(ws, 4, Array.from({ length: 15 }, (_, index) => [index + 1, index + 1] as [number, number]));
    put(ws, 6, [[1, 1], [2, "ФирЕР01-01-001"], [3, "1 234,5"], [12, 1000]]);
    put(ws, 7, [[2, "Термоизоляция труб и ферма"], [3, "м"]]);
    const report = await inspectLsrWorkbook(Buffer.from(await wb.xlsx.writeBuffer()));
    expect(report.positions[0]).toMatchObject({
      code: "ФирЕР01-01-001",
      name: "Термоизоляция труб и ферма",
      normQuantity: 1234.5,
      quantity: 1234.5,
      unit: "м",
    });
  });

  it("still reads a classic row when numbered graphs sit above same-row units", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("ЛСР 15 граф");
    put(ws, 3, [[5, "Объем"]]);
    put(ws, 4, Array.from({ length: 15 }, (_, index) => [index + 1, index + 1] as [number, number]));
    put(ws, 8, [[1, "№ п/п"], [2, "Обоснование"], [3, "Наименование работ и затрат"], [4, "Ед. изм."], [5, "Кол."], [6, "Стоимость единицы"], [8, "Общая стоимость"]]);
    put(ws, 9, [[6, "Всего"], [8, "Всего"]]);
    put(ws, 10, [[1, 1], [2, "ФЕР01-01-013"], [3, "Устройство щебеночного основания"], [4, "м3"], [5, 1200], [6, 1500], [8, 1_800_000]]);
    put(ws, 11, [[1, "примечание к смете"]]);
    put(ws, 12, [[1, "конец шапки"]]);
    const report = await inspectLsrWorkbook(Buffer.from(await wb.xlsx.writeBuffer()));
    expect({ n: report.positions.length, like: report.lookedLikeEstimate, reason: report.reason, name: report.positions[0]?.name ?? "" }).toEqual({
      n: 1,
      like: false,
      reason: "",
      name: "Устройство щебеночного основания",
    });
  });

  it("does not reveal another organisation's estimate name before access is checked", async () => {
    const bytes = await brokenForm4();
    const analysis = await analyzeUpload("секрет-заказчика.xlsx", "xlsx", bytes, { useLlm: false, heavyOcr: false });
    const foreign = createManualProcurement("u-beta-tender", { title: "Чужая смета", region: "Ямал" });
    const procurement = readAppData().procurements.find((item) => item.id === foreign.id)!;
    const stored = await saveUpload("foreign-lsr", "секрет-заказчика.xlsx", bytes);
    createDocument("u-beta-tender", {
      orgId: procurement.orgId,
      procurementId: foreign.id,
      title: "Секрет",
      fileName: "секрет-заказчика.xlsx",
      fileType: "xlsx",
      category: "estimate",
      storedPath: stored.storedPath,
      prepared: analysis,
    });
    expect(() => sendProcurementToCalculation("u-ruk", foreign.id)).toThrow(/организац/);
    try {
      sendProcurementToCalculation("u-ruk", foreign.id);
    } catch (error) {
      expect(error instanceof Error ? error.message : "").not.toMatch(/секрет-заказчика/);
    }
  });
});
