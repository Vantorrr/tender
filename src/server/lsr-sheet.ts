import type ExcelJS from "exceljs";
import { isEstimateNoiseRow, isNumericUnit } from "@/lib/estimate-noise";

export type LsrPosition = {
  code: string;
  name: string;
  unit: string;
  quantity: number;
  rate: number;
  rateMissing?: boolean;
  isWorkItem?: boolean;
  resourceKind?: "labor" | "equipment" | "material" | "other";
  sectionName?: string;
  workName?: string;
  /** Unit text under the cipher, for example «100 м3 грунта». */
  normUnit?: string;
  /** Quantity in that norm unit, before the multiplier. */
  normQuantity?: number;
  /** Why the stored quantity is the norm quantity times the unit multiplier. */
  quantityBasis?: string;
  /** Line total in base prices, graph 7. */
  baseTotal?: number;
  /** Line total in current prices, graph 12. */
  currentTotal?: number;
};

export type LsrInspect = {
  positions: LsrPosition[];
  lookedLikeEstimate: boolean;
  /** Set when the book looks like a local estimate but no priced line survived. */
  reason: string;
  statedTotalBase: number | null;
  statedTotalCurrent: number | null;
  positionsBaseSum: number;
  positionsCurrentSum: number;
  discrepancyBase: number | null;
  discrepancyCurrent: number | null;
  /** Sentence that always names the control total and the gap. */
  comparison: string;
};

type Columns = {
  code?: number;
  name?: number;
  unit?: number;
  quantity?: number;
  rate?: number;
  total?: number;
  dataStart: number;
};

function cellText(value: ExcelJS.CellValue): string {
  if (value == null) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value).replace(/\s+/g, " ").trim();
  }
  if (typeof value === "object") {
    if ("richText" in value && Array.isArray(value.richText)) {
      return value.richText.map((part) => part.text).join("").replace(/\s+/g, " ").trim();
    }
    if ("text" in value && value.text) return String(value.text).replace(/\s+/g, " ").trim();
    if ("result" in value && value.result != null) return cellText(value.result as ExcelJS.CellValue);
  }
  return "";
}

/** A measure is one number. Digits pulled out of a sentence are not a quantity. */
export function readMeasure(value: ExcelJS.CellValue): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const text = cellText(value);
  if (!text || /[a-zа-яё%+]/iu.test(text)) return null;
  const normalized = text.replace(/\s/g, "").replace(",", ".");
  if (!/^-?\d+(?:\.\d+)?$/u.test(normalized)) return null;
  const number = Number(normalized);
  return Number.isFinite(number) ? number : null;
}

function fold(text: string): string {
  return text.toLocaleLowerCase("ru-RU").replace(/ё/g, "е");
}

function ownText(ws: ExcelJS.Worksheet, row: number, col: number): string {
  const cell = ws.getRow(row).getCell(col);
  const direct = cellText(cell.value);
  if (direct) return direct;
  if (cell.master && cell.master !== cell) return cellText(cell.master.value);
  return "";
}

function columnText(ws: ExcelJS.Worksheet, row: number, col: number): string {
  return [0, 1]
    .map((offset) => ownText(ws, row + offset, col))
    .filter(Boolean)
    .join(" ");
}

function splitCipher(text: string): { code: string; name: string } {
  const match = text.match(/^((?:Фир)?(?:ФЕР|ТЕР|ГЭСН|ФССЦ|ТССЦ|ФСБЦ|ФСЭМ|ТСЭМ|ЕНиР|ЕР)[\w.\-–]*)\s+(.+)$/iu);
  if (!match) return { code: "", name: text };
  return { code: match[1], name: match[2].trim() };
}

function sheetWidth(ws: ExcelJS.Worksheet): number {
  const declared = Math.max(ws.columnCount || 0, ws.actualColumnCount || 0);
  return Math.min(Math.max(declared, 18), 90);
}

function detectColumns(ws: ExcelJS.Worksheet): Columns | null {
  const last = Math.min(ws.rowCount || 80, 80);
  const width = sheetWidth(ws);
  for (let row = 1; row <= last; row += 1) {
    const joined = fold(Array.from({ length: width }, (_, index) => ownText(ws, row, index + 1)).join(" "));
    if (!/наименован/u.test(joined)) continue;
    if (!/ед|количеств|кол-во|\bкол\.|объ[её]м/u.test(joined)) continue;
    const cols: Columns = { dataStart: row + 1 };
    for (let col = 1; col <= width; col += 1) {
      const text = fold(columnText(ws, row, col));
      if (!text) continue;
      if (!cols.name && /наименован/u.test(text) && !/обоснован|шифр/u.test(text)) cols.name = col;
      else if (!cols.code && /обоснован|шифр/u.test(text) && !/наименован/u.test(text)) cols.code = col;
      else if (!cols.name && /наименован/u.test(text)) cols.name = col;
      if (!cols.unit && /ед\.?\s*изм|единица\s+измер/u.test(text) && !/стоим|цен/u.test(text)) cols.unit = col;
      if (!cols.quantity && /объ[её]м|количеств|кол-во|(?:^|\s)кол\./u.test(text) && !/стоим|цен/u.test(text)) cols.quantity = col;
      if (!cols.rate && /стоим\p{L}*\s+единиц|на\s+единицу|цена\s+за\s+ед/u.test(text) && /всего/u.test(text) && !/оплат|машин|материал/u.test(text)) cols.rate = col;
      if (!cols.total && /общ\p{L}*\s+стоим/u.test(text) && /всего/u.test(text)) cols.total = col;
    }
    if (cols.name && /обоснован|шифр/u.test(fold(columnText(ws, row, cols.name))) && !cols.code) cols.code = cols.name;
    if (!cols.rate && cols.quantity) {
      for (let col = cols.quantity + 1; col <= cols.quantity + 6; col += 1) {
        const text = fold(columnText(ws, row, col));
        if (/всего/u.test(text) && /стоим|единиц/u.test(text) && !/оплат|машин|материал/u.test(text)) {
          cols.rate = col;
          break;
        }
      }
    }
    if (!cols.name || !cols.unit || !cols.quantity || !cols.rate) continue;
    const lsrShape = /обоснован|шифр/u.test(joined) && /стоимост\p{L}*\s+единиц|на\s+единицу/u.test(joined);
    if (!lsrShape) continue;
    let start = row + 1;
    for (let probe = row + 1; probe <= row + 4; probe += 1) {
      const probeText = fold(Array.from({ length: 8 }, (_, index) => cellText(ws.getRow(probe).getCell(index + 1).value)).join(" "));
      if (/всего|оплат|эксплуатац|^[\d\s]+$/u.test(probeText) && !/фер|гэсн|тер/u.test(probeText)) start = probe + 1;
    }
    cols.dataStart = start;
    return cols;
  }
  return null;
}

function roundTo(value: number, digits: number): number {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

function money(value: ExcelJS.CellValue): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const raw = cellText(value).replace(/\u2212/g, "-").trim();
  if (!raw) return null;
  const compact = raw.replace(/(\d)\s+(?=\d{3}(?:\D|$))/gu, "$1");
  const match = compact.match(/-?\d+(?:[.,]\d+)?/u);
  if (!match) return null;
  const number = Number(match[0].replace(",", "."));
  return Number.isFinite(number) ? number : null;
}

function leadingNumber(text: string): number | null {
  const raw = text.replace(/\u2212/g, "-").trim();
  const match = raw.match(/^(-?\d+(?:[.,]\d+)?)/u);
  if (!match) return null;
  const number = Number(match[1].replace(",", "."));
  return Number.isFinite(number) ? number : null;
}

function looksLikeUnit(text: string): boolean {
  const value = text.replace(/\s+/g, " ").trim();
  if (!value || value.length > 48 || /%/.test(value)) return false;
  if (!/[a-zа-яё]/iu.test(value)) return false;
  if (isEstimateNoiseRow(value)) return false;
  return value.split(" ").length <= 6;
}

function splitNormUnit(raw: string): { factor: number; unit: string } {
  const text = raw.replace(/\s+/g, " ").trim();
  const match = text.match(/^(\d+)\s*([A-Za-zА-Яа-яЁё].*)$/u);
  if (!match) return { factor: 1, unit: text };
  const factor = Number(match[1]);
  if (!Number.isFinite(factor) || factor <= 0) return { factor: 1, unit: text };
  return { factor, unit: match[2].trim() };
}

function isItemIndex(text: string): boolean {
  return /^\d{1,4}(?:\s*о)?$/iu.test(text.trim());
}

function isCipher(text: string): boolean {
  return /^(?:фир)?(?:фер|тер|гэсн|енир|ерм?|фссц|тссц|фсбц|фсэм|тсэм|сц)[\w.\-–]*/iu.test(fold(text));
}

function isNamedResource(text: string): boolean {
  return /^(?:прейскурант|интернет-ресурс)/iu.test(text.trim());
}

type Form4Columns = {
  row: number;
  index: number;
  text: number;
  volume: number;
  rate: number;
  baseTotal: number;
  currentTotal: number;
  labor: number;
};

function graphColumns(ws: ExcelJS.Worksheet, row: number, width: number): Map<number, number> | null {
  const found = new Map<number, number>();
  for (let col = 1; col <= width; col += 1) {
    const text = ownText(ws, row, col).replace(/\s/g, "");
    if (!/^\d{1,2}$/u.test(text)) continue;
    const number = Number(text);
    if (number >= 1 && number <= 15 && !found.has(number)) found.set(number, col);
  }
  const needed = [1, 2, 3, 4, 7, 12, 15];
  if (!needed.every((number) => found.has(number))) return null;
  let previous = 0;
  for (const number of needed) {
    const col = found.get(number)!;
    if (col <= previous) return null;
    previous = col;
  }
  return found;
}

function headerAround(ws: ExcelJS.Worksheet, row: number, width: number): boolean {
  const from = Math.max(1, row - 8);
  const to = Math.min(row + 2, ws.rowCount || row);
  let joined = "";
  for (let probe = from; probe <= to; probe += 1) {
    joined += ` ${Array.from({ length: width }, (_, index) => ownText(ws, probe, index + 1)).join(" ")}`;
  }
  return /объ[её]м|шифр|форма\s*4|наименован/iu.test(joined);
}

function detectForm4(ws: ExcelJS.Worksheet): Form4Columns | null {
  const width = sheetWidth(ws);
  const last = Math.min(ws.rowCount || 120, 120);
  for (let row = 1; row <= last; row += 1) {
    const numbers = graphColumns(ws, row, width);
    if (!numbers || !headerAround(ws, row, width)) continue;
    return {
      row,
      index: numbers.get(1)!,
      text: numbers.get(2)!,
      volume: numbers.get(3)!,
      rate: numbers.get(4)!,
      baseTotal: numbers.get(7)!,
      currentTotal: numbers.get(12)!,
      labor: numbers.get(15)!,
    };
  }
  return null;
}

function sheetMentionsLocalEstimate(ws: ExcelJS.Worksheet): boolean {
  const width = Math.min(sheetWidth(ws), 20);
  const last = Math.min(ws.rowCount || 40, 40);
  let joined = "";
  for (let row = 1; row <= last; row += 1) {
    joined += ` ${Array.from({ length: width }, (_, index) => ownText(ws, row, index + 1)).join(" ")}`;
  }
  const folded = fold(joined);
  return /форма\s*4/u.test(folded) && /локальн\p{L}*\s+смет/u.test(folded);
}

function rowMatch(ws: ExcelJS.Worksheet, row: number, width: number, pattern: RegExp): string {
  for (let col = 1; col <= width; col += 1) {
    const text = ownText(ws, row, col);
    if (pattern.test(text)) return text;
  }
  return "";
}

function classifyForm4(code: string, name: string, index: string): Pick<LsrPosition, "isWorkItem" | "resourceKind"> {
  const folded = fold(code);
  if (/^прейскурант|^фирсц|(?:^|фир)сц|^фссц|^тссц|^фсбц/.test(folded)) return { resourceKind: "material" };
  if (/(?:^|\s)о$/iu.test(index.trim()) || /^интернет-ресурс/iu.test(code) || /^интернет-ресурс/iu.test(name)) {
    return { resourceKind: "other" };
  }
  if (/^(?:фир)?(?:фер|тер|гэсн|енир|ер)/.test(folded)) return { isWorkItem: true };
  return {};
}

type Form4Sheet = {
  positions: LsrPosition[];
  lookedLikeEstimate: boolean;
  reason: string;
  statedTotalBase: number | null;
  statedTotalCurrent: number | null;
};

function parseForm4Worksheet(ws: ExcelJS.Worksheet): Form4Sheet | null {
  const columns = detectForm4(ws);
  const mentioned = sheetMentionsLocalEstimate(ws);
  if (!columns && !mentioned) return null;
  if (!columns) {
    return {
      positions: [],
      lookedLikeEstimate: true,
      reason: "в файле есть «Форма 4я» и «Локальная смета», но строка номеров граф 1–15 не найдена",
      statedTotalBase: null,
      statedTotalCurrent: null,
    };
  }
  const width = sheetWidth(ws);
  const positions: LsrPosition[] = [];
  let sectionName = "";
  let statedTotalBase: number | null = null;
  let statedTotalCurrent: number | null = null;
  const last = Math.min(ws.rowCount || 8000, 8000);
  for (let row = columns.row + 1; row <= last; row += 1) {
    const section = rowMatch(ws, row, width, /^раздел\s+\d+\b/iu);
    if (section && !isItemIndex(ownText(ws, row, columns.index))) {
      sectionName = section;
      continue;
    }
    if (rowMatch(ws, row, width, /^всего по смете(?:\s|$)/iu)) {
      statedTotalBase = money(ws.getRow(row).getCell(columns.baseTotal).value);
      statedTotalCurrent = money(ws.getRow(row).getCell(columns.currentTotal).value);
      continue;
    }
    const index = ownText(ws, row, columns.index);
    if (!isItemIndex(index)) continue;
    const head = ownText(ws, row, columns.text);
    if (!head || isEstimateNoiseRow(head)) continue;
    const normQuantity = leadingNumber(ownText(ws, row, columns.volume));
    if (normQuantity == null || normQuantity === 0) continue;
    const nextHead = ownText(ws, row + 1, columns.text);
    const nextUnit = ownText(ws, row + 1, columns.volume);
    const cipher = isCipher(head);
    const named = isNamedResource(head);
    let name = head;
    if (cipher && !named && nextHead && !isCipher(nextHead) && !isEstimateNoiseRow(nextHead) && !isItemIndex(ownText(ws, row + 1, columns.index))) {
      name = nextHead;
    }
    const normUnit = looksLikeUnit(nextUnit) ? nextUnit : "";
    if (!name || !normUnit) continue;
    const { factor, unit } = splitNormUnit(normUnit);
    const quantity = roundTo(normQuantity * factor, 6);
    if (quantity === 0) continue;
    const currentTotal = money(ws.getRow(row).getCell(columns.currentTotal).value);
    const baseTotal = money(ws.getRow(row).getCell(columns.baseTotal).value);
    const baseRate = money(ws.getRow(row).getCell(columns.rate).value);
    const rate = currentTotal != null
      ? roundTo(currentTotal / quantity, 2)
      : baseRate != null
        ? roundTo(baseRate / factor, 2)
        : 0;
    const kind = classifyForm4(cipher || named ? head : "", name, index);
    const code = cipher ? head : (kind.resourceKind === "other" ? "О" : head.slice(0, 48));
    const quantityBasis = factor === 1
      ? `${normQuantity} в единицах норматива «${normUnit}», множитель 1, поэтому количество ${quantity} ${unit}. Первое число ячейки объёма — количество в этой единице, формула в скобках не второй множитель.`
      : `${normQuantity} × ${factor} (единица норматива «${normUnit}») = ${quantity} ${unit}. Множитель взят из единицы под шифром, а не из формулы в ячейке объёма.`;
    if (kind.isWorkItem) {
      positions.push({
        code,
        name: name.slice(0, 240),
        unit,
        quantity,
        rate,
        ...(rate === 0 ? { rateMissing: true } : {}),
        isWorkItem: true,
        ...(sectionName ? { sectionName } : {}),
        workName: name.slice(0, 240),
        normUnit,
        normQuantity,
        quantityBasis,
        ...(baseTotal != null ? { baseTotal } : {}),
        ...(currentTotal != null ? { currentTotal } : {}),
      });
    } else {
      positions.push({
        code,
        name: name.slice(0, 240),
        unit,
        quantity,
        rate,
        ...(rate === 0 ? { rateMissing: true } : {}),
        ...(kind.resourceKind ? { resourceKind: kind.resourceKind } : {}),
        ...(sectionName ? { sectionName } : {}),
        normUnit,
        normQuantity,
        quantityBasis,
        ...(baseTotal != null ? { baseTotal } : {}),
        ...(currentTotal != null ? { currentTotal } : {}),
      });
    }
    if (positions.length >= 2000) break;
  }
  return {
    positions,
    lookedLikeEstimate: true,
    reason: positions.length
      ? ""
      : "шапка 15 граф найдена, но нет позиций с количеством и единицей",
    statedTotalBase,
    statedTotalCurrent,
  };
}

function resourceKind(name: string, unit: string): LsrPosition["resourceKind"] | undefined {
  if (/чел\.?\s*[-.]?\s*ч|затрат\p{L}*\s+труда\s+рабоч/iu.test(`${name} ${unit}`)) return "labor";
  if (/маш\.?\s*[-.]?\s*ч|затрат\p{L}*\s+труда\s+машин/iu.test(`${name} ${unit}`)) return "equipment";
  return undefined;
}

/** 15-column local estimate. Null when the sheet is not that form. */
export function parseLsrWorksheet(ws: ExcelJS.Worksheet): LsrPosition[] | null {
  const columns = detectColumns(ws);
  if (!columns?.name || !columns.unit || !columns.quantity) return null;
  const positions: LsrPosition[] = [];
  let sectionName = "";
  let workName = "";
  const last = Math.min(ws.rowCount || 5000, 5000);
  for (let row = columns.dataStart; row <= last; row += 1) {
    const nameCell = cellText(ws.getRow(row).getCell(columns.name).value);
    const codeCell = columns.code && columns.code !== columns.name
      ? cellText(ws.getRow(row).getCell(columns.code).value)
      : "";
    if (/^раздел\b/iu.test(nameCell) && !codeCell) {
      sectionName = nameCell;
      workName = "";
      continue;
    }
    const combined = codeCell && codeCell !== nameCell ? { code: codeCell, name: nameCell } : splitCipher(nameCell || codeCell);
    const name = combined.name.trim();
    const code = combined.code.trim();
    if (!name || /^наименован/iu.test(name)) continue;
    if (isEstimateNoiseRow(name, code)) continue;
    const unit = cellText(ws.getRow(row).getCell(columns.unit).value);
    if (!unit || isNumericUnit(unit)) continue;
    const quantity = readMeasure(ws.getRow(row).getCell(columns.quantity).value);
    if (quantity == null || quantity === 0) continue;
    const priced = columns.rate ? readMeasure(ws.getRow(row).getCell(columns.rate).value) : null;
    const total = columns.total ? readMeasure(ws.getRow(row).getCell(columns.total).value) : null;
    const rate = priced != null && priced > 0
      ? priced
      : total != null && quantity !== 0
        ? Math.round((total / quantity) * 100) / 100
        : 0;
    const kind = resourceKind(name, unit);
    const work = !kind && /^(?:ФЕР|ТЕР|ГЭСН|ЕНиР)/iu.test(code);
    if (work) workName = name;
    positions.push({
      code: code || "ЛСР",
      name: name.slice(0, 240),
      unit,
      quantity,
      rate,
      ...(rate <= 0 ? { rateMissing: true } : {}),
      ...(work ? { isWorkItem: true } : {}),
      ...(kind ? { resourceKind: kind } : {}),
      ...(sectionName ? { sectionName } : {}),
      ...(workName ? { workName } : {}),
    });
    if (positions.length >= 2000) break;
  }
  return positions.length ? positions : null;
}

function emptyInspect(reason = ""): LsrInspect {
  return {
    positions: [],
    lookedLikeEstimate: false,
    reason,
    statedTotalBase: null,
    statedTotalCurrent: null,
    positionsBaseSum: 0,
    positionsCurrentSum: 0,
    discrepancyBase: null,
    discrepancyCurrent: null,
    comparison: "",
  };
}

function comparisonText(report: Omit<LsrInspect, "comparison">): string {
  if (!report.positions.length && report.reason) return report.reason;
  if (report.statedTotalCurrent == null) {
    return report.positions.length
      ? "Строка «ВСЕГО по смете» не найдена, сверить итог с суммой позиций нельзя."
      : "";
  }
  const gap = report.discrepancyCurrent ?? 0;
  return `Сумма позиций в текущих ценах ${report.positionsCurrentSum} ₽, «ВСЕГО по смете» ${report.statedTotalCurrent} ₽, расхождение ${gap} ₽.`;
}

export function inspectLsrWorksheet(ws: ExcelJS.Worksheet): LsrInspect {
  const form4 = parseForm4Worksheet(ws);
  if (form4?.positions.length || form4?.lookedLikeEstimate) {
    const positionsBaseSum = roundTo(form4.positions.reduce((sum, position) => sum + (position.baseTotal ?? 0), 0), 2);
    const positionsCurrentSum = roundTo(form4.positions.reduce((sum, position) => sum + (position.currentTotal ?? 0), 0), 2);
    const discrepancyBase = form4.statedTotalBase == null ? null : roundTo(positionsBaseSum - form4.statedTotalBase, 2);
    const discrepancyCurrent = form4.statedTotalCurrent == null ? null : roundTo(positionsCurrentSum - form4.statedTotalCurrent, 2);
    const report = {
      positions: form4.positions,
      lookedLikeEstimate: true,
      reason: form4.reason,
      statedTotalBase: form4.statedTotalBase,
      statedTotalCurrent: form4.statedTotalCurrent,
      positionsBaseSum,
      positionsCurrentSum,
      discrepancyBase,
      discrepancyCurrent,
    };
    return { ...report, comparison: comparisonText(report) };
  }
  const classic = parseLsrWorksheet(ws) ?? [];
  const report = {
    positions: classic,
    lookedLikeEstimate: false,
    reason: "",
    statedTotalBase: null,
    statedTotalCurrent: null,
    positionsBaseSum: 0,
    positionsCurrentSum: 0,
    discrepancyBase: null,
    discrepancyCurrent: null,
  };
  return { ...report, comparison: "" };
}

export async function inspectLsrWorkbook(buf: Buffer): Promise<LsrInspect> {
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ExcelJS.Buffer);
  const sheets = wb.worksheets.map((ws) => inspectLsrWorksheet(ws));
  if (!sheets.length) return emptyInspect("в книге нет листов");
  const positions = sheets.flatMap((sheet) => sheet.positions);
  const lookedLikeEstimate = sheets.some((sheet) => sheet.lookedLikeEstimate);
  const reason = positions.length ? "" : sheets.map((sheet) => sheet.reason).filter(Boolean).join("; ");
  const statedSheets = sheets.filter((sheet) => sheet.statedTotalCurrent != null || sheet.statedTotalBase != null);
  const statedTotalBase = statedSheets.some((sheet) => sheet.statedTotalBase != null)
    ? roundTo(statedSheets.reduce((sum, sheet) => sum + (sheet.statedTotalBase ?? 0), 0), 2)
    : null;
  const statedTotalCurrent = statedSheets.some((sheet) => sheet.statedTotalCurrent != null)
    ? roundTo(statedSheets.reduce((sum, sheet) => sum + (sheet.statedTotalCurrent ?? 0), 0), 2)
    : null;
  const positionsBaseSum = roundTo(positions.reduce((sum, position) => sum + (position.baseTotal ?? 0), 0), 2);
  const positionsCurrentSum = roundTo(positions.reduce((sum, position) => sum + (position.currentTotal ?? 0), 0), 2);
  const report = {
    positions,
    lookedLikeEstimate,
    reason: positions.length ? "" : reason || (lookedLikeEstimate ? "не удалось разобрать позиции локальной сметы" : ""),
    statedTotalBase,
    statedTotalCurrent,
    positionsBaseSum,
    positionsCurrentSum,
    discrepancyBase: statedTotalBase == null ? null : roundTo(positionsBaseSum - statedTotalBase, 2),
    discrepancyCurrent: statedTotalCurrent == null ? null : roundTo(positionsCurrentSum - statedTotalCurrent, 2),
  };
  return { ...report, comparison: comparisonText(report) };
}

export async function parseLsrWorkbook(buf: Buffer): Promise<LsrPosition[]> {
  return (await inspectLsrWorkbook(buf)).positions;
}

export async function reportLsrDirectory(directory: string): Promise<string> {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const names = fs.readdirSync(directory).filter((name) => /\.xlsx$/i.test(name)).sort((a, b) => a.localeCompare(b, "ru"));
  const lines = ["файл\tпозиций\tсумма позиций\tВСЕГО по смете\tрасхождение"];
  for (const name of names) {
    const report = await inspectLsrWorkbook(fs.readFileSync(path.join(directory, name)));
    const total = report.statedTotalCurrent == null ? "нет" : String(report.statedTotalCurrent);
    const gap = report.discrepancyCurrent == null ? "нет" : String(report.discrepancyCurrent);
    lines.push([name, report.positions.length, report.positionsCurrentSum, total, gap].join("\t"));
  }
  return lines.join("\n");
}
