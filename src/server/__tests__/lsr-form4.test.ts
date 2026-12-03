import ExcelJS from "exceljs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { closeDb, ensureReady, readAppData } from "@/server/db";
import { analyzeUpload } from "@/server/grand-smeta";
import { buildStagesFromEstimatePositions } from "@/lib/estimate-stages";
import { customerOrientationText } from "@/lib/tender-logic-settings";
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
    [3, "10 м"],
    [12, 7_580_000],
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
  put(ws, 57, [[2, "Накладные расходы 111% ФОТ (от 146 358)"], [12, 999_999]]);
  put(ws, 58, [[2, "Итого"], [12, current + 15000]]);
  put(ws, 59, [[2, "В том числе:"]]);
  put(ws, 60, [[2, "Накладные расходы"], [12, 10000]]);
  put(ws, 61, [[2, "Сметная прибыль"], [12, 5000]]);
  put(ws, 62, [[2, "ВЗиС"], [12, 20000]]);
  put(ws, 63, [[2, "Зимнее удорожание"], [12, 8000]]);
  put(ws, 64, [[2, "Снегоборьба"], [12, 2000]]);
  put(ws, 65, [[2, "Автомобильные дороги"], [12, 3000]]);
  put(ws, 66, [[2, "Северная надбавка"], [12, 2000]]);
  put(ws, 67, [[2, "ВСЕГО по смете"], [7, 19399539], [12, current + 15000 + 35000]]);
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
      normUnit: "10 м",
      normQuantity: 0.654038,
      quantity: 6.54038,
      unit: "м",
      sectionName: "Раздел 1. Вынос электрических сетей",
      isWorkItem: true,
      currentTotal: 146358,
      laborHours: 318.91,
      operatorHours: 20,
    });
    expect(earth?.quantityBasis).toMatch(/0\.654038 × 10/);
    expect(earth?.quantityBasis).toMatch(/10 м/);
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
      code: "Интернет-ресурс поставщика",
      quantity: 2,
      unit: "шт",
      resourceKind: "other",
    });
    expect(report.positions.filter((row) => row.code === "О")).toHaveLength(0);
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
    expect(report.comparison).not.toMatch(/999999|999 999/);
    expect(report.positions.some((row) => row.currentTotal === 7_580_000)).toBe(false);
    expect(report.positions.filter((row) => row.code === "ФирЕР01-02-056-09")).toHaveLength(1);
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
      operatorHours: position.operatorHours,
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
    expect(earthStage?.durationNote).toMatch(/Типовая бригада, допущение, подтвердить ПТО/);
    expect(earthStage?.durationNote).toMatch(/Производительность не пересчитана/);
    expect(earthStage?.crewSize).toBe(2);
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

  it("keeps a mechanical cipher and does not treat a name that starts like one as a code", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("ЛСР");
    put(ws, 1, [[1, "Форма 4я"], [2, "ЛОКАЛЬНАЯ СМЕТА № 7"]]);
    put(ws, 3, [[2, "Шифр"], [3, "Объем"]]);
    put(ws, 4, Array.from({ length: 15 }, (_, index) => [index + 1, index + 1] as [number, number]));
    put(ws, 6, [[1, 1], [2, "ФЕРм08-02-001"], [3, "1"], [12, 800]]);
    put(ws, 7, [[2, "Монтаж оборудования"], [3, "шт"]]);
    put(ws, 8, [[1, 2], [2, "ТЕРм01-01-001"], [3, "2"], [12, 400]]);
    put(ws, 9, [[2, "Прокладка кабеля"], [3, "100 м"]]);
    put(ws, 10, [[1, 3], [2, "ГЭСНм46-01-001"], [3, "3"], [12, 300]]);
    put(ws, 11, [[2, "Демонтаж трубопроводов"], [3, "м"]]);
    put(ws, 12, [[1, 4], [2, "Ферма кровельная"], [3, "1"], [12, 50]]);
    put(ws, 13, [[2, "не единица"], [3, "шт"]]);
    const report = await inspectLsrWorkbook(Buffer.from(await wb.xlsx.writeBuffer()));
    expect(report.positions.find((row) => row.code === "ФЕРм08-02-001")).toMatchObject({ name: "Монтаж оборудования", unit: "шт", isWorkItem: true });
    expect(report.positions.find((row) => row.code === "ТЕРм01-01-001")).toMatchObject({ name: "Прокладка кабеля", quantity: 200 });
    expect(report.positions.find((row) => row.code === "ГЭСНм46-01-001")).toMatchObject({ name: "Демонтаж трубопроводов" });
    expect(report.positions.find((row) => row.name === "Ферма кровельная")).toMatchObject({ unit: "шт" });
    expect(report.positions.some((row) => row.name === "не единица")).toBe(false);
  });

  it("reads labor hours from the row under the cipher and does not add machine hours again", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("ЛСР");
    put(ws, 1, [[1, "Форма 4я"], [2, "ЛОКАЛЬНАЯ СМЕТА № 5"]]);
    put(ws, 3, [[2, "Шифр"], [3, "Объем"]]);
    put(ws, 4, Array.from({ length: 15 }, (_, index) => [index + 1, index + 1] as [number, number]));
    put(ws, 6, [[1, 1], [2, "ФЕР01-01-001"], [3, "2"], [12, 5000]]);
    put(ws, 7, [[2, "Разработка грунта экскаватором"], [3, "100 м3"]]);
    put(ws, 8, [[2, "Затраты труда рабочих"], [15, 12350]]);
    put(ws, 9, [[2, "Затраты труда машинистов"], [15, 4000]]);
    const report = await inspectLsrWorkbook(Buffer.from(await wb.xlsx.writeBuffer()));
    expect(report.positions).toHaveLength(1);
    expect(report.positions[0]).toMatchObject({ laborHours: 12350, operatorHours: 4000, quantity: 200 });
    expect(report.positions[0]?.machineHours).toBeUndefined();
    const stages = buildStagesFromEstimatePositions(report.positions.map((position, index) => ({
      id: `p-${index + 1}`,
      code: position.code,
      name: position.name,
      unit: position.unit,
      quantity: position.quantity,
      rate: position.rate,
      isWorkItem: position.isWorkItem,
      sourceSectionName: "Земляные",
      sourceWorkName: position.name,
      laborHours: position.laborHours,
      operatorHours: position.operatorHours,
      machineHours: position.machineHours,
    })), "2026-12-03T00:00:00.000Z", null, {
      weekendDays: [], shiftsPerDay: 2, hoursPerShift: 11, lookups: [],
    });
    expect(stages[0]?.durationDays).toBe(Math.ceil(12350 / (2 * 11 * 2)));
    expect(stages[0]?.durationNote).toMatch(/ЗТм к чел.-ч не прибавлены/);
    expect(stages[0]?.durationNote).not.toMatch(/16350/);
  });

  it("takes pay, machines and materials from the last lines before the total, not from a section decoy", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("ЛСР");
    put(ws, 1, [[1, "Форма 4я"], [2, "ЛОКАЛЬНАЯ СМЕТА № 6"]]);
    put(ws, 3, [[2, "Шифр"], [3, "Объем"]]);
    put(ws, 4, Array.from({ length: 15 }, (_, index) => [index + 1, index + 1] as [number, number]));
    put(ws, 6, [[1, 1], [2, "ФЕР01-01-001"], [3, "1"], [12, 10000]]);
    put(ws, 7, [[2, "Демонтаж трубопроводов"], [3, "10 м"]]);
    put(ws, 8, [[2, "Оплата труда рабочих"], [12, 999999]]);
    put(ws, 30, [[2, "Оплата труда"], [12, 4000]]);
    put(ws, 31, [[2, "Эксплуатация машин"], [12, 6000]]);
    put(ws, 32, [[2, "Стоимость материалов"], [12, 5000]]);
    put(ws, 33, [[2, "Итого"], [12, 18000]]);
    put(ws, 34, [[2, "В том числе:"]]);
    put(ws, 35, [[2, "Накладные расходы"], [12, 3000]]);
    put(ws, 36, [[2, "Сметная прибыль"], [12, 2000]]);
    put(ws, 37, [[2, "ВЗиС"], [12, 1000]]);
    put(ws, 38, [[2, "ВСЕГО по смете"], [12, 19000]]);
    const report = await inspectLsrWorkbook(Buffer.from(await wb.xlsx.writeBuffer()));
    expect(report.positions).toHaveLength(1);
    expect(report.positions.some((row) => row.currentTotal === 999999)).toBe(false);
    expect(report.totals.find((line) => line.key === "fot")?.current).toBe(4000);
    expect(report.totals.find((line) => line.key === "machines")?.current).toBe(6000);
    expect(report.totals.find((line) => line.key === "materials")?.current).toBe(5000);
    expect(report.totals.find((line) => line.key === "overhead")?.current).toBe(3000);
    expect(report.totals.find((line) => line.key === "direct")?.current).toBe(13000);
    expect(report.comparison).toMatch(/расхождение позиций и прямых -3000/);
    expect(report.comparison).toMatch(/расхождение сверки -3000/);
    expect(report.comparison).not.toMatch(/999999/);
  });

  it("closes the control total when the volume, the code or the index is not on the cipher row", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("ЛСР");
    put(ws, 1, [[1, "Форма 4я"], [2, "ЛОКАЛЬНАЯ СМЕТА № 8"]]);
    put(ws, 3, [[2, "Шифр"], [3, "Объем"], [11, "Количество"]]);
    put(ws, 4, Array.from({ length: 15 }, (_, index) => [index + 1, index + 1] as [number, number]));
    put(ws, 6, [[1, 1], [2, "ФЕР01-01-001"], [12, 7_890_000]]);
    put(ws, 7, [[2, "Разработка грунта"], [3, "12,5 100 м3"]]);
    put(ws, 8, [[1, 4], [2, "ФССЦ-101-0001"], [3, "10"], [12, 840_000]]);
    put(ws, 9, [[2, "Песок"], [3, "м3"]]);
    put(ws, 10, [[1, "2а"], [2, "ФЕР 01-01-020"], [3, "2"], [12, 490_000]]);
    put(ws, 11, [[2, "Устройство основания"], [3, "10 м"]]);
    put(ws, 12, [[1, 3], [2, "Труба стальная"], [11, "4"], [12, 200_000]]);
    put(ws, 13, [[3, "м"]]);
    const positionsSum = 7_890_000 + 840_000 + 490_000 + 200_000;
    put(ws, 20, [[2, "Оплата труда"], [12, 1_000_000]]);
    put(ws, 21, [[2, "Эксплуатация машин и механизмов"], [12, 2_000_000]]);
    put(ws, 22, [[2, "Материальные ресурсы"], [12, 6_420_000]]);
    put(ws, 23, [[2, "Итого"], [12, positionsSum + 150]]);
    put(ws, 24, [[2, "В том числе:"]]);
    put(ws, 25, [[2, "Накладные расходы"], [12, 100]]);
    put(ws, 26, [[2, "Сметная прибыль"], [12, 50]]);
    put(ws, 27, [[2, "ВЗиС"], [12, 20]]);
    put(ws, 28, [[2, "ВСЕГО по смете"], [12, positionsSum + 170]]);
    const report = await inspectLsrWorkbook(Buffer.from(await wb.xlsx.writeBuffer()));
    expect(report.positions.map((row) => row.name)).toEqual([
      "Разработка грунта",
      "Песок",
      "Устройство основания",
      "Труба стальная",
    ]);
    expect(report.positions.some((row) => row.currentTotal === 7_890_000 && row.quantity === 1250)).toBe(true);
    expect(report.positionsCurrentSum).toBe(positionsSum);
    expect(report.comparison).toMatch(/расхождение сверки 0/);
    expect(report.comparison).toMatch(/расхождение позиций и прямых 0/);
    const footer = {
      direct: report.totals.find((line) => line.key === "direct")?.current ?? null,
      laborPay: report.totals.find((line) => line.key === "fot")?.current ?? null,
      machines: report.totals.find((line) => line.key === "machines")?.current ?? null,
      materials: report.totals.find((line) => line.key === "materials")?.current ?? null,
      overhead: report.totals.find((line) => line.key === "overhead")?.current ?? null,
      profit: report.totals.find((line) => line.key === "profit")?.current ?? null,
      limited: report.totals.find((line) => line.key === "limited")?.current ?? null,
      grand: report.statedTotalCurrent,
    };
    const text = customerOrientationText(footer, null);
    expect(text).toMatch(/Ориентир по смете заказчика \(не себестоимость\)/);
    expect(text).toMatch(/ОТ/);
    expect(text).toMatch(/ЭМ/);
    expect(text).toMatch(/материалы/);
    expect(text).toMatch(/сходятся с итогом сметы/);
    expect(customerOrientationText({
      direct: 100, laborPay: null, machines: null, materials: null,
      overhead: 10, profit: 5, limited: 3, grand: 118,
    }, null)).toMatch(/сходятся с итогом сметы/);
    expect(customerOrientationText({
      direct: null, laborPay: null, machines: null, materials: null,
      overhead: 10, profit: 5, limited: 3, grand: 118,
    }, null)).not.toMatch(/расхождение/);
  });

  it("does not treat the norm unit 100 м3 as the quantity when the cipher cell is empty", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("ЛСР");
    put(ws, 1, [[1, "Форма 4я"], [2, "ЛОКАЛЬНАЯ СМЕТА № 10"]]);
    put(ws, 3, [[2, "Шифр"], [3, "Объем"], [11, "Количество"]]);
    put(ws, 4, Array.from({ length: 15 }, (_, index) => [index + 1, index + 1] as [number, number]));
    put(ws, 6, [[1, 1], [2, "ФЕР01-01-001"], [11, 3.5], [12, 3500]]);
    put(ws, 7, [[2, "Разработка грунта"], [3, "100 м3"]]);
    const report = await inspectLsrWorkbook(Buffer.from(await wb.xlsx.writeBuffer()));
    expect(report.positions).toHaveLength(1);
    expect(report.positions[0]).toMatchObject({
      name: "Разработка грунта",
      normQuantity: 3.5,
      normUnit: "100 м3",
      quantity: 350,
      unit: "м3",
      currentTotal: 3500,
    });
  });

  it("reads the customer row shapes: footer references, machine hours and a long concrete unit", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("ЛСР");
    put(ws, 1, [[1, "Форма 4я"], [2, "ЛОКАЛЬНАЯ СМЕТА № 11"]]);
    put(ws, 3, [[2, "Шифр и номер позиции норматива"], [3, "Объем"], [15, "Затраты труда рабочих / машинистов"]]);
    put(ws, 4, Array.from({ length: 15 }, (_, index) => [index + 1, index + 1] as [number, number]));
    const concreteUnit = "100 м3 бетона, бутобетона и железобетона в деле";
    put(ws, 6, [[1, 16], [2, "ФирЕР06-01-001-01"], [3, "0,05"], [4, 20278.19], [5, 11733.54], [12, 9038], [15, 10.35]]);
    put(ws, 7, [[2, "Работа Г"], [3, concreteUnit], [12, 4300], [15, 1.04]]);
    put(ws, 8, [[2, "обоснование коэффициента"]]);
    put(ws, 9, [[2, "Накладные расходы 146%"], [12, 5000]]);
    put(ws, 10, [[2, "Сметная прибыль 15%"], [12, 2865]]);
    put(ws, 11, [[2, "Всего с НР и СП"], [12, 16903]]);
    put(ws, 12, [[1, 18], [2, "ФирЕР06-01-005-06"], [3, "0,524 (26,2*2) / 100"], [12, 266061], [15, 168.05]]);
    put(ws, 13, [[2, "Работа Е"], [3, "100 м3 бетона и железобетона в деле"], [12, 75647], [15, 11.53]]);
    put(ws, 14, [[2, "Всего с НР и СП"], [12, 397578]]);
    put(ws, 15, [[1, 197], [2, "ФирЕР06-01-024-03"], [3, "0,61 61 / 100"], [12, 1270069], [15, 737.86]]);
    put(ws, 16, [[2, "Работа Ж"], [3, concreteUnit], [12, 349124], [15, 29.17]]);
    put(ws, 17, [[1, 3], [2, "ФирЕР01-01-016-02"], [3, "3,73736 3737,36 / 1000"], [12, 20000], [15, 15.69]]);
    put(ws, 18, [[2, "Работа В"], [3, "1000 м3 грунта"], [4, 76.1], [5, 147.14], [15, 17.41]]);
    put(ws, 19, [[1, 111], [2, "ФирЕР01-01-022-15"], [3, "403,035 415,5*0,97"], [4, 22426.16], [5, 22426.16], [12, 65_343_917]]);
    put(ws, 20, [[2, "Разработка грунта в траншеях"], [3, "1000 м3 грунта"], [15, 22423.66]]);
    put(ws, 21, [[2, "обоснование коэффициента"]]);
    put(ws, 22, [[2, "Накладные расходы 133%"]]);
    put(ws, 23, [[2, "Сметная прибыль 12%"]]);
    put(ws, 24, [[2, "Всего с НР и СП"], [12, 83_699_924]]);
    put(ws, 25, [[1, 200], [2, "Интернет-ресурс поставщика"], [3, "2"], [12, 5000]]);
    put(ws, 26, [[3, "шт"]]);
    put(ws, 27, [[2, "ФирСЦ-01-001"], [3, "-0,2"], [12, -100]]);
    const direct = 9038 + 266061 + 1270069 + 20000 + 65_343_917 + 5000;
    put(ws, 40, [[2, "Итого прямые затраты по смете в текущих ценах"], [12, direct], [15, "18064,9 36617,56"]]);
    put(ws, 41, [[2, "Итого прямые затраты по смете с учетом коэффициентов к итогам"], [12, direct]]);
    put(ws, 42, [[2, "В том числе, справочно:"]]);
    put(ws, 43, [[2, "111% ФОТ (от 19780668) (Поз. 1, 11, 21, 23, 26)"], [3, "111% ФОТ (от 19780668) (Поз. 1, 11, 21, 23, 26)"], [12, 21956542]]);
    put(ws, 44, [[2, "125% ФОТ (от 488610) (Поз. 2, 12)"], [12, 610763]]);
    put(ws, 45, [[2, "Накладные расходы"], [12, 400]]);
    put(ws, 46, [[2, "Сметная прибыль"], [12, 50]]);
    put(ws, 47, [[2, "ВЗиС"], [12, 20]]);
    put(ws, 48, [[2, "ВСЕГО по смете"], [12, direct + 470], [15, "931,95 22483"]]);
    const report = await inspectLsrWorkbook(Buffer.from(await wb.xlsx.writeBuffer()));
    const names = report.positions.map((row) => row.code);
    expect(names).toEqual([
      "ФирЕР06-01-001-01",
      "ФирЕР06-01-005-06",
      "ФирЕР06-01-024-03",
      "ФирЕР01-01-016-02",
      "ФирЕР01-01-022-15",
      "Интернет-ресурс поставщика",
    ]);
    expect(report.positions[0]).toMatchObject({ quantity: 5, currentTotal: 9038, laborHours: 10.35, operatorHours: 1.04 });
    expect(report.positions[1]).toMatchObject({ normQuantity: 0.524, quantity: 52.4, currentTotal: 266061, laborHours: 168.05, operatorHours: 11.53 });
    expect(report.positions[2]).toMatchObject({ normQuantity: 0.61, quantity: 61, currentTotal: 1270069, laborHours: 737.86, operatorHours: 29.17 });
    expect(report.positions[3]).toMatchObject({ quantity: 3737.36, laborHours: 15.69, operatorHours: 17.41, currentTotal: 20000 });
    const machine = report.positions[4];
    expect(machine?.laborHours).toBeUndefined();
    expect(machine).toMatchObject({ operatorHours: 22423.66, quantity: 403035, currentTotal: 65_343_917 });
    expect(report.positions.some((row) => row.quantity === 100 || row.currentTotal === 75647 || row.currentTotal === 21956542)).toBe(false);
    expect(report.positions.some((row) => row.code === "О" || /фот|справочно|фирСЦ/iu.test(row.code))).toBe(false);
    expect(report.laborHourSum).toBeCloseTo(10.35 + 168.05 + 737.86 + 15.69, 2);
    expect(report.comparison).toMatch(/расхождение сверки 0/);
    expect(report.comparison).toMatch(/строка ВСЕГО 931.95/);
    const stages = buildStagesFromEstimatePositions(report.positions.map((position, index) => ({
      id: `p-${index + 1}`,
      code: position.code,
      name: position.name,
      unit: position.unit,
      quantity: position.quantity,
      rate: position.rate,
      isWorkItem: position.isWorkItem,
      sourceSectionName: "Земляные",
      sourceWorkName: position.name,
      laborHours: position.laborHours,
      operatorHours: position.operatorHours,
      machineHours: position.machineHours,
    })), "2026-12-03T00:00:00.000Z", null, {
      weekendDays: [], shiftsPerDay: 2, hoursPerShift: 11, lookups: [],
    });
    const trench = stages.find((stage) => stage.name.includes("траншеях"));
    expect(trench?.durationDays).toBeUndefined();
    expect(trench?.mechanismCount).toBeUndefined();
    expect(trench?.durationNote).toMatch(/Для срока 30\/60\/90 сут\. нужно 34\/17\/12 машин/);
    expect(trench?.durationNote).toMatch(/Графа ЭМ суммирует все машины позиции/);
    expect(trench?.durationNote).toMatch(/не входит/);
    expect(trench?.laborHours).toBeUndefined();
    expect(trench?.crewSize ?? 0).toBe(0);
  });

  it("reads a volume formula with a sum inside the divisor and does not drop the position", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("ЛСР");
    put(ws, 1, [[1, "Форма 4я"], [2, "ЛОКАЛЬНАЯ СМЕТА № 12"]]);
    put(ws, 3, [[2, "Шифр"], [3, "Объем"], [11, "Количество"]]);
    put(ws, 4, Array.from({ length: 15 }, (_, index) => [index + 1, index + 1] as [number, number]));
    put(ws, 6, [[1, 75], [2, "ФирЕР33-04-009-06"], [3, "0,321 / (141+180)/1000"], [12, 40000], [15, 28.4]]);
    put(ws, 7, [[2, "Устройство покрытия"], [3, "1000 м2"]]);
    ws.getCell(8, 1).value = 76;
    ws.getCell(8, 2).value = "ФирЕР33-04-009-06";
    ws.getCell(8, 3).value = { formula: "0.15/(10+20)/100", result: 0.00005 };
    ws.getCell(8, 12).value = 15000;
    ws.getCell(8, 15).value = 8;
    put(ws, 9, [[2, "Устройство покрытия второе"], [3, "10 м"]]);
    put(ws, 10, [[1, 77], [2, "ФирЕР06-01-001-01"], [11, 2], [12, 8000], [15, 4]]);
    put(ws, 11, [[2, "Бетонная работа"], [3, "100 м3 бетона, бутобетона и железобетона в деле"]]);
    const report = await inspectLsrWorkbook(Buffer.from(await wb.xlsx.writeBuffer()));
    const written = report.positions.find((row) => row.currentTotal === 40000);
    expect(written).toMatchObject({ code: "ФирЕР33-04-009-06", normQuantity: 0.321, quantity: 321, laborHours: 28.4, unit: "м2" });
    const calculated = report.positions.find((row) => row.currentTotal === 15000);
    expect(calculated).toMatchObject({ normQuantity: 0.15, quantity: 1.5, laborHours: 8 });
    const concrete = report.positions.find((row) => row.name === "Бетонная работа");
    expect(concrete).toMatchObject({ normQuantity: 2, quantity: 200, currentTotal: 8000 });
    expect(report.positions.some((row) => row.quantity === 100 || row.quantity === 10000)).toBe(false);
  });

  it("reads payroll, machines and materials from the including block and shows the overlap", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("ЛСР");
    put(ws, 1, [[1, "Форма 4я"], [2, "ЛОКАЛЬНАЯ СМЕТА № 13"]]);
    put(ws, 3, [[2, "Шифр"], [3, "Объем"]]);
    put(ws, 4, Array.from({ length: 15 }, (_, index) => [index + 1, index + 1] as [number, number]));
    put(ws, 6, [[1, 1], [2, "ФЕР01-01-001"], [3, "1"], [12, 1000]]);
    put(ws, 7, [[2, "Работа"], [3, "м"]]);
    put(ws, 8, [[2, "Итого"], [12, 1600]]);
    put(ws, 9, [[2, "В том числе:"]]);
    put(ws, 10, [[2, "111% ФОТ (от 100) (Поз. 1)"], [12, 999]]);
    put(ws, 11, [[2, "ФОТ"], [12, 137]]);
    put(ws, 12, [[2, "Машины и механизмы"], [12, 234]]);
    put(ws, 13, [[2, "Материалы"], [12, 833]]);
    put(ws, 14, [[2, "Накладные расходы"], [12, 400]]);
    put(ws, 15, [[2, "Сметная прибыль"], [12, 200]]);
    put(ws, 16, [[2, "ВЗиС"], [12, 0]]);
    put(ws, 17, [[2, "ВСЕГО по смете"], [12, 1600]]);
    const report = await inspectLsrWorkbook(Buffer.from(await wb.xlsx.writeBuffer()));
    expect(report.positions).toHaveLength(1);
    expect(report.totals.find((line) => line.key === "fot")?.current).toBe(137);
    expect(report.totals.find((line) => line.key === "machines")?.current).toBe(234);
    expect(report.totals.find((line) => line.key === "materials")?.current).toBe(833);
    expect(report.totals.find((line) => line.key === "fot")?.current).not.toBe(999);
    const footer = {
      direct: report.totals.find((line) => line.key === "direct")?.current ?? null,
      laborPay: report.totals.find((line) => line.key === "fot")?.current ?? null,
      machines: report.totals.find((line) => line.key === "machines")?.current ?? null,
      materials: report.totals.find((line) => line.key === "materials")?.current ?? null,
      overhead: report.totals.find((line) => line.key === "overhead")?.current ?? null,
      profit: report.totals.find((line) => line.key === "profit")?.current ?? null,
      limited: report.totals.find((line) => line.key === "limited")?.current ?? null,
      grand: report.statedTotalCurrent,
    };
    const text = customerOrientationText(footer, null) ?? "";
    expect(text).toMatch(/не себестоимость/);
    expect(text).toMatch(/уже входящую в машины/);
    expect(text).toMatch(/расхождение/);
  });

  it("keeps a line whose volume breaks before a parenthetical sum and whose unit contains digits", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("ЛСР");
    put(ws, 1, [[1, "Форма 4я"], [2, "ЛОКАЛЬНАЯ СМЕТА № 14"]]);
    put(ws, 3, [[2, "Шифр"], [3, "Объем"]]);
    put(ws, 4, Array.from({ length: 15 }, (_, index) => [index + 1, index + 1] as [number, number]));
    put(ws, 6, [[1, 75], [2, "ФирЕР33-04-009-06"], [3, "0,321\n(141+180)/1000 "], [4, 100], [12, 115786], [15, 85.4]]);
    put(ws, 7, [
      [2, "Прокладка линии"],
      [3, "1 км линии (3 провода) при 10 опорах"],
      [4, 999],
      [5, 888],
      [12, 1],
      [15, 7],
    ]);
    const report = await inspectLsrWorkbook(Buffer.from(await wb.xlsx.writeBuffer()));
    expect(report.positions).toHaveLength(1);
    expect(report.positions[0]).toMatchObject({
      code: "ФирЕР33-04-009-06",
      name: "Прокладка линии",
      normQuantity: 0.321,
      normUnit: "1 км линии (3 провода) при 10 опорах",
      quantity: 0.321,
      currentTotal: 115786,
      laborHours: 85.4,
      operatorHours: 7,
    });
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
