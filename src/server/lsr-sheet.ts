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
  /** Worker hours from graph 15. Machinist hours are not included. */
  laborHours?: number;
  /** Machinist hours (ЗТм). Not added to worker hours and not a duration. */
  operatorHours?: number;
  /** Machine-hours of equipment operation (ЭМ), not ЗТм. */
  machineHours?: number;
};

export type LsrTotalLine = {
  key: "direct" | "materials" | "machines" | "fot" | "overhead" | "profit" | "limited" | "grand" | "laborHours" | "other";
  label: string;
  base: number | null;
  current: number | null;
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
  totals: LsrTotalLine[];
  laborHourSum: number;
  positionsWithHours: number;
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

/** Volume text. A formula cell keeps the written expression, not the tiny evaluated result. */
function readVolumeText(ws: ExcelJS.Worksheet, row: number, col: number): string {
  const value = ws.getRow(row).getCell(col).value;
  if (value && typeof value === "object" && "formula" in value && typeof value.formula === "string" && value.formula.trim()) {
    return value.formula.replace(/^=/, "").trim();
  }
  return ownText(ws, row, col).replace(/^=/, "").trim();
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

function ownCell(ws: ExcelJS.Worksheet, row: number, col: number): ExcelJS.CellValue {
  return ws.getRow(row).getCell(col).value;
}

function hourNumbers(value: ExcelJS.CellValue): number[] {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return [value];
  const raw = cellText(value).replace(/\u2212/g, "-");
  if (!raw) return [];
  const compact = raw.replace(/(\d)\s+(?=\d{3}(?:\D|$))/gu, "$1");
  return (compact.match(/\d+(?:[.,]\d+)?/gu) ?? [])
    .map((item) => Number(item.replace(",", ".")))
    .filter((item) => Number.isFinite(item) && item > 0);
}

function footerKey(label: string): LsrTotalLine["key"] | null {
  const text = fold(label);
  if (/^всего по смете(?:\s|$)/u.test(text)) return "grand";
  if (/итого прямые затраты/u.test(text)) return "direct";
  if (/материалы(?:\s|$)|материальн\p{L}*\s+ресурс|стоимость материал/u.test(text)) return "materials";
  if ((/эксплуатац\p{L}*\s+машин|машин\p{L}*\s+и\s+механизм/u.test(text)) && !/оплат/u.test(text)) return "machines";
  if (/%/.test(text) && /фот/u.test(text)) return null;
  if (/оплат\p{L}*\s+труд/u.test(text) && !/машин/u.test(text)) return "fot";
  if (/(?:^|\s)фот(?:\s|$)|фонд оплаты труда/u.test(text)) return "fot";
  if (/накладн/u.test(text)) return "overhead";
  if (/сметн\p{L}*\s+прибыл/u.test(text)) return "profit";
  if (/взис|временн\p{L}*\s+(?:здан|сооруж)|зимн|снегоборьб|автодорог|автомобильн\p{L}*\s+дорог|север/u.test(text)) return "limited";
  if (/^итоги по смете\b/u.test(text)) return "other";
  return null;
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
  const grouped = raw.replace(/^(-?\d{1,3}(?:\s\d{3})+)(?=,|\s|[^\d]|$)/u, (all) => all.replace(/\s/g, ""));
  const match = grouped.match(/^(-?\d+(?:[.,]\d+)?)/u);
  if (!match) return null;
  const number = Number(match[1].replace(",", "."));
  return Number.isFinite(number) ? number : null;
}

function looksLikeUnit(text: string): boolean {
  const value = text.replace(/\s+/g, " ").trim();
  if (!value || /%/.test(value)) return false;
  if (!/[a-zа-яё]/iu.test(value)) return false;
  if (isEstimateNoiseRow(value)) return false;
  if (/^(?:\d+\s+)?(?:км|м[23²³]?|шт|т|кг|га|компл)(?=\s|$)/iu.test(value) && value.length <= 180) return true;
  if (value.length > 48) return false;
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
  return /^\d{1,4}(?:\.\d{1,2})?(?:\s*[а-яa-zо])?$/iu.test(text.trim());
}

function isCipher(text: string): boolean {
  return /^(?:фир\s*)?(?:фссц|тссц|фсбц|фсэм|тсэм|гэсн|енир|фер|тер|ерм|ер|сц)(?:мр?|[а-я]{1,3})?(?=[\s.\-–]*\d)[\s.\-–]*\d/iu.test(fold(text));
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
  return /объ[её]м|форма\s*4/iu.test(joined);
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
  totals: LsrTotalLine[];
};

function sheetLooksLikeCashflow(ws: ExcelJS.Worksheet): boolean {
  const last = Math.min(ws.rowCount || 40, 40);
  const width = Math.min(sheetWidth(ws), 12);
  let text = "";
  for (let row = 1; row <= last && text.length < 2000; row += 1) {
    for (let col = 1; col <= width; col += 1) text += ` ${ownText(ws, row, col)}`;
  }
  return /бддс|движени\p{L}*\s+денежн/iu.test(text);
}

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
      totals: [],
    };
  }
  const width = sheetWidth(ws);
  const positions: LsrPosition[] = [];
  let sectionName = "";
  let currentWork = "";
  const last = Math.min(ws.rowCount || 8000, 8000);
  const altQuantity = quantityColumn(ws, columns, width);
  const pushPosition = (position: LsrPosition) => {
    if (position.isWorkItem) currentWork = position.name;
    else if (currentWork) position.workName = currentWork;
    positions.push(position);
  };
  for (let row = columns.row + 1; row <= last; row += 1) {
    if (rowMatch(ws, row, width, /итого\s+прямые\s+затрат/iu)) break;
    const section = rowMatch(ws, row, width, /^раздел\s+\d+\b/iu);
    if (section && !isItemIndex(ownText(ws, row, columns.index))) {
      sectionName = section;
      currentWork = "";
      continue;
    }
    const index = ownText(ws, row, columns.index);
    if (!isItemIndex(index)) continue;
    const head = ownText(ws, row, columns.text);
    if (!head || isEstimateNoiseRow(head) || isHourLabel(head)) continue;
    const taken = readPosition(ws, row, columns, last, altQuantity, index);
    if (!taken) continue;
    pushPosition({ ...taken, ...(sectionName ? { sectionName } : {}) });
    if (positions.length >= 5000) break;
  }
  const summary = readSummaryBlock(ws, columns, width, last);
  return {
    positions,
    lookedLikeEstimate: true,
    reason: positions.length
      ? ""
      : sheetLooksLikeCashflow(ws)
        ? "это не локальная смета: лист похож на БДДС, позиции сметы не читались"
        : "шапка 15 граф найдена, но нет позиций с количеством и единицей",
    statedTotalBase: summary.statedTotalBase,
    statedTotalCurrent: summary.statedTotalCurrent,
    totals: summary.totals,
  };
}

/** «100 м3» and «10 м» are the norm unit, not a quantity written on the name row. */
function isNormUnitOnly(text: string): boolean {
  const trimmed = text.replace(/\s+/g, " ").trim();
  const match = trimmed.match(/^(\d+)\s+(\S.*)$/u);
  if (!match) return false;
  const rest = match[2].replace(/м\s*[23²³]/giu, "м");
  if (/\d/u.test(rest)) return false;
  if (/^м(?:[23²³])?\b/iu.test(match[2])) return true;
  return looksLikeUnit(trimmed) && looksLikeUnit(match[2]);
}

function isHourLabel(text: string): boolean {
  const folded = fold(text);
  return /зтм|затрат\p{L}*\s+труда|машинист|чел\.?\s*[-.]?\s*ч|маш\.?\s*[-.]?\s*ч/u.test(folded);
}

/** A quantity column other than graph 3, when the header names it. */
function quantityColumn(ws: ExcelJS.Worksheet, columns: Form4Columns, width: number): number | null {
  const from = Math.max(1, columns.row - 8);
  let found = 0;
  for (let col = 1; col <= width; col += 1) {
    if (col === columns.volume || col === columns.currentTotal || col === columns.baseTotal || col === columns.labor || col === columns.rate) continue;
    let text = "";
    for (let row = from; row <= columns.row; row += 1) text += ` ${ownText(ws, row, col)}`;
    if (/количеств|кол-во|(?:^|\s)кол\./iu.test(fold(text)) && !/стоим|цен/u.test(fold(text))) found = col;
  }
  return found || null;
}

function headerMoneyColumn(ws: ExcelJS.Worksheet, columns: Form4Columns, width: number, pattern: RegExp): number | null {
  const from = Math.max(1, columns.row - 8);
  let found = 0;
  for (let col = 1; col <= width; col += 1) {
    if (col === columns.currentTotal || col === columns.baseTotal || col === columns.labor) continue;
    let text = "";
    for (let row = from; row <= columns.row; row += 1) text += ` ${ownText(ws, row, col)}`;
    if (pattern.test(fold(text))) found = col;
  }
  return found || null;
}

function splitHours(
  ws: ExcelJS.Worksheet,
  row: number,
  columns: Form4Columns,
  last: number,
): { labor?: number; operator?: number; machine?: number } {
  const cipherNums = hourNumbers(ownCell(ws, row, columns.labor));
  const nameNums = hourNumbers(ownCell(ws, row + 1, columns.labor));
  let labor = cipherNums[0];
  let operator = nameNums[0];
  let machine: number | undefined;
  const end = Math.min(last, row + 8);
  for (let cursor = row + 1; cursor <= end; cursor += 1) {
    if (isItemIndex(ownText(ws, cursor, columns.index))) break;
    const label = ownText(ws, cursor, columns.text);
    if (/^раздел\s+\d+\b/iu.test(label) || (label && isCipher(label)) || /итого\s+прямые\s+затрат/iu.test(label)) break;
    const folded = fold(label);
    const volumeText = ownText(ws, cursor, columns.volume);
    const nums = hourNumbers(ownCell(ws, cursor, columns.labor));
    if (/затрат\p{L}*\s+труда\s+рабоч/u.test(folded)) {
      if (labor == null && nums[0] != null) labor = nums[0];
    } else if (/зтм|затрат\p{L}*\s+труда\s+машин|машинист/u.test(folded) && !/рабоч/u.test(folded)) {
      if (nums[0] != null) operator = nums[0];
    } else if (/маш\.?\s*[-.]?\s*ч|эксплуатац\p{L}*\s+машин/u.test(`${folded} ${fold(volumeText)}`) && machine == null) {
      machine = leadingNumber(volumeText) ?? nums[0];
    }
  }
  return { labor, operator, machine };
}

function readPosition(
  ws: ExcelJS.Worksheet,
  row: number,
  columns: Form4Columns,
  last: number,
  altQuantity: number | null,
  index: string,
): LsrPosition | null {
  const head = ownText(ws, row, columns.text);
  const nextHead = ownText(ws, row + 1, columns.text);
  const nextIsIndex = isItemIndex(ownText(ws, row + 1, columns.index));
  const volumeText = readVolumeText(ws, row, columns.volume);
  const nextVolume = nextIsIndex ? "" : readVolumeText(ws, row + 1, columns.volume);
  let normQuantity = leadingNumber(volumeText);
  const ownRest = volumeText.replace(/^-?\d+(?:[.,]\d+)?\s*/u, "").trim();
  let unitText = looksLikeUnit(ownRest) ? ownRest : "";
  if ((normQuantity == null || normQuantity === 0) && nextVolume) {
    if (isNormUnitOnly(nextVolume)) {
      unitText = nextVolume;
    } else {
      const nextQuantity = leadingNumber(nextVolume);
      const nextRest = nextVolume.replace(/^-?\d+(?:[.,]\d+)?\s*/u, "").trim();
      if (nextQuantity != null && nextQuantity !== 0) {
        normQuantity = nextQuantity;
        if (looksLikeUnit(nextRest)) unitText = nextRest;
      }
    }
  }
  if (!unitText && looksLikeUnit(nextVolume)) unitText = nextVolume;
  if ((normQuantity == null || normQuantity === 0) && altQuantity) {
    const alt = leadingNumber(ownText(ws, row, altQuantity));
    if (alt != null && alt !== 0) normQuantity = alt;
  }
  if (normQuantity == null || normQuantity === 0 || !unitText) return null;
  const cipher = isCipher(head);
  const named = isNamedResource(head);
  let name = head;
  if (cipher && !named && nextHead && !nextIsIndex && !isCipher(nextHead) && !isEstimateNoiseRow(nextHead) && !isHourLabel(nextHead)) name = nextHead;
  if (!name) return null;
  const { factor, unit } = splitNormUnit(unitText);
  const quantity = roundTo(normQuantity * factor, 6);
  if (quantity === 0) return null;
  const currentTotal = money(ownCell(ws, row, columns.currentTotal));
  const baseTotal = money(ownCell(ws, row, columns.baseTotal)) ?? (nextIsIndex ? null : money(ownCell(ws, row + 1, columns.baseTotal)));
  const hours = splitHours(ws, row, columns, last);
  const baseRate = money(ownCell(ws, row, columns.rate));
  const rate = currentTotal != null
    ? roundTo(currentTotal / quantity, 2)
    : baseRate != null
      ? roundTo(baseRate / factor, 2)
      : 0;
  const kind = classifyForm4(cipher || named ? head : "", name, index);
  const code = head.slice(0, 80);
  const quantityBasis = factor === 1
    ? `${normQuantity} в единицах норматива «${unitText}», множитель 1, поэтому количество ${quantity} ${unit}. Первое число ячейки объёма — количество в этой единице, формула в скобках не второй множитель.`
    : `${normQuantity} × ${factor} (единица норматива «${unitText}») = ${quantity} ${unit}. Множитель взят из единицы под шифром, а не из формулы в ячейке объёма.`;
  return {
    code,
    name: name.slice(0, 240),
    unit,
    quantity,
    rate,
    ...(rate === 0 ? { rateMissing: true } : {}),
    ...(kind.isWorkItem ? { isWorkItem: true, workName: name.slice(0, 240) } : {}),
    ...(kind.resourceKind ? { resourceKind: kind.resourceKind } : {}),
    normUnit: unitText,
    normQuantity,
    quantityBasis,
    ...(baseTotal != null ? { baseTotal } : {}),
    ...(currentTotal != null ? { currentTotal } : {}),
    ...(hours.labor != null ? { laborHours: hours.labor } : {}),
    ...(hours.operator != null ? { operatorHours: hours.operator } : {}),
    ...(hours.machine != null ? { machineHours: hours.machine } : {}),
  };
}

function rowPlain(ws: ExcelJS.Worksheet, row: number, columns: Form4Columns): string {
  return ownText(ws, row, columns.text) || ownText(ws, row, columns.index);
}

/** NR, profit and limited costs only from the block after «В том числе:» and before «ВСЕГО». */
function readSummaryBlock(ws: ExcelJS.Worksheet, columns: Form4Columns, width: number, last: number): {
  totals: LsrTotalLine[];
  statedTotalBase: number | null;
  statedTotalCurrent: number | null;
} {
  let grandRow = 0;
  for (let row = columns.row + 1; row <= last; row += 1) {
    if (rowMatch(ws, row, width, /^всего по смете(?:\s|$)/iu)) grandRow = row;
  }
  if (!grandRow) return { totals: [], statedTotalBase: null, statedTotalCurrent: null };
  let including = 0;
  for (let row = grandRow - 1; row > columns.row; row -= 1) {
    if (/в том числе/iu.test(rowPlain(ws, row, columns))) {
      including = row;
      break;
    }
  }
  let totalRow = 0;
  for (let row = (including || grandRow) - 1; row > columns.row; row -= 1) {
    const label = rowPlain(ws, row, columns);
    if (/^итого(?:\s|$)/iu.test(label) && !/прямые|по (?:позиц|расценк|раздел)|накладн/iu.test(label)) {
      totalRow = row;
      break;
    }
  }
  const totals: LsrTotalLine[] = [];
  const picked = new Map<string, LsrTotalLine>();
  const from = including ? including + 1 : grandRow;
  for (let row = from; row < grandRow; row += 1) {
    const label = rowPlain(ws, row, columns);
    if (!label || /в том числе/iu.test(label)) continue;
    const key = footerKey(label);
    if (key === "fot" || key === "machines" || key === "materials") {
      picked.set(key, {
        key,
        label: label.slice(0, 180),
        base: money(ownCell(ws, row, columns.baseTotal)),
        current: money(ownCell(ws, row, columns.currentTotal)),
      });
      continue;
    }
    if (key !== "overhead" && key !== "profit" && key !== "limited") continue;
    totals.push({
      key,
      label: label.slice(0, 180),
      base: money(ownCell(ws, row, columns.baseTotal)),
      current: money(ownCell(ws, row, columns.currentTotal)),
    });
  }
  const componentUntil = including || grandRow;
  for (let row = Math.max(columns.row + 1, componentUntil - 25); row < componentUntil; row += 1) {
    if (isItemIndex(ownText(ws, row, columns.index))) continue;
    const label = rowPlain(ws, row, columns);
    const key = footerKey(label);
    if ((key !== "fot" && key !== "machines" && key !== "materials") || picked.has(key)) continue;
    picked.set(key, {
      key,
      label: label.slice(0, 180),
      base: money(ownCell(ws, row, columns.baseTotal)),
      current: money(ownCell(ws, row, columns.currentTotal)),
    });
  }
  const columnFallbacks: Array<[LsrTotalLine["key"], number | null]> = [
    ["fot", headerMoneyColumn(ws, columns, width, /оплат\p{L}*\s+труд/iu)],
    ["machines", headerMoneyColumn(ws, columns, width, /эксплуатац\p{L}*\s+машин|машин\p{L}*\s+и\s+механизм/iu)],
    ["materials", headerMoneyColumn(ws, columns, width, /материал/iu)],
  ];
  if (totalRow) {
    for (const [key, col] of columnFallbacks) {
      if (picked.has(key) || !col) continue;
      const current = money(ownCell(ws, totalRow, col));
      if (current == null) continue;
      picked.set(key, { key, label: key, base: null, current });
    }
  }
  for (const line of picked.values()) totals.push(line);
  const overhead = roundTo(totals.filter((line) => line.key === "overhead").reduce((sum, line) => sum + (line.current ?? 0), 0), 2);
  const profit = roundTo(totals.filter((line) => line.key === "profit").reduce((sum, line) => sum + (line.current ?? 0), 0), 2);
  const subtotal = totalRow ? money(ownCell(ws, totalRow, columns.currentTotal)) : null;
  const direct = subtotal == null ? null : roundTo(subtotal - overhead - profit, 2);
  if (direct != null) {
    totals.unshift({ key: "direct", label: "Прямые (Итого − накладные − прибыль)", base: null, current: direct });
  }
  const statedTotalBase = money(ownCell(ws, grandRow, columns.baseTotal));
  const statedTotalCurrent = money(ownCell(ws, grandRow, columns.currentTotal));
  totals.push({
    key: "grand",
    label: rowPlain(ws, grandRow, columns).slice(0, 180) || "ВСЕГО по смете",
    base: statedTotalBase,
    current: statedTotalCurrent,
  });
  const statedLabor = hourNumbers(ownCell(ws, grandRow, columns.labor))[0];
  if (statedLabor != null) {
    totals.push({ key: "laborHours", label: "Чел.-ч рабочих по строке ВСЕГО", base: null, current: statedLabor });
  }
  return { totals, statedTotalBase, statedTotalCurrent };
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
    totals: [],
    laborHourSum: 0,
    positionsWithHours: 0,
  };
}

function sumTotal(totals: LsrTotalLine[], key: LsrTotalLine["key"]): number | null {
  const rows = totals.filter((line) => line.key === key && line.current != null);
  if (!rows.length) return null;
  return roundTo(rows.reduce((sum, line) => sum + (line.current ?? 0), 0), 2);
}

function comparisonText(report: Omit<LsrInspect, "comparison">): string {
  if (!report.positions.length && report.reason) return report.reason;
  const direct = sumTotal(report.totals, "direct");
  const overhead = sumTotal(report.totals, "overhead");
  const profit = sumTotal(report.totals, "profit");
  const limited = sumTotal(report.totals, "limited");
  const block = roundTo((overhead ?? 0) + (profit ?? 0) + (limited ?? 0), 2);
  const withBlock = roundTo(report.positionsCurrentSum + block, 2);
  const lines = [`Сумма позиций в текущих ценах ${report.positionsCurrentSum} ₽.`];
  if (direct != null) {
    lines.push(`Прямые затраты по смете ${direct} ₽, расхождение позиций и прямых ${roundTo(report.positionsCurrentSum - direct, 2)} ₽.`);
  }
  if (overhead != null || profit != null || limited != null) {
    lines.push(`Накладные ${overhead ?? "нет"} ₽, прибыль ${profit ?? "нет"} ₽, лимитированные (ВЗиС, зима, снегоборьба, автодороги, север) ${limited ?? "нет"} ₽. Накладные и прибыль в смете заказчика считаются от ФОТ, не от прямых.`);
    lines.push(`Сумма позиций + накладные + прибыль + лимитированные = ${withBlock} ₽.`);
  }
  if (report.statedTotalCurrent == null) lines.push("Строка «ВСЕГО по смете» не найдена.");
  else lines.push(`«ВСЕГО по смете» ${report.statedTotalCurrent} ₽, расхождение сверки ${roundTo(withBlock - report.statedTotalCurrent, 2)} ₽.`);
  const statedLabor = sumTotal(report.totals, "laborHours");
  if (statedLabor != null) {
    lines.push(`Чел.-ч рабочих ${report.laborHourSum}, строка ВСЕГО ${statedLabor}, расхождение ${roundTo(report.laborHourSum - statedLabor, 2)}.`);
  }
  return lines.join(" ");
}

function hourStats(positions: LsrPosition[]): { laborHourSum: number; positionsWithHours: number } {
  return {
    laborHourSum: roundTo(positions.reduce((sum, position) => sum + (position.laborHours ?? 0), 0), 2),
    positionsWithHours: positions.filter((position) => (position.laborHours ?? 0) > 0 || (position.machineHours ?? 0) > 0).length,
  };
}

export function inspectLsrWorksheet(ws: ExcelJS.Worksheet): LsrInspect {
  const form4 = parseForm4Worksheet(ws);
  if (form4?.positions.length) {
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
      totals: form4.totals,
      ...hourStats(form4.positions),
    };
    return { ...report, comparison: comparisonText(report) };
  }
  const classic = parseLsrWorksheet(ws) ?? [];
  if (!classic.length && form4?.lookedLikeEstimate) {
    const report = {
      positions: [],
      lookedLikeEstimate: true,
      reason: form4.reason,
      statedTotalBase: form4.statedTotalBase,
      statedTotalCurrent: form4.statedTotalCurrent,
      positionsBaseSum: 0,
      positionsCurrentSum: 0,
      discrepancyBase: null,
      discrepancyCurrent: null,
      totals: form4.totals,
      ...hourStats([]),
    };
    return { ...report, comparison: comparisonText(report) };
  }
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
    totals: [],
    ...hourStats(classic),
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
    totals: sheets.flatMap((sheet) => sheet.totals),
    ...hourStats(positions),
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
  const lines = ["файл\tпозиций\tпозиций с чел.-ч\tсумма чел.-ч\tсумма позиций\tВСЕГО по смете\tсверка"];
  for (const name of names) {
    const report = await inspectLsrWorkbook(fs.readFileSync(path.join(directory, name)));
    const total = report.statedTotalCurrent == null ? "нет" : String(report.statedTotalCurrent);
    lines.push([
      name,
      report.positions.length,
      report.positionsWithHours,
      report.laborHourSum,
      report.positionsCurrentSum,
      total,
      report.comparison.replace(/\s+/g, " "),
    ].join("\t"));
  }
  return lines.join("\n");
}
