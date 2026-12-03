import ExcelJS from "exceljs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { closeDb, ensureReady, readAppData } from "@/server/db";
import { analyzeUpload } from "@/server/grand-smeta";
import { inspectLsrWorkbook, reportLsrDirectory } from "@/server/lsr-sheet";
import { createDocument, createManualProcurement, makeOfficialCalculationAndSchedule } from "@/server/repo";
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
  const current = 146358 + 20000 - 2500 + 1000 + 18877 + 800 + 500;
  put(ws, 60, [[2, "ВСЕГО по смете"], [7, 19399539], [12, current + 50000], [15, "12349,7 1920,21"]]);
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
    expect(report.statedTotalCurrent).toBe(report.positionsCurrentSum + 50000);
    expect(report.discrepancyCurrent).toBe(-50000);
    expect(report.comparison).toMatch(/расхождение -50000/);
    expect(report.positions).toHaveLength(7);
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
      category: "estimate",
      storedPath: stored.storedPath,
      prepared: analysis,
    });
    expect(() => makeOfficialCalculationAndSchedule("u-ruk", created.id)).toThrow(/не удалось разобрать смету «ЛСР-пусто\.xlsx»/);
    expect(readAppData().calculations.some((item) => item.procurementId === created.id)).toBe(false);
    expect(readAppData().schedules.some((item) => item.procurementId === created.id)).toBe(false);
  });

  it("prints a directory report with the control gap", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lsr-form4-"));
    fs.writeFileSync(path.join(dir, "б-смета.xlsx"), await form4Buffer());
    const text = await reportLsrDirectory(dir);
    expect(text.split("\n")[0]).toBe("файл\tпозиций\tсумма позиций\tВСЕГО по смете\tрасхождение");
    expect(text).toMatch(/б-смета\.xlsx\t7\t/);
    expect(text).toMatch(/\t-50000$/m);
  });
});
