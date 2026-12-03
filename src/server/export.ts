import fs from "node:fs";
import path from "node:path";
import fontkit from "@pdf-lib/fontkit";
import ExcelJS from "exceljs";
import { PDFDocument, rgb } from "pdf-lib";
import {
  calculationTotals,
  positionLineSum,
  roundMoney,
  sourceEstimateTotals,
} from "@/lib/calc-math";
import { formatNumber, formatQuantity, plainPositionName, positionHeading, roundQuantity, splitSignedQuantity, visiblePositionCode } from "@/lib/format";
import { humanizeIssues } from "@/lib/issue-text";
import { buildHierarchicalEstimate } from "@/lib/hierarchical-estimate";
import {
  resolveResourceDimensions,
  type ResolvedResourceDims,
} from "@/lib/resource-dimensions";
import { EXCEL_RESOURCE_SCHEDULE_DEFAULTS } from "@/lib/resource-schedule-model";
import { readAppData } from "@/server/db";
import { isApprovalBanner } from "@/lib/estimate-noise";
import { estimateKey, parseGrandBuffer } from "@/server/grand-smeta";
import { stageDayList } from "@/lib/plan-from-gpr";

function columnLetter(column: number): string {
  let n = column;
  let result = "";
  while (n > 0) {
    const remainder = (n - 1) % 26;
    result = String.fromCharCode(65 + remainder) + result;
    n = Math.floor((n - 1) / 26);
  }
  return result;
}

/** Make exports readable as working spreadsheets: frozen header, filters, formats and row rhythm. */
function formatWorksheet(
  worksheet: ExcelJS.Worksheet,
  options: { currencyColumns?: number[]; dateColumns?: number[]; numberColumns?: number[] } = {}
) {
  const lastColumn = Math.max(worksheet.columnCount, 1);
  worksheet.views = [{ state: "frozen", ySplit: 1 }];
  if (worksheet.rowCount > 1) {
    worksheet.autoFilter = {
      from: "A1",
      to: `${columnLetter(lastColumn)}1`,
    };
  }

  const header = worksheet.getRow(1);
  header.height = 28;
  header.font = { name: "Arial", size: 10, bold: true, color: { argb: "FFFFFFFF" } };
  header.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF183A57" } };
  header.alignment = { vertical: "middle", horizontal: "left", wrapText: true };
  header.border = { bottom: { style: "medium", color: { argb: "FFB86B2B" } } };

  for (let rowIndex = 2; rowIndex <= worksheet.rowCount; rowIndex += 1) {
    const row = worksheet.getRow(rowIndex);
    row.height = 21;
    row.alignment = { vertical: "middle", wrapText: true };
    if (rowIndex % 2 === 0) {
      row.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF4F7F9" } };
    }
    row.border = { bottom: { style: "hair", color: { argb: "FFD9E1E7" } } };
  }

  for (const column of options.currencyColumns ?? []) {
    worksheet.getColumn(column).numFmt = '#,##0.00;[Red]-#,##0.00;–';
  }
  for (const column of options.dateColumns ?? []) {
    worksheet.getColumn(column).numFmt = "dd.mm.yyyy";
  }
  for (const column of options.numberColumns ?? []) {
    worksheet.getColumn(column).numFmt = "#,##0.###;[Red]-#,##0.###;–";
  }
}

function fontBytes(bold = false): Uint8Array {
  const configured = process.env.PDF_FONT_PATH?.trim();
  const candidates = [
    ...(configured ? [configured] : []),
    bold
      ? "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf"
      : "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
    "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
  ];
  const file = candidates.find((candidate) => fs.existsSync(candidate));
  if (!file) {
    throw new Error(
      "Для PDF не найден шрифт с кириллицей. Установите fonts-noto-core или задайте PDF_FONT_PATH."
    );
  }
  return new Uint8Array(fs.readFileSync(path.resolve(file)));
}

function partialTag(incomplete: boolean): string {
  return incomplete ? " PARTIAL" : "";
}

function isResourceDraftExport(calc: {
  kind?: string;
  immutable?: boolean;
  costSummary?: { resourceSlices?: unknown; method?: string } | null;
}): boolean {
  if (calc.immutable || calc.kind === "customer_original") return false;
  return Boolean(
    calc.costSummary?.resourceSlices ||
      (calc.kind === "resource_draft" &&
        calc.costSummary?.method?.includes("resource-schedule"))
  );
}

function appendOfficialCommercialRows(
  ws: ExcelJS.Worksheet,
  calc: { kind?: string; immutable?: boolean; costSummary?: { reserve: number; C: number; priceExVat: number } | null },
  rollupTotal: number,
) {
  const summary = calc.costSummary;
  if (!summary || calc.immutable || calc.kind === "customer_original") return;
  if ((summary.reserve ?? 0) === 0 && Math.abs(summary.priceExVat - rollupTotal) <= 0.009) return;
  ws.addRow({ code: "RESERVE", name: "Непредвиденные", sum: summary.reserve });
  ws.addRow({ code: "C_FULL", name: "Полная себестоимость", sum: summary.C });
  ws.addRow({ code: "PRICE_EX_VAT", name: "Цена без НДС", sum: summary.priceExVat });
}

export async function buildCalculationXlsx(calcId: string): Promise<Buffer> {
  const data = readAppData();
  const calc = data.calculations.find((c) => c.id === calcId);
  if (!calc) throw new Error("Расчёт не найден");

  const wb = new ExcelJS.Workbook();
  wb.creator = "истройка";
  const ws = wb.addWorksheet("Расчёт");
  ws.columns = [
    { header: "Код", key: "code", width: 22 },
    { header: "Наименование", key: "name", width: 42 },
    { header: "Ед.", key: "unit", width: 10 },
    { header: "Кол-во", key: "qty", width: 12 },
    { header: "Расценка", key: "rate", width: 14 },
    { header: "Сумма", key: "sum", width: 16 },
    { header: "Разница", key: "difference", width: 12 },
  ];
  ws.getRow(1).font = { bold: true };

  const factor = calc.scenarioFactor || 1;
  const statementRows = calc.positions.filter((position) => position.costRole === "customer_source");
  for (const p of calc.positions) {
    if (p.costRole === "customer_source") continue;
    if (p.isWorkItem && calc.kind !== "customer_original") {
      ws.addRow({
        code: visiblePositionCode(p.code),
        name: `${plainPositionName(p.name)} (объём работы; ставка ресурса не применяется)`,
        unit: p.unit,
        qty: roundQuantity(Math.abs(p.quantity), 2),
        difference: p.quantity < 0 ? roundQuantity(p.quantity, 2) : null,
        rate: null,
        sum: null,
      });
      continue;
    }
    const sum = p.rateMissing ? null : positionLineSum(p, factor);
    ws.addRow({
      code: visiblePositionCode(p.code),
      name: plainPositionName(p.name),
      unit: p.unit,
      qty: roundQuantity(Math.abs(p.quantity), 2),
      difference: p.quantity < 0 ? roundQuantity(p.quantity, 2) : null,
      rate: p.rateMissing ? null : p.rate,
      sum,
    });
  }
  const dir = data.directories.find((d) => d.id === calc.directoryVersionId);
  ws.addRow({});
  if (calc.costSummary?.northernAdjustments) {
    const north = calc.costSummary.northernAdjustments;
    ws.addRow({ code: "Районный коэффициент", name: "Районный коэффициент", sum: north.district });
    ws.addRow({ code: "Северная надбавка", name: "Северная надбавка", sum: north.allowance });
    ws.addRow({ code: "Накладные расходы", name: "Накладные расходы", sum: north.overhead });
    ws.addRow({ code: "ИТОГО", name: "Итого с северными условиями", sum: north.total });
  }

  const slices = calc.costSummary?.resourceSlices;
  const partial =
    Boolean(calc.costSummary?.totalsIncomplete) || Boolean(slices?.partial);
  if (isResourceDraftExport(calc) && slices) {
    // Resource draft: Excel V/W/X/Y/Z (OH43% / markup40%) — not НР15/СП8.
    ws.addRow({
      code: "V_direct",
      name: partial ? "V прямые (PARTIAL)" : "V прямые",
      sum: slices.direct,
    });
    ws.addRow({
      code: "W_oh43",
      name: partial ? "Накладные расходы 43% (неполно)" : "Накладные расходы 43%",
      sum: slices.overhead,
    });
    ws.addRow({
      code: "X_cost_oh",
      name: partial ? "Себестоимость с накладными (неполно)" : "Себестоимость с накладными",
      sum: slices.costWithOh,
    });
    ws.addRow({
      code: "Y_markup40",
      name: partial ? "Y наценка 40% (PARTIAL)" : "Y наценка 40%",
      sum: slices.profit,
    });
    ws.addRow({
      code: "Z_total",
      name: partial ? "Z итого (PARTIAL)" : "Z итого",
      sum: slices.total,
    });
    ws.addRow({
      code: "Q_hours",
      name: "Q часы (без материалов)",
      sum: slices.hours,
    });
    appendOfficialCommercialRows(ws, calc, slices.total);
  } else {
    // Immutable original / legacy: позиции × коэф. + НР15/СП8
    const totals = calc.kind === "customer_original" || calc.immutable
      ? sourceEstimateTotals(calc.positions)
      : calculationTotals(calc);
    const officialUnpriced = Boolean(calc.costSummary?.totalsIncomplete) && !(totals.total > 0);
    ws.addRow({
      code: "Итого",
      name:
        calc.kind === "customer_original" || calc.immutable
          ? "Итого исходной сметы"
          : officialUnpriced
            ? "Итого не рассчитано: нет коммерческих строк со ставками"
            : "Итого",
      sum: officialUnpriced ? null : totals.total,
    });
    if (!officialUnpriced) appendOfficialCommercialRows(ws, calc, totals.total);
  }
  if (statementRows.length) {
    ws.addRow({
      code: "Ведомость",
      name: "Строки сметы заказчика вынесены на лист «Ведомость из сметы» и не входят в официальный итог.",
    });
  }
  ws.addRow({
    code: "Сценарий",
    name:
      calc.scenario === "optimisticheskiy"
        ? "Оптимистичный"
        : calc.scenario === "pessimisticheskiy"
          ? "Пессимистичный"
          : "Базовый",
    rate: calc.scenarioFactor,
  });
  ws.addRow({
    code: "Справочник",
    name: dir ? `${dir.name} v${dir.version}` : calc.directoryVersionId,
  });
  ws.addRow({ code: "Версия расчёта", name: String(calc.version ?? 1) });

  formatWorksheet(ws, { currencyColumns: [5, 6], numberColumns: [4] });

  if (statementRows.length) {
    const statement = wb.addWorksheet("Ведомость из сметы");
    statement.addRow(["Код", "Наименование", "Ед.", "Кол-во", "Ставка справочника для переоценки"]);
    for (const position of statementRows) {
      statement.addRow([
        position.code,
        position.name,
        position.unit,
        position.quantity,
        position.rateMissing ? "нет ставки" : position.rate,
      ]);
    }
    statement.addRow([]);
    statement.addRow(["Пояснение", "Ведомость к перекладке. Ставка заказчика не копировалась. Сумма этих строк не является официальным итогом."]);
    formatWorksheet(statement, { numberColumns: [4] });
  }
  if (calc.referenceReprice) {
    const reprice = wb.addWorksheet("Справочная переоценка");
    reprice.addRow(["Пояснение", "Справочная переоценка ресурсов сметы заказчика по ставкам компании. Это не черновая себестоимость."]);
    reprice.addRow(["Прямые с накладными", calc.referenceReprice.C0]);
    reprice.addRow(["Цена без НДС", calc.referenceReprice.priceExVat]);
    reprice.addRow(["Полнота", calc.referenceReprice.totalsIncomplete ? "итог неполный" : "ставки ведомости найдены"]);
    formatWorksheet(reprice);
  }

  const linkedSchedules = data.schedules.filter((schedule) => schedule.calculationId === calc.id);
  const resources = wb.addWorksheet("Ресурсный состав");
  resources.columns = [
    { header: "Этап", key: "stage", width: 34 },
    { header: "Вид ресурса", key: "kind", width: 16 },
    { header: "Ресурс", key: "name", width: 40 },
    { header: "Количество", key: "quantity", width: 14 },
    { header: "Ед.", key: "unit", width: 10 },
    { header: "Часов в смене", key: "hoursPerShift", width: 16 },
    { header: "Смен в день", key: "shiftsPerDay", width: 14 },
    { header: "Дней", key: "days", width: 12 },
    { header: "Часы", key: "hours", width: 14 },
    { header: "Ставка, ₽", key: "rate", width: 16 },
    { header: "Сумма, ₽", key: "amount", width: 18 },
    { header: "Статус", key: "status", width: 28 },
  ];
  let knownResourceAmount = 0;
  let hasPartialResource = false;
  for (const schedule of linkedSchedules) {
    const params = calc.resourceScheduleParams ?? EXCEL_RESOURCE_SCHEDULE_DEFAULTS;
    for (const stage of schedule.stages) {
      for (const resource of stage.resources ?? []) {
        const dimensions = resolveResourceDimensions(resource, stage, params);
        if (dimensions.amount != null) knownResourceAmount += dimensions.amount;
        if (dimensions.incomplete.length) hasPartialResource = true;
        resources.addRow({
          stage: stage.name,
          kind: { labor: "Люди", equipment: "Техника", material: "Материалы", bus: "Техника", other: "Прочее" }[resource.kind] ?? "Прочее",
          name: resource.name,
          quantity: roundQuantity(Math.abs(dimensions.sourceQty), 2),
          unit: resource.unit ?? "",
          hoursPerShift: dimensions.hoursPerShift,
          shiftsPerDay: dimensions.shiftsPerDay,
          days: dimensions.days,
          hours: dimensions.hours == null ? null : roundQuantity(Math.abs(dimensions.hours), 2),
          rate: dimensions.rate,
          amount: dimensions.amount,
          status: dimensions.incomplete.length ? "Неполно" : "Подтверждено",
        });
      }
    }
  }
  if (linkedSchedules.length === 0) {
    resources.addRow({ stage: "К этому расчёту пока не привязан ГПР" });
  } else {
    resources.addRow({
      stage: `Подтверждённые суммы${hasPartialResource ? " · неполно" : ""}`,
      amount: knownResourceAmount,
      status: hasPartialResource ? "Часть ставок не заполнена" : "Подтверждено",
    });
  }
  formatWorksheet(resources, { currencyColumns: [10, 11], numberColumns: [4, 6, 7, 8, 9] });

  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}

export async function buildCalculationPdf(calcId: string): Promise<Buffer> {
  const data = readAppData();
  const calc = data.calculations.find((c) => c.id === calcId);
  if (!calc) throw new Error("Расчёт не найден");

  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const font = await pdf.embedFont(fontBytes(), { subset: true });
  const bold = await pdf.embedFont(fontBytes(true), { subset: true });
  pdf.setTitle(`Расчёт: ${calc.title}`);
  pdf.setAuthor("истройка");
  pdf.setCreator("истройка · TMA361");
  const pageSize: [number, number] = [595, 842];
  const margin = 42;
  const ink = rgb(0.07, 0.15, 0.22);
  const muted = rgb(0.35, 0.42, 0.48);
  const accent = rgb(0.72, 0.42, 0.17);
  const money = (value: number) => `${new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(value)} руб.`;
  const scenarioLabel = calc.scenario === "optimisticheskiy"
    ? "Оптимистичный"
    : calc.scenario === "pessimisticheskiy"
      ? "Пессимистичный"
      : "Базовый";
  let page = pdf.addPage(pageSize);
  let y = 0;

  const addPage = () => {
    page = pdf.addPage(pageSize);
    page.drawRectangle({ x: 0, y: 811, width: pageSize[0], height: 31, color: ink });
    page.drawText("Истройка · Расчёт проекта", {
      x: margin,
      y: 821,
      size: 10,
      font: bold,
      color: rgb(1, 1, 1),
    });
    y = 787;
  };

  const drawWrapped = (text: string, size = 10, isBold = false, color = ink) => {
    const selectedFont = isBold ? bold : font;
    const maxWidth = pageSize[0] - margin * 2;
    const words = text.split(/\s+/);
    let line = "";
    const lines: string[] = [];
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (line && selectedFont.widthOfTextAtSize(candidate, size) > maxWidth) {
        lines.push(line);
        line = word;
      } else {
        line = candidate;
      }
    }
    if (line) lines.push(line);
    for (const wrapped of lines) {
      if (y < 55) addPage();
      page.drawText(wrapped, { x: margin, y, size, font: selectedFont, color });
      y -= size + 6;
    }
  };

  page.drawRectangle({ x: 0, y: 786, width: pageSize[0], height: 56, color: ink });
  page.drawText("Истройка · Расчёт проекта", {
    x: margin,
    y: 815,
    size: 15,
    font: bold,
    color: rgb(1, 1, 1),
  });
  y = 758;
  drawWrapped(calc.title, 13, true);
  drawWrapped(
    `${calc.kind === "customer_original" || calc.immutable ? "Исходная смета заказчика" : "Ресурсный черновик"} · Сценарий: ${scenarioLabel} · Коэффициент ${calc.scenarioFactor} · Версия ${calc.version ?? 1}`,
    9,
    false,
    muted
  );
  y -= 6;
  page.drawLine({ start: { x: margin, y }, end: { x: pageSize[0] - margin, y }, thickness: 1, color: accent });
  y -= 18;
  drawWrapped("Позиции сметы", 11, true);
  drawWrapped("Код · Наименование · Количество · Разница · Расценка · Стоимость", 8, false, muted);
  const factor = calc.scenarioFactor || 1;
  for (const p of calc.positions) {
    const signed = splitSignedQuantity(p.quantity);
    const title = positionHeading(p.code, p.name);
    const qty = formatQuantity(signed.quantity, p.unit);
    const difference = signed.difference == null ? "—" : formatNumber(signed.difference);
    const base = `${title} · ${qty} · Разница ${difference}`;
    if (p.isWorkItem && calc.kind !== "customer_original") {
      drawWrapped(
        `${base} · объём работы; ресурсная ставка не применяется`,
        9,
        false,
        muted
      );
      continue;
    }
    if (p.rateMissing || !(p.rate > 0)) {
      drawWrapped(
        `${base} · нет ставки · сумма не подтверждена`,
        9,
        false,
        accent
      );
    } else {
      const sum = positionLineSum(p, factor);
      drawWrapped(
        `${base} × ${money(p.rate)} = ${money(sum)}`,
        9
      );
    }
  }
  y -= 8;
  page.drawLine({ start: { x: margin, y }, end: { x: pageSize[0] - margin, y }, thickness: 0.6, color: muted });
  y -= 18;
  drawWrapped("Итоги", 11, true);
  const slices = calc.costSummary?.resourceSlices;
  const partial =
    Boolean(calc.costSummary?.totalsIncomplete) || Boolean(slices?.partial);
  if (isResourceDraftExport(calc) && slices) {
    const tag = partial ? " · неполный расчёт" : "";
    drawWrapped(`Прямые затраты V: ${money(slices.direct)}${tag}`, 10, true);
    drawWrapped(`Накладные W: ${money(slices.overhead)}${tag}`, 10);
    drawWrapped(`Себестоимость с накладными X: ${money(slices.costWithOh)}${tag}`, 10);
    drawWrapped(`Прибыль Y: ${money(slices.profit)}${tag}`, 10);
    drawWrapped(`Итого ресурсного черновика Z: ${money(slices.total)}${tag}`, 12, true);
    if (calc.costSummary && Math.abs(calc.costSummary.priceExVat - slices.total) > 0.009) {
      drawWrapped(`Непредвиденные: ${money(calc.costSummary.reserve)}`, 10);
      drawWrapped(`Полная себестоимость: ${money(calc.costSummary.C)}`, 10);
      drawWrapped(`Цена без НДС: ${money(calc.costSummary.priceExVat)}`, 12, true);
    }
    if (calc.costSummary?.northernAdjustments) {
      const north = calc.costSummary.northernAdjustments;
      drawWrapped(`Районный коэффициент: ${money(north.district)}`, 10);
      drawWrapped(`Северная надбавка: ${money(north.allowance)}`, 10);
      drawWrapped(`Накладные: ${money(north.overhead)}`, 10);
      drawWrapped(`Итого с северными условиями: ${money(north.total)}`, 11, true);
    }
    drawWrapped(`Материалы S: ${money(slices.materials)} · Люди T: ${money(slices.labor)} · Техника U: ${money(slices.equipment)}`, 9, false, muted);
    if (calc.officeOverhead != null) drawWrapped(`Офисные расходы отдельно: ${money(calc.officeOverhead)}`, 9, false, muted);
    if (
      calc.costSummary?.reserve != null
      && Math.abs(calc.costSummary.priceExVat - slices.total) <= 0.009
    ) {
      drawWrapped(`Непредвиденные расходы: ${money(calc.costSummary.reserve)}`, 9, false, muted);
    }
  } else {
    const totals = calc.kind === "customer_original" || calc.immutable
      ? sourceEstimateTotals(calc.positions)
      : calculationTotals(calc);
    const label =
      calc.kind === "customer_original" || calc.immutable
        ? "Итого исходной сметы заказчика"
        : "Итого расчёта";
    drawWrapped(`${label}: ${money(totals.total)}${partial ? " · неполный расчёт" : ""}`, 12, true);
    if (
      calc.kind === "resource_draft"
      && calc.costSummary
      && Math.abs(calc.costSummary.priceExVat - totals.total) > 0.009
    ) {
      drawWrapped(`Непредвиденные: ${money(calc.costSummary.reserve)}`, 10);
      drawWrapped(`Цена без НДС: ${money(calc.costSummary.priceExVat)}`, 12, true);
    }
    if (calc.costSummary?.northernAdjustments) {
      const north = calc.costSummary.northernAdjustments;
      drawWrapped(`Районный коэффициент: ${money(north.district)}`, 10);
      drawWrapped(`Северная надбавка: ${money(north.allowance)}`, 10);
      drawWrapped(`Накладные: ${money(north.overhead)}`, 10);
      drawWrapped(`Итого с северными условиями: ${money(north.total)}`, 11, true);
    }
  }
  if (partial || calc.positions.some((position) => position.rateMissing && !position.isWorkItem)) {
    y -= 8;
    drawWrapped("Есть незаполненные ставки или исходные данные. Неполные суммы нельзя считать подтверждённой стоимостью.", 9, true, accent);
  }
  const bytes = await pdf.save();
  return Buffer.from(bytes);
}

export async function buildMoneyXlsx(planId: string): Promise<Buffer> {
  const data = readAppData();
  const plan = data.moneyPlans.find((m) => m.id === planId);
  if (!plan) throw new Error("План не найден");
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Деньги");
  ws.addRow(["Тип", "Название", "Сумма", "Дата", "Неделя", "Месяц", "Комментарий"]);
  ws.getRow(1).font = { bold: true };
  for (const p of plan.payments) {
    ws.addRow([p.type, p.title, p.amount, p.date, p.week, p.month, p.note ?? ""]);
  }
  formatWorksheet(ws, { currencyColumns: [3], dateColumns: [4] });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export async function buildGprXlsx(gprId: string): Promise<Buffer> {
  const data = readAppData();
  const g = data.schedules.find((s) => s.id === gprId);
  if (!g) throw new Error("ГПР не найден");
  const wb = new ExcelJS.Workbook();
  wb.calcProperties = { fullCalcOnLoad: true };
  const ws = wb.addWorksheet("ГПР");
  ws.addRow([
    "Этап",
    "Начало",
    "Окончание",
    "Порядок",
    "Зависит от",
    "Тип связи",
    "Лаг дн.",
    "Чел.",
    "Ч/смена",
    "Смен/сут",
    "Объём плана",
    "Ресурсы",
  ]);
  ws.getRow(1).font = { bold: true };
  for (const s of g.stages) {
    const res = (s.resources ?? [])
      .map((r) => `${r.kind}:${r.name}×${r.quantity}${r.unit ? r.unit : ""}`)
      .join("; ");
    ws.addRow([
      s.name,
      s.start,
      s.end,
      s.sequence,
      s.dependsOn ?? "",
      s.dependencyType ?? "",
      s.lagDays ?? 0,
      s.crewSize ?? "",
      s.hoursPerShift ?? g.calendar?.hoursPerShift ?? "",
      s.shiftsPerDay ?? g.calendar?.shiftsPerDay ?? "",
      s.planVolume ?? "",
      res,
    ]);
  }
  const calc = data.calculations.find((c) => c.id === g.calculationId);
  const rsParams = calc?.resourceScheduleParams ?? EXCEL_RESOURCE_SCHEDULE_DEFAULTS;
  const treeSheet = wb.addWorksheet("Ресурсный график");
  treeSheet.columns = [
    { header: "Работа / ресурс", key: "name", width: 42 },
    { header: "Ед.", key: "unit", width: 12 },
    { header: "Количество", key: "quantity", width: 14 },
    { header: "Часы", key: "hours", width: 14 },
    { header: "Цена за ед., ₽", key: "rate", width: 17 },
    { header: "Сумма, ₽", key: "amount", width: 18 },
    { header: "Начало", key: "start", width: 14 },
    { header: "Окончание", key: "end", width: 14 },
    { header: "Статус", key: "status", width: 18 },
  ];
  const header = treeSheet.getRow(1);
  header.height = 30;
  header.font = { name: "Arial", size: 10, bold: true, color: { argb: "FFFFFFFF" } };
  header.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF183A57" } };
  header.alignment = { vertical: "middle", wrapText: true };
  header.border = { bottom: { style: "medium", color: { argb: "FFB86B2B" } } };
  treeSheet.views = [{ state: "frozen", ySplit: 1 }];
  treeSheet.properties.outlineLevelRow = 2;
  treeSheet.properties.outlineProperties = { summaryBelow: true, summaryRight: true };
  const stageById = new Map(g.stages.map((stage) => [stage.id, stage]));
  const tree = buildHierarchicalEstimate({
    stages: g.stages,
    positions: calc?.positions ?? [],
    params: rsParams,
  });
  for (const node of tree) {
    const stage = stageById.get(node.id);
    const workRow = treeSheet.addRow({
      name: node.name,
      quantity: stage?.planVolume ?? null,
      amount: node.subtotal,
      start: stage?.start ?? "",
      end: stage?.end ?? "",
      status: node.incomplete ? "Частично" : "Подтверждено",
    });
    workRow.height = 24;
    workRow.font = { name: "Arial", size: 10, bold: true, color: { argb: "FFFFFFFF" } };
    workRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF183A57" } };
    workRow.alignment = { vertical: "middle", wrapText: true };
    workRow.getCell(6).numFmt = '#,##0.00;[Red]-#,##0.00;–';
    workRow.getCell(9).font = { name: "Arial", size: 9, bold: true, color: { argb: node.incomplete ? "FFFFD28A" : "FFC8E6D0" } };

    for (const group of node.groups) {
      const groupRow = treeSheet.addRow({
        name: `↳ ${group.label}`,
        quantity: `${group.leaves.length} поз.`,
        amount: group.subtotal,
        status: group.incomplete ? "Частично" : "Подтверждено",
      });
      groupRow.outlineLevel = 1;
      groupRow.height = 21;
      groupRow.font = { name: "Arial", size: 9, bold: true, color: { argb: "FF405466" } };
      groupRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEAF0F4" } };
      groupRow.alignment = { vertical: "middle", wrapText: true };
      groupRow.getCell(1).alignment = { vertical: "middle", indent: 1 };
      groupRow.getCell(6).numFmt = '#,##0.00;[Red]-#,##0.00;–';

      for (const leaf of group.leaves) {
        const leafRow = treeSheet.addRow({
          name: leaf.name,
          unit: leaf.unit,
          quantity: leaf.quantity,
          hours: leaf.hoursQ,
          rate: leaf.rate,
          amount: leaf.amount,
          start: stage?.start ?? "",
          end: stage?.end ?? "",
          status: leaf.amount == null ? "Нет ставки" : leaf.incomplete.length ? "Проверить" : "Подтверждено",
        });
        leafRow.outlineLevel = 2;
        leafRow.height = 21;
        leafRow.alignment = { vertical: "middle", wrapText: true };
        leafRow.getCell(1).alignment = { vertical: "middle", indent: 2, wrapText: true };
        leafRow.getCell(5).numFmt = '#,##0.00;[Red]-#,##0.00;–';
        leafRow.getCell(6).numFmt = '#,##0.00;[Red]-#,##0.00;–';
        if (leaf.amount == null) {
          leafRow.getCell(6).value = "нет ставки";
          leafRow.getCell(6).font = { color: { argb: "FF9A5A00" }, italic: true };
        }
      }
    }
  }
  if (tree.length === 0) {
    treeSheet.addRow({ name: "Нет работ или ресурсов для показа" });
  }
  for (let rowIndex = 2; rowIndex <= treeSheet.rowCount; rowIndex += 1) {
    const row = treeSheet.getRow(rowIndex);
    if (!row.fill || row.fill.type === "pattern" && row.fill.fgColor?.argb === "FFFFFFFF") {
      if (rowIndex % 2 === 0) {
        row.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF4F7F9" } };
      }
    }
    row.border = { bottom: { style: "hair", color: { argb: "FFD9E1E7" } } };
  }

  // Spreadsheet closer to the client's familiar A:Z resource calculation grid.
  const clientSheet = wb.addWorksheet("Клиентский ресурсный график");
  const clientHeaders = [
    "№", "Раздел", "Наименование работ / ресурс", "Ед.", "Объём", "Длит., раб.дн.", "Начало", "Окончание", "Тип строки", "Категория", "Тарифная позиция / модель", "Кол-во", "Тариф без накладных и прибыли, руб.", "Часов/смена", "Смен/сутки", "Дни участия", "Часы", "Сумма, руб.", "Материалы", "Люди", "Техника", "Прямые", "Накладные расходы", "Себестоимость", "Прибыль", "Итого",
  ];
  clientSheet.addRow(["Ресурсный график и калькуляция стоимости работ"]);
  clientSheet.addRow([]);
  clientSheet.addRow(["ПАРАМЕТР", "ЗНАЧЕНИЕ", "", "РАСЧЁТ", "ЗНАЧЕНИЕ", "", "ИТОГОВАЯ ФОРМУЛА", "ЗНАЧЕНИЕ"]);
  clientSheet.addRow(["Стоимость 1 чел.-часа, руб.", rsParams.personHourRate, "", "Прямые затраты", calc?.costSummary?.resourceSlices?.direct ?? "неполные данные", "", "Накладные расходы", rsParams.overheadRate]);
  clientSheet.addRow(["Смен персонала в сутки", rsParams.personnelShiftsPerDay, "", "Стоимость МТР", calc?.costSummary?.resourceSlices?.materials ?? "неполные данные", "", "Прибыль", rsParams.profitMarkupOnCostWithOh]);
  clientSheet.addRow(["Продолжительность смены, ч", rsParams.hoursPerShift, "", "Затраты на людей", calc?.costSummary?.resourceSlices?.labor ?? "неполные данные", "", "Итого", "себестоимость + прибыль"]);
  clientSheet.addRow(["Смен техники в сутки", rsParams.equipmentShiftsPerDay, "", "Затраты на технику", calc?.costSummary?.resourceSlices?.equipment ?? "неполные данные"]);
  clientSheet.addRow(["Накладные расходы", rsParams.overheadRate]);
  clientSheet.addRow(["Прибыль", rsParams.profitMarkupOnCostWithOh]);
  clientSheet.addRow([]);
  clientSheet.addRow([]);
  const clientHeader = clientSheet.addRow(clientHeaders);
  clientHeader.height = 36;
  clientHeader.font = { bold: true, color: { argb: "FFFFFFFF" } };
  clientHeader.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF183A57" } };
  clientHeader.alignment = { vertical: "middle", wrapText: true };
  clientSheet.views = [{ state: "frozen", ySplit: 12 }];
  clientSheet.autoFilter = { from: "A12", to: "Z12" };
  clientSheet.properties.outlineLevelRow = 2;
  clientSheet.properties.outlineProperties = { summaryBelow: true, summaryRight: true };
  const clientLabel: Record<string, string> = { labor: "Люди", equipment: "Техника", bus: "Транспорт", material: "Материалы", other: "Прочее" };
  const stages = g.stages.slice().sort((a, b) => a.sequence - b.sequence);
  const firstStart = stages.map((stage) => stage.start).filter(Boolean).sort()[0];
  const dayOffset = (date: string) => firstStart && date
    ? Math.floor((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${firstStart}T00:00:00Z`)) / 86400000) + 1
    : null;
  const timelineDays = stages.reduce((max, stage) => Math.max(max, dayOffset(stage.end) ?? 0), 0);
  for (let day = 1; day <= timelineDays; day += 1) {
    const cell = clientHeader.getCell(27 + day);
    cell.value = day;
    cell.alignment = { horizontal: "center", vertical: "middle" };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEAF0F4" } };
    cell.font = { bold: true, size: 9, color: { argb: "FF183A57" } };
  }
  for (const stage of stages) {
    const resources = stage.resources ?? [];
    const resolved = resources.map((resource) => ({ resource, dim: resolveResourceDimensions(resource, stage, rsParams) }));
    const buckets = ["labor", "equipment", "bus", "material", "other"] as const;
    const bucketAmount = (kind: typeof buckets[number]) => {
      const items = resolved.filter((item) => item.resource.kind === kind);
      return items.some((item) => item.dim.amount == null) ? null : roundMoney(items.reduce((sum, item) => sum + (item.dim.amount ?? 0), 0));
    };
    const materials = bucketAmount("material");
    const labor = bucketAmount("labor");
    const equipmentItems = [...resolved.filter((item) => item.resource.kind === "equipment"), ...resolved.filter((item) => item.resource.kind === "bus")];
    const equipment = equipmentItems.some((item) => item.dim.amount == null) ? null : roundMoney(equipmentItems.reduce((sum, item) => sum + (item.dim.amount ?? 0), 0));
    const complete = resources.length > 0 && resolved.every((item) => item.dim.amount != null);
    const direct = complete ? roundMoney((materials ?? 0) + (labor ?? 0) + (equipment ?? 0)) : null;
    const overhead = direct == null ? null : roundMoney(direct * rsParams.overheadRate);
    const cost = direct == null ? null : roundMoney(direct + (overhead ?? 0));
    const profit = cost == null ? null : roundMoney(cost * rsParams.profitMarkupOnCostWithOh);
    const total = cost == null ? null : roundMoney(cost + (profit ?? 0));
    const work = clientSheet.addRow([
      stage.sequence, "", stage.name, "", stage.planVolume ?? "", stageDayList(stage, g.calendar).length,
      firstStart && stage.start ? String(Math.round((Date.parse(`${stage.start}T00:00:00Z`) - Date.parse(`${firstStart}T00:00:00Z`)) / 86400000) + 1) : "",
      firstStart && stage.end ? String(Math.round((Date.parse(`${stage.end}T00:00:00Z`) - Date.parse(`${firstStart}T00:00:00Z`)) / 86400000) + 1) : "",
      complete ? "РАБОТА" : "РАБОТА · ЧАСТИЧНО", "", "", "", "", "", "", "", "", "",
      materials ?? "", labor ?? "", equipment ?? "", direct ?? "", overhead ?? "", cost ?? "", profit ?? "", total ?? "",
    ]);
    work.font = { bold: true, color: { argb: "FFFFFFFF" } };
    work.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF183A57" } };
    const startOffset = dayOffset(stage.start);
    const endOffset = dayOffset(stage.end);
    if (startOffset != null && endOffset != null) {
      for (let day = startOffset; day <= endOffset; day += 1) {
        const cell = work.getCell(27 + day);
        cell.value = "■";
        cell.alignment = { horizontal: "center", vertical: "middle" };
        cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF183A57" } };
      }
    }
    const resourceRowsByKind = new Map<typeof buckets[number], ExcelJS.Row[]>();
    const basisByResourceRow = new Map<ExcelJS.Row, ResolvedResourceDims["basis"]>();
    for (const kind of buckets) {
      const items = resolved.filter((item) => item.resource.kind === kind);
      if (!items.length) continue;
      const group = clientSheet.addRow(["", "", `↳ ${clientLabel[kind]}`, "", `${items.length} поз.`, "", "", "", "ГРУППА", clientLabel[kind]]);
      group.outlineLevel = 1;
      group.font = { bold: true, color: { argb: "FF405466" } };
      group.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEAF0F4" } };
      for (const item of items) {
        const { resource, dim } = item;
        const row = clientSheet.addRow(["", "", resource.name, resource.unit, "", "", "", "", "РЕСУРС", clientLabel[kind], resource.sourceKey ?? "", dim.sourceQty, dim.rate ?? "", dim.hoursPerShift ?? "", dim.shiftsPerDay ?? "", dim.days ?? "", dim.hours ?? "", dim.amount ?? "нет ставки"]);
        const kindRows = resourceRowsByKind.get(kind) ?? [];
        kindRows.push(row);
        resourceRowsByKind.set(kind, kindRows);
        basisByResourceRow.set(row, dim.basis);
        row.outlineLevel = 2;
        row.getCell(3).alignment = { indent: 2, vertical: "middle", wrapText: true };
        if (dim.basis === "material_qty") {
          row.getCell(17).value = null;
          row.getCell(18).value = {
            formula: `IF(AND(ISNUMBER(L${row.number}),ISNUMBER(M${row.number})),L${row.number}*M${row.number},"")`,
          };
        } else if (dim.basis === "total_hours") {
          row.getCell(17).value = {
            formula: `IF(ISNUMBER(L${row.number}),L${row.number},"")`,
          };
          row.getCell(18).value = {
            formula: `IF(AND(ISNUMBER(Q${row.number}),ISNUMBER(M${row.number})),Q${row.number}*M${row.number},"")`,
          };
        } else if (dim.basis === "count_per_shift") {
          row.getCell(17).value = {
            formula: `IF(AND(ISNUMBER(L${row.number}),ISNUMBER(N${row.number}),ISNUMBER(O${row.number}),ISNUMBER(P${row.number})),L${row.number}*N${row.number}*O${row.number}*P${row.number},"")`,
          };
          row.getCell(18).value = {
            formula: `IF(AND(ISNUMBER(Q${row.number}),ISNUMBER(M${row.number})),Q${row.number}*M${row.number},"")`,
          };
        }
        if (dim.days != null && startOffset != null && endOffset != null) {
          for (let day = startOffset; day <= endOffset; day += 1) {
            const cell = row.getCell(27 + day);
            cell.value = dim.sourceQty;
            cell.alignment = { horizontal: "center", vertical: "middle" };
            cell.numFmt = "#,##0.###";
          }
        }
      }
    }

    // Keep the downloaded spreadsheet live: changing L:P or a unit rate must
    // recalculate each resource line and the work's S:Z cost summary in Excel.
    const resourceRows = [...resourceRowsByKind.values()].flat();
    const completeCondition = resourceRows.map((row) => {
      const basis = basisByResourceRow.get(row);
      if (basis === "uncertain") return "FALSE";
      const checks = [`ISNUMBER(M${row.number})`];
      if (basis === "count_per_shift") checks.push(`ISNUMBER(Q${row.number})`);
      else if (basis === "total_hours") checks.push(`ISNUMBER(Q${row.number})`);
      return `AND(${checks.join(",")})`;
    });
    const allResourcesComplete = completeCondition.length
      ? `AND(${completeCondition.join(",")})`
      : "FALSE";
    const subtotalFor = (kind: typeof buckets[number]) => {
      const rows = resourceRowsByKind.get(kind) ?? [];
      if (!rows.length) return "0";
      return `SUM(${rows.map((row) => `R${row.number}`).join(",")})`;
    };
    const materialsKinds = resourceRowsByKind.has("material");
    const laborKinds = resourceRowsByKind.has("labor");
    const equipmentKinds = resourceRowsByKind.has("equipment") || resourceRowsByKind.has("bus");
    work.getCell(19).value = materialsKinds
      ? { formula: `IF(${allResourcesComplete},${subtotalFor("material")},"неполно")` }
      : 0;
    work.getCell(20).value = laborKinds
      ? { formula: `IF(${allResourcesComplete},${subtotalFor("labor")},"неполно")` }
      : 0;
    work.getCell(21).value = equipmentKinds
      ? { formula: `IF(${allResourcesComplete},${subtotalFor("equipment")}+${subtotalFor("bus")},"неполно")` }
      : 0;
    work.getCell(22).value = { formula: `IF(${allResourcesComplete},S${work.number}+T${work.number}+U${work.number},"неполно")` };
    work.getCell(23).value = { formula: `IF(ISNUMBER(V${work.number}),V${work.number}*$B$8,"неполно")` };
    work.getCell(24).value = { formula: `IF(ISNUMBER(V${work.number}),V${work.number}+W${work.number},"неполно")` };
    work.getCell(25).value = { formula: `IF(ISNUMBER(X${work.number}),X${work.number}*$B$9,"неполно")` };
    work.getCell(26).value = { formula: `IF(ISNUMBER(X${work.number}),X${work.number}+Y${work.number},"неполно")` };
  }
  clientSheet.columns = [7, 18, 48, 12, 15, 16, 12, 12, 22, 18, 30, 13, 19, 14, 13, 14, 13, 18, 18, 18, 18, 18, 18, 18, 18, 18].map((width) => ({ width }));
  clientSheet.getColumn(27).width = 3;
  for (let column = 28; column < 28 + timelineDays; column += 1) clientSheet.getColumn(column).width = 4;
  for (let index = 13; index <= clientSheet.rowCount; index += 1) {
    const row = clientSheet.getRow(index);
    row.height = 21;
    row.alignment = { vertical: "middle", wrapText: true };
    row.border = { bottom: { style: "hair", color: { argb: "FFD9E1E7" } } };
  }
  for (const column of [13, 18, 19, 20, 21, 22, 23, 24, 25, 26]) clientSheet.getColumn(column).numFmt = '#,##0.00;[Red]-#,##0.00;–';
  for (const column of [5, 6, 12, 14, 15, 16, 17, ...Array.from({ length: timelineDays }, (_, index) => 28 + index)]) clientSheet.getColumn(column).numFmt = '#,##0.###;[Red]-#,##0.###;–';

  const cs = calc?.costSummary;
  const totalsPartial = Boolean(
    cs?.totalsIncomplete || cs?.resourceSlices?.partial
  );

  const resSheet = wb.addWorksheet("Ресурсы");
  resSheet.addRow([
    "Этап",
    "Вид",
    "Название",
    "L кол-во",
    "Ед.",
    "Basis",
    "N ч/смена",
    "O смен",
    "P дни",
    "Q часы",
    "Ставка",
    "R сумма",
    "Статус",
  ]);
  resSheet.getRow(1).font = { bold: true };
  let knownSum = 0;
  let anyIncomplete = false;
  for (const s of g.stages) {
    for (const r of s.resources ?? []) {
      const dim = resolveResourceDimensions(r, s, rsParams);
      if (dim.incomplete.length) anyIncomplete = true;
      if (dim.amount != null) knownSum += dim.amount;
      resSheet.addRow([
        s.name,
        r.kind,
        r.name,
        dim.sourceQty,
        r.unit ?? "",
        dim.basis,
        dim.hoursPerShift,
        dim.shiftsPerDay,
        dim.days,
        dim.hours,
        dim.rate,
        dim.amount,
        dim.incomplete.length ? "PARTIAL" : "ok",
      ]);
    }
  }
  const resPartial = totalsPartial || anyIncomplete;
  resSheet.addRow([
    `Итого подтверждённых${partialTag(resPartial)}`,
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    knownSum,
    resPartial ? "PARTIAL" : "ok",
  ]);

  const sumSheet = wb.addWorksheet("Сводка");
  sumSheet.addRow(["Показатель", "Значение", "Примечание"]);
  sumSheet.getRow(1).font = { bold: true };
  if (cs) {
    const ptag = partialTag(totalsPartial);
    sumSheet.addRow([
      `C0${ptag}`,
      cs.C0,
      totalsPartial ? "PARTIAL" : "",
    ]);
    sumSheet.addRow([`C${ptag}`, cs.C, totalsPartial ? "PARTIAL" : ""]);
    sumSheet.addRow([
      `Резерв${ptag}`,
      cs.reserve,
      "не путать с резервом отпуска; общий непредвиденный — только если подтверждён",
    ]);
    sumSheet.addRow([
      `Прибыль${ptag}`,
      cs.profit,
      totalsPartial
        ? "неполно · наценка на себестоимость с накладными"
        : "наценка на себестоимость с накладными (не доля от выручки)",
    ]);
    sumSheet.addRow([
      `Цена без НДС${ptag}`,
      cs.priceExVat,
      totalsPartial ? "PARTIAL" : "",
    ]);
    if (cs.northernAdjustments) {
      sumSheet.addRow(["Районный коэффициент", cs.northernAdjustments.district, "включено в итог"]);
      sumSheet.addRow(["Северная надбавка", cs.northernAdjustments.allowance, "включено в итог"]);
      sumSheet.addRow(["Накладные", cs.northernAdjustments.overhead, "включено в итог"]);
      sumSheet.addRow(["Итого с северными условиями", cs.northernAdjustments.total, "включено в итог"]);
    }
    sumSheet.addRow([
      `НДС${ptag}`,
      cs.vatAmount == null ? "нет данных" : cs.vatAmount,
      totalsPartial ? "PARTIAL" : "",
    ]);
    sumSheet.addRow([
      "Неполнота",
      humanizeIssues(cs.incomplete ?? []).join("; ") || "—",
      totalsPartial ? "итоги не подтверждены · PARTIAL" : "",
    ]);
  } else {
    sumSheet.addRow(["Сводка", "нет данных", "пересчитайте cost-engine"]);
  }
  const rsSheet = wb.addWorksheet("Ресурсный_параметры");
  rsSheet.addRow(["Параметр", "Значение", "Локатор/смысл"]);
  rsSheet.getRow(1).font = { bold: true };
  const p = rsParams;
  rsSheet.addRow(["Стоимость 1 чел.-часа", p.personHourRate, "B4"]);
  rsSheet.addRow(["Смен персонала/сутки", p.personnelShiftsPerDay, "B5"]);
  rsSheet.addRow(["Часов в смене", p.hoursPerShift, "B6"]);
  rsSheet.addRow(["Смен техники/сутки", p.equipmentShiftsPerDay, "B7"]);
  rsSheet.addRow(["Накладные расходы (доля от прямых)", p.overheadRate, "B8"]);
  rsSheet.addRow([
    "Прибыль (наценка на себестоимость с накладными)",
    p.profitMarkupOnCostWithOh,
    "B9",
  ]);
  rsSheet.addRow([
    "Часы ресурса",
    "Q=L*N*O*P",
    "кол-во×ч/смена×смен/сут×дни",
  ]);
  rsSheet.addRow(["Сумма ресурса", "R=Q*M", "ставка без двойного топлива и водителя"]);
  const slices = cs?.resourceSlices;
  const ptag = partialTag(totalsPartial);
  rsSheet.addRow([
    `Прямые V${ptag}`,
    slices ? slices.direct : "V=S+T+U",
    totalsPartial ? "PARTIAL" : "материалы+люди+техника",
  ]);
  rsSheet.addRow([
    `Накладные расходы в итоге${ptag}`,
    slices ? slices.overhead : "W=V*B8",
    totalsPartial ? "PARTIAL" : "",
  ]);
  rsSheet.addRow([
    `Себестоимость с накладными${ptag}`,
    slices ? slices.costWithOh : "X=V+W",
    totalsPartial ? "PARTIAL" : "",
  ]);
  rsSheet.addRow([
    `Прибыль Y${ptag}`,
    slices ? slices.profit : "Y=X*B9",
    totalsPartial ? "PARTIAL" : "",
  ]);
  rsSheet.addRow([
    `Итого Z${ptag}`,
    slices ? slices.total : "Z=X+Y",
    totalsPartial
      ? "PARTIAL"
      : slices?.skipped?.length
        ? `пропуск: ${slices.skipped.join(",")}`
        : "",
  ]);
  if (slices) {
    rsSheet.addRow([`S материалы${ptag}`, slices.materials, totalsPartial ? "PARTIAL" : ""]);
    rsSheet.addRow([`T люди${ptag}`, slices.labor, totalsPartial ? "PARTIAL" : ""]);
    rsSheet.addRow([`U техника${ptag}`, slices.equipment, totalsPartial ? "PARTIAL" : ""]);
    rsSheet.addRow([`Q часы${ptag}`, slices.hours, totalsPartial ? "PARTIAL" : ""]);
    rsSheet.addRow([`R известное${ptag}`, slices.knownAmount, totalsPartial ? "PARTIAL" : ""]);
  }
  formatWorksheet(ws, { dateColumns: [2, 3], numberColumns: [4, 7, 8, 9, 10, 11] });
  formatWorksheet(resSheet, { currencyColumns: [11, 12], numberColumns: [4, 7, 8, 9, 10] });
  formatWorksheet(sumSheet, { currencyColumns: [2] });
  formatWorksheet(rsSheet, { currencyColumns: [2] });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export async function buildRisksXlsx(riskId: string): Promise<Buffer> {
  const data = readAppData();
  const r = data.risks.find((x) => x.id === riskId);
  if (!r) throw new Error("Реестр не найден");
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Риски");
  ws.addRow(["Замечание", "Фрагмент", "Статус", "Критичность", "Решение"]);
  ws.getRow(1).font = { bold: true };
  for (const rem of r.remarks) {
    const statusRu = {
      otkryto: "Открыто",
      v_rabote: "В работе",
      zakryto: "Закрыто",
      prinyato: "Принято",
    }[rem.status];
    const severityRu = {
      low: "Низкая",
      medium: "Средняя",
      high: "Высокая",
    }[rem.severity];
    ws.addRow([
      rem.text,
      rem.sourceExcerpt,
      statusRu,
      severityRu,
      rem.decision ?? "",
    ]);
  }
  formatWorksheet(ws);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export async function buildPlanFactXlsx(id: string): Promise<Buffer> {
  const data = readAppData();
  const pf = data.planFacts.find((x) => x.id === id);
  if (!pf) throw new Error("План/факт не найден");
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("ПланФакт");
  ws.addRow(["Работа", "Ед.", "План", "Факт", "Отклонение", "Остаток договора"]);
  ws.getRow(1).font = { bold: true };
  let rowIdx = 2;
  for (const e of pf.entries) {
    ws.addRow([
      e.workName,
      e.unit,
      e.plan,
      e.fact,
      null,
      e.contractRemaining ?? Math.max(0, e.plan - e.fact),
    ]);
    // Excel formulas: deviation = fact - plan; remain = plan - fact
    ws.getCell(`E${rowIdx}`).value = { formula: `D${rowIdx}-C${rowIdx}` };
    ws.getCell(`F${rowIdx}`).value = { formula: `MAX(0,C${rowIdx}-D${rowIdx})` };
    rowIdx += 1;
  }
  if (pf.entries.length) {
    const last = rowIdx - 1;
    const totalRow = last + 1;
    ws.addRow(["Итого", "", null, null, null, null]);
    ws.getCell(`C${totalRow}`).value = { formula: `SUM(C2:C${last})` };
    ws.getCell(`D${totalRow}`).value = { formula: `SUM(D2:D${last})` };
    ws.getCell(`E${totalRow}`).value = {
      formula: `D${totalRow}-C${totalRow}`,
    };
    ws.getCell(`F${totalRow}`).value = {
      formula: `MAX(0,C${totalRow}-D${totalRow})`,
    };
  }
  if (pf.baselineEntries?.length) {
    const base = wb.addWorksheet("Baseline");
    base.addRow(["Работа", "Ед.", "План", "Факт", "Зафиксировано"]);
    base.getRow(1).font = { bold: true };
    for (const e of pf.baselineEntries) {
      base.addRow([e.workName, e.unit, e.plan, e.fact, pf.baselineAt ?? ""]);
    }
    formatWorksheet(base, { numberColumns: [3, 4] });
  }
  const daily = wb.addWorksheet("ЕжедневныйФакт");
  daily.addRow([
    "Дата",
    "Работа",
    "Ед.",
    "Кол-во",
    "Фото",
    "Автор",
    "Комментарий",
  ]);
  daily.getRow(1).font = { bold: true };
  for (const d of pf.dailyFacts ?? []) {
    daily.addRow([
      d.date,
      d.workName,
      d.unit,
      d.quantity,
      d.photos.map((p) => p.fileName).join("; "),
      d.authorId,
      d.comment ?? "",
    ]);
  }
  const pnl = wb.addWorksheet("PnL");
  pnl.addRow(["Показатель", "Значение", "Примечание"]);
  pnl.getRow(1).font = { bold: true };
  pnl.addRow([
    "earnedValue",
    pf.pnl?.earnedValue ?? 0,
    "физический индекс ≠ платёж",
  ]);
  pnl.addRow([
    "economicsAuto",
    pf.pnl?.economicsAuto ?? "нет данных",
    "объём×подтверждённые расценки",
  ]);
  pnl.addRow([
    "incurredCosts",
    pf.pnl?.incurredCosts ?? 0,
    pf.pnl?.incurredManual ? "ручная корректировка" : "из auto или 0",
  ]);
  pnl.addRow(["cashIn", pf.pnl?.cashIn ?? 0, "касса отдельно"]);
  pnl.addRow(["cashOut", pf.pnl?.cashOut ?? 0, "касса отдельно"]);
  pnl.addRow([
    "recognizedRevenue",
    pf.pnl?.recognizedRevenue ?? "нет данных",
    "выручка отдельно",
  ]);
  pnl.addRow([
    "incomplete",
    humanizeIssues(pf.pnl?.incomplete ?? []).join("; ") || "—",
    (pf.pnl?.incomplete?.length ?? 0) > 0
      ? "экономика неполная"
      : "",
  ]);
  for (const n of pf.pnl?.notes ?? []) {
    pnl.addRow(["note", n, ""]);
  }
  formatWorksheet(ws, { numberColumns: [3, 4, 5, 6] });
  formatWorksheet(daily, { dateColumns: [1], numberColumns: [4] });
  formatWorksheet(pnl, { currencyColumns: [2] });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export async function buildAnalyticalNotePdf(documentId: string): Promise<Buffer> {
  const data = readAppData();
  const doc = data.documents.find((item) => item.id === documentId);
  if (!doc) throw new Error("Документ не найден");
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const font = await pdf.embedFont(fontBytes(), { subset: true });
  const bold = await pdf.embedFont(fontBytes(true), { subset: true });
  pdf.setTitle(`Аналитическая записка: ${doc.title}`);
  pdf.setAuthor("истройка");
  const pageSize: [number, number] = [595, 842];
  const margin = 42;
  const ink = rgb(0.07, 0.15, 0.22);
  const muted = rgb(0.35, 0.42, 0.48);
  let page = pdf.addPage(pageSize);
  let y = 790;
  const addPage = () => {
    page = pdf.addPage(pageSize);
    y = 790;
  };
  const draw = (text: string, size: number, isBold: boolean, color = ink) => {
    const selected = isBold ? bold : font;
    const maxWidth = pageSize[0] - margin * 2;
    const words = text.split(/\s+/);
    let line = "";
    const lines: string[] = [];
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (line && selected.widthOfTextAtSize(candidate, size) > maxWidth) {
        lines.push(line);
        line = word;
      } else line = candidate;
    }
    if (line) lines.push(line);
    for (const wrapped of lines.length ? lines : [""]) {
      if (y < 56) addPage();
      page.drawText(wrapped, { x: margin, y, size, font: selected, color });
      y -= size + 4;
    }
  };
  draw(doc.title || doc.fileName, 16, true);
  y -= 4;
  draw(`Источник: ${doc.fileName}`, 10, false, muted);
  y -= 8;
  draw("Текст записки", 12, true);
  for (const paragraph of (doc.analyticalNote || "Записка пуста.").split(/\n+/)) {
    draw(paragraph, 10, false);
    y -= 4;
  }
  y -= 6;
  draw("Привязка к источнику", 12, true);
  if (!doc.citations.length) {
    draw("В разборе нет цитат с координатами источника.", 10, false, muted);
  }
  doc.citations.forEach((citation, index) => {
    const place = [
      citation.sheet ? `лист ${citation.sheet}` : "",
      citation.cell ? `ячейка ${citation.cell}` : "",
      citation.paragraph != null ? `абзац ${citation.paragraph}` : "",
      !citation.sheet && !citation.cell && citation.page ? `стр. ${citation.page}` : "",
    ].filter(Boolean).join(", ");
    draw(`${index + 1}. ${citation.sourceFile}${place ? ` (${place})` : ""}`, 10, true);
    draw(citation.text, 10, false);
    y -= 4;
  });
  return Buffer.from(await pdf.save());
}

export async function buildSmetaExportXlsx(calcId?: string): Promise<Buffer> {
  const data = readAppData();
  const calc = data.calculations.find((c) => c.id === (calcId ?? "c-1")) ?? data.calculations[0];
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Works");
  ws.addRow(["code", "name", "unit", "quantity"]);
  ws.getRow(1).font = { bold: true };
  if (calc) {
    for (const p of calc.positions) {
      ws.addRow([p.code, p.name, p.unit, p.quantity]);
    }
  }
  formatWorksheet(ws, { numberColumns: [4] });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export async function buildDirectoryTemplate(
  type: "normy" | "rascenki" | "ceny" | "profil" | "park"
): Promise<Buffer> {
  const headers =
    type === "normy"
      ? ["code", "name", "unit", "labor"]
      : type === "rascenki"
        ? ["code", "category", "work", "department", "unit", "rate"]
        : type === "ceny"
          ? [
              "code",
              "category",
              "name",
              "unit",
              "rate_1s_kpi085",
              "rate_2s_kpi085",
              "rate_1s_kpi10",
              "rate_2s_kpi10",
              "price",
            ]
          : type === "park"
            ? ["code", "category", "name", "qty", "unit"]
            : ["region", "okpd", "maxNmck"];
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Template");
  ws.addRow(headers);
  ws.getRow(1).font = { bold: true };
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export async function parseDirectoryXlsx(
  buf: Buffer
): Promise<Record<string, string | number>[]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ExcelJS.Buffer);
  const ws = wb.worksheets[0];
  if (!ws) return [];
  const headerRow = ws.getRow(1);
  const headers: string[] = [];
  headerRow.eachCell((cell, col) => {
    headers[col] = String(cell.value ?? `col${col}`).trim();
  });
  const rows: Record<string, string | number>[] = [];
  ws.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const obj: Record<string, string | number> = {};
    let empty = true;
    headers.forEach((h, col) => {
      if (!h) return;
      const raw = row.getCell(col).value;
      if (raw === null || raw === undefined || raw === "") return;
      empty = false;
      const num = Number(raw);
      obj[h] = Number.isFinite(num) && String(raw).trim() !== "" ? num : String(raw);
    });
    if (!empty) rows.push(obj);
  });
  return rows;
}

function sheetCellText(value: ExcelJS.CellValue): string {
  if (value == null) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value).trim();
  if (value instanceof Date) return "";
  if (typeof value === "object" && "richText" in value && Array.isArray(value.richText)) {
    return value.richText.map((part) => part.text ?? "").join("").trim();
  }
  if (typeof value === "object" && "result" in value) return sheetCellText(value.result as ExcelJS.CellValue);
  if (typeof value === "object" && "text" in value && typeof value.text === "string") return value.text.trim();
  return "";
}

function sheetCellNumber(value: ExcelJS.CellValue): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value && typeof value === "object" && "result" in value) return sheetCellNumber(value.result as ExcelJS.CellValue);
  const text = sheetCellText(value).replace(/\s/g, "").replace(",", ".");
  if (!text) return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

export async function parseSmetaXlsx(buf: Buffer): Promise<{ code: string; quantity: number; name?: string }[]> {
  try {
    const parsed = await parseGrandBuffer(buf);
    if (parsed) {
      const key = estimateKey(parsed.estimateNumber);
      return parsed.positions.flatMap((position) => {
        if (isApprovalBanner(position.name, position.code)) return [];
        return [{
          code: key ? `${key} · ${position.code}` : position.code,
          quantity: position.quantity,
          name: position.name,
        }];
      });
    }
  } catch {
    // не форма ГРАНД-Сметы — ниже простой разбор колонок
  }
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ExcelJS.Buffer);
  const ws = wb.worksheets[0];
  if (!ws) return [];
  const rows: { code: string; quantity: number; name?: string }[] = [];
  ws.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    const code = sheetCellText(row.getCell(1).value);
    const name = sheetCellText(row.getCell(2).value);
    if (isApprovalBanner(name, code) || isApprovalBanner(code)) return;
    const quantity = sheetCellNumber(row.getCell(4).value) ?? sheetCellNumber(row.getCell(3).value);
    if (code && quantity != null) rows.push({ code, quantity, name });
  });
  return rows;
}

export type ClientMaterialRow = {
  sourceRow: number;
  sourceCode: string;
  workName: string;
  section: string;
  materialName: string;
  quantity: number;
  unit: string;
  rate: number | null;
};

/** Parse the client's multi-sheet workbook without treating its first sheet as a generic estimate. */
export async function parseClientMaterialsXlsx(buf: Buffer): Promise<ClientMaterialRow[]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ExcelJS.Buffer);
  const ws = wb.getWorksheet("Материалы");
  if (!ws) throw new Error('В книге не найден лист «Материалы»');
  const headerRow = ws.getRow(14);
  const headers = new Map<string, number>();
  headerRow.eachCell((cell, col) => {
    headers.set(String(cell.value ?? "").trim().toLocaleLowerCase("ru-RU"), col);
  });
  const col = (name: string) => headers.get(name.toLocaleLowerCase("ru-RU"));
  const workCol = col("Работа ГПР");
  const sectionCol = col("Раздел");
  const codeCol = col("Код ВОР");
  const materialCol = col("Материал / конструкция");
  const quantityCol = col("Кол-во для цены");
  const unitCol = col("Ед. цены");
  const rateCol = col("Цена за ед., руб.");
  if (![workCol, sectionCol, codeCol, materialCol, quantityCol, unitCol, rateCol].every(Boolean)) {
    throw new Error('Лист «Материалы»: не найдены ожидаемые колонки шаблона клиента');
  }
  const read = (row: ExcelJS.Row, column: number) => {
    const value = row.getCell(column).value;
    if (value && typeof value === "object" && "result" in value) return value.result;
    return value;
  };
  const rows: ClientMaterialRow[] = [];
  ws.eachRow((row, rowNumber) => {
    if (rowNumber <= 14) return;
    const workName = String(read(row, workCol!) ?? "").trim();
    const materialName = String(read(row, materialCol!) ?? "").trim();
    if (!workName || !materialName) return;
    const quantity = Number(read(row, quantityCol!));
    if (!Number.isFinite(quantity) || quantity < 0) return;
    const rawRate = read(row, rateCol!);
    const parsedRate = Number(rawRate);
    rows.push({
      sourceRow: row.number,
      sourceCode: String(read(row, codeCol!) ?? "").trim(),
      workName,
      section: String(read(row, sectionCol!) ?? "").trim(),
      materialName,
      quantity,
      unit: String(read(row, unitCol!) ?? "").trim(),
      // Zero/missing prices are not treated as confirmed rates.
      rate: Number.isFinite(parsedRate) && parsedRate > 0 ? parsedRate : null,
    });
  });
  if (!rows.length) throw new Error('На листе «Материалы» нет строк с работой и материалом');
  return rows;
}
