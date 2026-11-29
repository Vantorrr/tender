/**
 * Read ЗТ and machine-hour totals from a Grand Smeta workbook.
 * The rows stay out of the calculation: they only feed GPR duration.
 */
import * as XLSX from "xlsx";
import { foldStageKey, type EstimateNormHours } from "@/lib/estimate-norm-hours";

const WORK_CODE = /^(?:ЕНиР|ФЕР|ТЕР|ГЭСН)(?:м)?/iu;

function text(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string") return value.replace(/\s+/g, " ").trim();
  if (typeof value === "object" && "w" in value && typeof value.w === "string") return value.w.replace(/\s+/g, " ").trim();
  return "";
}

function positive(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string") {
    const parsed = Number(value.replace(/\s/g, "").replace(",", "."));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function columnIndex(row: unknown[], pattern: RegExp): number {
  return row.findIndex((cell) => pattern.test(text(cell).toLocaleLowerCase("ru-RU")));
}

/**
 * Quantity column from the header, not a fixed index.
 * ГРАНД-Смета puts «на единицу» under «Количество» and the total in the next
 * «всего» cell. The total is the one that belongs to the duration.
 */
function findHourColumns(rows: unknown[][]): { name: number; unit: number; qty: number; code: number; label: number } | null {
  const limit = Math.min(rows.length, 80);
  for (let index = 0; index < limit; index += 1) {
    const row = rows[index] ?? [];
    const joined = row.map((cell) => text(cell)).join(" ").toLocaleLowerCase("ru-RU");
    if (!/наименован/.test(joined) || !/количеств|кол-во|кол\./u.test(joined)) continue;
    const name = columnIndex(row, /наименован/);
    const unit = columnIndex(row, /единиц/);
    const qtyHeader = columnIndex(row, /количеств|кол-во|кол\./u);
    const code = columnIndex(row, /обоснован|шифр/);
    const label = columnIndex(row, /№|п\/п/);
    if (name < 0 || qtyHeader < 0) continue;
    const nextHeader = row.findIndex((cell, cellIndex) => cellIndex > qtyHeader && text(cell).length > 0);
    const sub = [1, 2, 3].map((offset) => rows[index + offset] ?? []).find((candidate) =>
      candidate.some((cell) => /всего/u.test(text(cell).toLocaleLowerCase("ru-RU")))
    ) ?? [];
    let qty = qtyHeader;
    const end = nextHeader > qtyHeader ? nextHeader : row.length;
    for (let cellIndex = end - 1; cellIndex >= qtyHeader; cellIndex -= 1) {
      if (/всего/u.test(text(sub[cellIndex]).toLocaleLowerCase("ru-RU"))) {
        qty = cellIndex;
        break;
      }
    }
    return {
      name,
      unit: unit >= 0 ? unit : name + 1,
      qty,
      code: code >= 0 ? code : Math.max(0, name - 1),
      label: label >= 0 ? label : 0,
    };
  }
  return null;
}

function hoursFromRows(rows: unknown[][], columns: { name: number; unit: number; qty: number; code: number; label: number }, totals: Map<string, EstimateNormHours>) {
  let section = "";
  let work = "";
  for (const raw of rows) {
    const row = Array.isArray(raw) ? raw : [];
    const label = text(row[columns.label]);
    const code = text(row[columns.code]);
    const name = text(row[columns.name]).slice(0, 240);
    const unit = text(row[columns.unit]);
    if (/^раздел\s/iu.test(label) || /^раздел\s/iu.test(name)) {
      section = /^раздел\s/iu.test(name) ? name : label;
      work = "";
      continue;
    }
    if (/^\d+$/u.test(label) && WORK_CODE.test(code) && name) {
      work = name;
      continue;
    }
    if (!section || !work) continue;
    const quantity = positive(row[columns.qty]);
    if (quantity == null) continue;
    const folded = name.toLocaleLowerCase("ru-RU");
    const key = foldStageKey(section, work);
    const slot = totals.get(key) ?? { sectionName: section, workName: work, laborHours: 0, machineHours: 0 };
    if (folded === "зт" || folded === "затраты труда рабочих") slot.laborHours += quantity;
    else if (/маш/iu.test(unit) && /ч/iu.test(unit)) slot.machineHours += quantity;
    totals.set(key, slot);
  }
}

export function readEstimateNormHours(bytes: Buffer): EstimateNormHours[] {
  const book = XLSX.read(bytes, { type: "buffer" });
  const totals = new Map<string, EstimateNormHours>();
  for (const sheetName of book.SheetNames) {
    const sheet = book.Sheets[sheetName];
    if (!sheet) continue;
    const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true, defval: "" });
    const columns = findHourColumns(rows);
    if (!columns) continue;
    hoursFromRows(rows, columns, totals);
  }
  return [...totals.values()].filter((row) => row.laborHours > 0 || row.machineHours > 0);
}
