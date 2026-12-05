/**
 * Work quote, packaged schedule, purchase list and cash plan.
 * A customer estimate is a source, not the calculation.
 * Missing numbers stay unmarked as a price: the line says what is missing.
 */
import { matchSiteWorkKind, placeStagePhases, workTypeHint, type WorkType } from "@/lib/commercial-packages";
import { DURATION_NO_NORM_NOTE } from "@/lib/estimate-stages";
import type { CalcPosition, GprStage, GprStageResource, MoneyPayment } from "@/lib/types";

export type CostOrigin = "own_norm" | "general_norm" | "subcontract" | "estimate" | "unpriced";

export const COST_ORIGIN_LABEL: Record<CostOrigin, string> = {
  own_norm: "своя норма",
  general_norm: "общестрой норма",
  subcontract: "субподряд",
  estimate: "оценка",
  unpriced: "нет цены",
};

export interface WorkQuoteLine {
  id: string;
  phase: string;
  name: string;
  unit: string;
  quantity: number;
  rate: number | null;
  amount: number | null;
  origin: CostOrigin;
  note: string;
  sourceCount: number;
  /** Share of the customer document total, by norm-hours. Not the trade price. */
  customerEstimateAmount?: number;
}

export interface WorkQuote {
  lines: WorkQuoteLine[];
  note: string;
  customerEstimateNote?: string;
}

export interface PurchaseMaterial {
  name: string;
  unit: string;
  quantity: number;
  needBy: string | null;
  stageName: string;
}

type SourceRow = Pick<
  CalcPosition,
  | "id"
  | "code"
  | "name"
  | "unit"
  | "quantity"
  | "rate"
  | "rateMissing"
  | "rateBasis"
  | "isWorkItem"
  | "resourceKind"
  | "laborHours"
  | "sourceSectionName"
  | "sourceWorkName"
  | "sourcePositionId"
  | "sourceDocumentId"
> & { customerRate?: number };

const PHASES: Array<{ id: string; title: string; rank: number; types: WorkType[] }> = [
  { id: "prep", title: "Подготовка", rank: 0, types: ["prep"] },
  { id: "earth", title: "Земляные работы", rank: 1, types: ["earth", "drilling"] },
  { id: "base", title: "Основания", rank: 2, types: ["piles"] },
  { id: "structure", title: "Конструкции", rank: 3, types: ["formwork", "rebar", "concrete", "install"] },
  { id: "finish", title: "Покрытия и отделка", rank: 4, types: ["test"] },
  { id: "landscape", title: "Благоустройство", rank: 5, types: ["backfill", "landscape"] },
  { id: "other", title: "Прочие работы", rank: 6, types: ["unknown"] },
];

export function isPriceListLine(name: string, code = ""): boolean {
  return /прейскурант|прайс-лист|тариф на услуг/iu.test(`${code} ${name}`);
}

export function isReturnLine(name: string): boolean {
  return /^возврат\s*:/iu.test(name.trim());
}

export function isPlaceholderResource(name: string): boolean {
  return /^(?:бригада\s*[·\-]|указать\s+(?:технику|транспорт|материалы|бригаду))/iu.test(name.trim());
}

function hourUnit(unit: string): boolean {
  return /(?:маш|чел|н)\s*[.\u00b7\-]*\s*ч/iu.test(unit);
}

function subcontractLine(name: string, code = ""): boolean {
  return isPriceListLine(name, code) || /субподряд|услуг[аи]\s+сторон|аренда\s+(?:техник|механизм)/iu.test(name);
}

/** Whole-word floor forms, including полах/полам/полами. Not полотно, полоса, or поле. */
const FLOOR_WORD = /(?<![а-яё])пол(?:овыми|овая|овой|ового|овую|овое|овые|овых|овым|овом|овою|ами|ах|ам|ов|ом|ы|а|у)?(?![а-яё])/iu;
/** Разборка, not the adjective разборный in сборно-разборные. */
const DEMOLITION_WORD = /демонтаж|разборк/iu;

/** GESN collection → phase. Checked after the work name and before a loose section word such as «покрытия». */
const CHAPTER_PHASE: Record<string, string> = {
  "01": "earth",
  "06": "structure",
  "07": "structure",
  "08": "structure",
  "09": "structure",
  "53": "structure",
  "10": "finish",
  "11": "finish",
  "12": "finish",
  "13": "finish",
  "15": "finish",
  "20": "finish",
  "26": "finish",
  "46": "finish",
  "61": "finish",
  "62": "finish",
};

function phaseOf(name: string, section = "", code = ""): (typeof PHASES)[number] {
  const pick = (text: string) => {
    if (DEMOLITION_WORD.test(text)) return PHASES[0]!;
    if (/основан|подушк|подсып|щебен|геотекстил/iu.test(text)) return PHASES[2]!;
    if (/планировк|бульдозер|земл|транше|котлован|выемк|насып/iu.test(text)) return PHASES[1]!;
    if (/кровл|акз|антикор|окраск|покраск/iu.test(text) || FLOOR_WORD.test(text)) return PHASES[4]!;
    if (/покрыти|отделк/iu.test(text)) return PHASES[4]!;
    if (/подготов|расчист|мобилиз/iu.test(text)) return PHASES[0]!;
    if (/благоустр|рекультивац|озелен/iu.test(text)) return PHASES[5]!;
    return null;
  };
  const head = name.split(":")[0] ?? name;
  const fromName = pick(head);
  // «бетонной подготовки» is a GESN work, not site mobilisation. A chapter outranks that word.
  // Demolition, earth and bases still come from the name.
  const prepByWord = fromName?.id === "prep" && /подготов|расчист|мобилиз/iu.test(head) && !DEMOLITION_WORD.test(head);
  if (fromName && fromName.id !== "finish" && !prepByWord) return fromName;
  // The row name decides demolition. The same word in the section does not.
  if (DEMOLITION_WORD.test(head)) return PHASES[0]!;
  if (/кровл|акз|антикор|окраск|покраск/iu.test(head) || FLOOR_WORD.test(head)) return PHASES[4]!;
  const chapter = gesnChapter(code);
  const fromChapter = chapter ? PHASES.find((phase) => phase.id === CHAPTER_PHASE[chapter]) : undefined;
  if (fromChapter) return fromChapter;
  return fromName ?? pick(section) ?? PHASES.find((phase) => phase.types.includes(workTypeHint(name, section))) ?? PHASES[6]!;
}

/**
 * Person-hours per physical unit. The key is a GESN collection (09, 11, 12…), not a line cipher.
 * Coarse trade rates, not a GESN norm line.
 */
const CHAPTER_HOURS: Record<string, Record<string, number>> = {
  "01": { м3: 1.5, м2: 0.12, м: 0.4, т: 2 },
  "06": { м3: 4.5, м2: 0.35, т: 12, шт: 1.5 },
  "07": { м3: 3.5, шт: 0.8, т: 10, м2: 0.4 },
  "08": { м3: 5.5, м2: 0.8, т: 6, шт: 0.4 },
  "09": { т: 16, шт: 5, м: 0.8, м2: 0.45 },
  "10": { м2: 0.7, м3: 6, м: 0.35, шт: 3 },
  "11": { м2: 0.9, м: 0.4 },
  "12": { м2: 1.1, м: 0.6 },
  "13": { м2: 0.4, м: 0.25, т: 8 },
  "15": { м2: 0.4, м: 0.2 },
  "20": { шт: 4, м2: 1.2 },
  "26": { м2: 0.35, м3: 1.2, м: 0.2 },
  "46": { м2: 0.35, м3: 1.2, т: 8, шт: 2, м: 0.2 },
  "53": { м3: 6, м2: 1.2, м: 0.5 },
  "61": { м2: 0.55 },
  "62": { м2: 0.25 },
};

/** Keyword fallback when the cipher is missing or the collection has no rate for the unit. */
const KEYWORD_HOURS: Array<{ match: RegExp; perUnit: Record<string, number> }> = [
  { match: DEMOLITION_WORD, perUnit: CHAPTER_HOURS["46"]! },
  { match: /кровл/iu, perUnit: CHAPTER_HOURS["12"]! },
  { match: /изоляц|утеплит|пароизол/iu, perUnit: CHAPTER_HOURS["26"]! },
  { match: FLOOR_WORD, perUnit: CHAPTER_HOURS["11"]! },
  { match: /покрыт/iu, perUnit: CHAPTER_HOURS["11"]! },
  { match: /акз|антикор|окрас|покрас|грунтов/iu, perUnit: CHAPTER_HOURS["13"]! },
  { match: /кладк/iu, perUnit: CHAPTER_HOURS["08"]! },
  { match: /бетон/iu, perUnit: CHAPTER_HOURS["06"]! },
  { match: /земл|транше|котлован|планиров|насып|выемк/iu, perUnit: CHAPTER_HOURS["01"]! },
  { match: /(?<!де)монтаж|металлоконструк|фахверк/iu, perUnit: CHAPTER_HOURS["09"]! },
  { match: /штукат|шпатл|обо[ий]|облицов/iu, perUnit: CHAPTER_HOURS["15"]! },
];

const DEFAULT_PACK_CREW = 4;

function foldUnit(unit: string): string {
  return unit.toLocaleLowerCase("ru-RU").replace(/ё/g, "е").replace(/\s+/g, "").replace("м²", "м2").replace("м³", "м3").replace("м2.", "м2");
}

/** «100 м2» is 100 square metres, «10 т» is 10 tonnes, «1т» is a tonne. */
export function parseMeasuredUnit(unit: string): { multiplier: number; base: string } | null {
  const folded = foldUnit(unit).replace(/тн$/, "т").replace(/(\d)тн/, "$1т");
  const match = /^(\d+(?:[.,]\d+)?)?(м2|м3|шт|кг|т|м)$/u.exec(folded);
  if (!match?.[2]) return null;
  const multiplier = match[1] ? Number(match[1].replace(",", ".")) : 1;
  if (!(multiplier > 0)) return null;
  return { multiplier, base: match[2] };
}

/** Leading collection of a GESN/FER cipher: 09-03-002-05 and ФЕР12-01 are collections 09 and 12. */
export function gesnChapter(code: string): string | null {
  const text = code.trim();
  const prefixed = /(?:ГЭСН|ФЕР|ТЕР|ТЕРР)\s*(\d{2})/iu.exec(text);
  if (prefixed?.[1]) return prefixed[1];
  const plain = /^(\d{2})(?:-|\.|$)/u.exec(text);
  return plain?.[1] ?? null;
}

function hoursPerUnit(name: string, section: string, base: string, code: string): number {
  // Cipher and the row name come before the section. «Демонтаж» in the section
  // must not price a floor, paint or roof line as chapter 46.
  if (DEMOLITION_WORD.test(name)) return CHAPTER_HOURS["46"]?.[base] ?? 0;
  const chapter = gesnChapter(code);
  const fromChapter = chapter ? CHAPTER_HOURS[chapter]?.[base] : undefined;
  if (fromChapter && fromChapter > 0) return fromChapter;
  const fromName = KEYWORD_HOURS.find((item) => item.match.test(name));
  const nameHours = fromName?.perUnit[base] ?? 0;
  if (nameHours > 0) return nameHours;
  const fromSection = KEYWORD_HOURS.find((item) => item.match !== DEMOLITION_WORD && item.match.test(section));
  return fromSection?.perUnit[base] ?? 0;
}

/** Hours from the trade table. Zero means this name, cipher and unit have no aggregated norm. */
export function aggregateLaborHours(name: string, section: string, unit: string, quantity: number, code = ""): number {
  if (!(quantity > 0)) return 0;
  const measured = parseMeasuredUnit(unit);
  if (!measured) return 0;
  const per = hoursPerUnit(name, section, measured.base, code);
  if (!(per > 0)) return 0;
  return roundMoney(Math.abs(quantity) * measured.multiplier * per);
}

type NormLaborRow = Pick<CalcPosition, "id" | "name" | "code" | "unit" | "quantity" | "isWorkItem" | "costRole" | "sourceSectionName" | "sourceWorkName" | "laborHours" | "rate" | "rateMissing" | "rateBasis" | "resourceKind">;

function personHours(row: Pick<NormLaborRow, "laborHours" | "unit" | "quantity">): number {
  if ((row.laborHours ?? 0) > 0) return row.laborHours ?? 0;
  if (hourUnit(row.unit) && /чел/iu.test(row.unit)) return Math.abs(row.quantity);
  return 0;
}

/**
 * The work's own hours, or the чел.-ч rows nested under the same work name.
 * A nested row is claimed once: repeated estimate names must not add that pool again,
 * and a later row with the same name must not also take the chapter norm.
 */
function statedWorkHours(
  row: NormLaborRow,
  rows: NormLaborRow[],
  claimed: Set<string>,
): { hours: number; poolAlreadyUsed: boolean } {
  const own = personHours(row);
  if (own > 0) return { hours: own, poolAlreadyUsed: false };
  const name = (row.sourceWorkName || row.name).trim();
  if (!name) return { hours: 0, poolAlreadyUsed: false };
  let hours = 0;
  let sawClaimed = false;
  for (const other of rows) {
    if (other.id === row.id || other.isWorkItem) continue;
    if ((other.sourceWorkName || "").trim() !== name) continue;
    const part = personHours(other);
    if (!(part > 0)) continue;
    if (claimed.has(other.id)) {
      sawClaimed = true;
      continue;
    }
    claimed.add(other.id);
    hours += part;
  }
  return { hours, poolAlreadyUsed: hours === 0 && sawClaimed };
}

function ownWorkAmount(row: NormLaborRow): number {
  if (!(row.rate > 0) || row.rateMissing) return 0;
  if (!Number.isFinite(row.quantity) || row.quantity === 0) return 0;
  return roundMoney(Math.abs(row.quantity) * row.rate);
}

/**
 * Labor of customer-source works that have no company labor line.
 * Same order as the work quote: a directory rate, then stated hours, then the chapter norm.
 * A customer price on the line is not copied into the official cost. Drilling and pipe stay on their own schedule.
 * Hour amounts use the bare person-hour rate; the district fold is applied later.
 */
export function customerWorkNormLabor(
  rows: NormLaborRow[],
  personHourRate: number,
): { hours: number; amount: number } {
  const tariff = personHourRate > 0 ? personHourRate : 0;
  const claimed = new Set<string>();
  let hours = 0;
  let amount = 0;
  for (const row of rows) {
    if (row.costRole !== "customer_source" || !row.isWorkItem) continue;
    const kind = matchSiteWorkKind(row.name);
    if (kind === "drilling" || kind === "pipe") continue;
    // A directory amount does not depend on the personnel tariff.
    const priced = row.rateBasis ? ownWorkAmount(row) : 0;
    if (priced > 0) {
      amount += priced;
      continue;
    }
    const stated = statedWorkHours(row, rows, claimed);
    if (stated.hours > 0) {
      if (tariff > 0) {
        hours += stated.hours;
        amount += roundMoney(stated.hours * tariff);
      }
      continue;
    }
    if (stated.poolAlreadyUsed) continue;
    if (!(tariff > 0)) continue;
    // A customer price on the line stays in the reference reprice. Chapter hours
    // must not replace it or the screen stops showing that reprice.
    if (row.rate > 0) continue;
    const norm = aggregateLaborHours(row.name, row.sourceSectionName ?? "", row.unit, row.quantity, row.code);
    if (norm > 0) {
      hours += norm;
      amount += roundMoney(norm * tariff);
    }
  }
  return { hours: roundMoney(hours), amount: roundMoney(amount) };
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

function rowHours(row: SourceRow): number {
  if ((row.laborHours ?? 0) > 0) return row.laborHours ?? 0;
  if (hourUnit(row.unit) && /чел/iu.test(row.unit)) return Math.abs(row.quantity);
  return 0;
}

function hoursForWork(row: SourceRow, all: SourceRow[]): number {
  const own = rowHours(row);
  if (own > 0) return own;
  const name = (row.sourceWorkName || row.name).trim();
  if (!name) return 0;
  return all
    .filter((other) => other.id !== row.id && !other.isWorkItem && (other.sourceWorkName || "").trim() === name)
    .reduce((sum, other) => sum + rowHours(other), 0);
}

function memberAmount(row: SourceRow, personHourRate: number, statedHours: number): { origin: CostOrigin; amount: number; norm: boolean } | null {
  if (row.rateBasis && row.rate > 0 && !row.rateMissing) {
    return { origin: "own_norm", amount: roundMoney(Math.abs(row.quantity) * row.rate), norm: false };
  }
  if (statedHours > 0 && personHourRate > 0) {
    return { origin: "general_norm", amount: roundMoney(statedHours * personHourRate), norm: false };
  }
  const customer = row.customerRate ?? 0;
  if (customer > 0 && Number.isFinite(row.quantity) && row.quantity !== 0) {
    return {
      origin: subcontractLine(row.name, row.code) ? "subcontract" : "estimate",
      amount: roundMoney(Math.abs(row.quantity) * customer),
      norm: false,
    };
  }
  if (row.rate > 0 && !row.rateMissing && Number.isFinite(row.quantity) && row.quantity !== 0) {
    return {
      origin: subcontractLine(row.name, row.code) ? "subcontract" : "estimate",
      amount: roundMoney(Math.abs(row.quantity) * row.rate),
      norm: false,
    };
  }
  const normHours = aggregateLaborHours(row.name, row.sourceSectionName ?? row.sourceWorkName ?? "", row.unit, row.quantity, row.code);
  if (normHours > 0 && personHourRate > 0) {
    return { origin: "general_norm", amount: roundMoney(normHours * personHourRate), norm: true };
  }
  return null;
}

function isWorkRow(row: SourceRow): boolean {
  if (row.isWorkItem) return true;
  if (isPlaceholderResource(row.name) || isReturnLine(row.name) || isPriceListLine(row.name, row.code)) return false;
  if (hourUnit(row.unit)) return false;
  if (row.resourceKind === "material" || row.resourceKind === "labor" || row.resourceKind === "equipment" || row.resourceKind === "bus") return false;
  return /^(?:ГЭСН|ФЕР|ТЕР|ЕНИР|ФирЕР)/iu.test(row.code.trim());
}

function skipNoise(row: SourceRow): boolean {
  return !row.name.trim() || /^(?:НР|СП)$/iu.test(row.code.trim());
}

function laborBasis(row: SourceRow, all: SourceRow[]): number {
  const stated = hoursForWork(row, all);
  if (stated > 0) return stated;
  return aggregateLaborHours(row.name, row.sourceSectionName ?? row.sourceWorkName ?? "", row.unit, row.quantity, row.code);
}

/** Document total shared by norm-hours. A reference next to the trade price, not a replacement. */
function customerEstimateShares(
  works: SourceRow[],
  totals: Array<{ documentId: string; total: number }>,
  all: SourceRow[],
): Map<string, number> {
  const totalOf = new Map(totals.filter((item) => item.total > 0 && item.documentId).map((item) => [item.documentId, item.total]));
  const share = new Map<string, number>();
  const groups = new Map<string, SourceRow[]>();
  for (const row of works) {
    const documentId = row.sourceDocumentId ?? "";
    if (!documentId || !totalOf.has(documentId) || subcontractLine(row.name, row.code)) continue;
    groups.set(documentId, [...(groups.get(documentId) ?? []), row]);
  }
  for (const [documentId, members] of groups) {
    const weighted = members.map((row) => ({ id: row.id, hours: laborBasis(row, all) }));
    const sum = weighted.reduce((total, item) => total + item.hours, 0);
    const documentTotal = totalOf.get(documentId) ?? 0;
    if (!(sum > 0) || !(documentTotal > 0)) continue;
    for (const item of weighted) {
      if (item.hours > 0) share.set(item.id, roundMoney(documentTotal * item.hours / sum));
    }
  }
  return share;
}

/** One priced line per technological phase. Resource rows stay out of the bill. */
export function buildWorkQuote(rows: SourceRow[], opts?: {
  personHourRate?: number;
  documentTotals?: Array<{ documentId: string; total: number }>;
}): WorkQuote {
  const personHourRate = opts?.personHourRate ?? 0;
  const works = rows.filter((row) => !skipNoise(row) && (isWorkRow(row) || subcontractLine(row.name, row.code)));
  if (!works.length) {
    return {
      lines: [],
      note: rows.length
        ? "В документах нет работ: есть только ресурсы, прейскурант или возврат. Расчёт по ним не строится."
        : "В документах нет распознанных работ. Расчёт не из чего собрать.",
    };
  }
  const shares = customerEstimateShares(works, opts?.documentTotals ?? [], rows);
  const groups = new Map<string, { phase: (typeof PHASES)[number]; rows: SourceRow[] }>();
  for (const row of works) {
    const phase = subcontractLine(row.name, row.code)
      ? { id: "sub", title: "Субподряд", rank: 7, types: [] as WorkType[] }
      : phaseOf(row.name, row.sourceSectionName ?? row.sourceWorkName ?? "", row.code);
    const group = groups.get(phase.id) ?? { phase, rows: [] };
    group.rows.push(row);
    groups.set(phase.id, group);
  }
  const lines: WorkQuoteLine[] = [...groups.values()]
    .sort((left, right) => left.phase.rank - right.phase.rank)
    .map(({ phase, rows: members }) => {
      const priced = members
        .map((row) => ({ row, money: memberAmount(row, personHourRate, hoursForWork(row, rows)) }))
        .filter((item): item is { row: SourceRow; money: { origin: CostOrigin; amount: number; norm: boolean } } => item.money != null);
      const units = new Set(members.map((row) => row.unit.trim()).filter(Boolean));
      const sameUnit = units.size === 1;
      const quantity = sameUnit
        ? roundMoney(members.reduce((sum, row) => sum + Math.abs(row.quantity), 0))
        : members.length;
      const unit = sameUnit ? [...units][0]! : "работа";
      const missing = members.length - priced.length;
      const estimateAmount = roundMoney(members.reduce((sum, row) => sum + (shares.get(row.id) ?? 0), 0));
      const estimateNote = estimateAmount > 0 ? "оценка (итог сметы заказчика)" : "";
      if (!priced.length) {
        return {
          id: `wq-${phase.id}`,
          phase: phase.title,
          name: phase.title,
          unit,
          quantity,
          rate: null,
          amount: null,
          origin: "unpriced" as const,
          note: [
            subcontractLine(members[0]?.name ?? "", members[0]?.code ?? "")
              ? "субподряд: нет ставки, нужна оценка"
              : "нет цены: нет своей нормы, нет часов ГЭСН/ЕНиР и нет ставки в смете",
            estimateNote,
          ].filter(Boolean).join(" · "),
          sourceCount: members.length,
          ...(estimateAmount > 0 ? { customerEstimateAmount: estimateAmount } : {}),
        };
      }
      const amount = roundMoney(priced.reduce((sum, item) => sum + item.money.amount, 0));
      const origins = [...new Set(priced.map((item) => item.money.origin))];
      const origin = origins.length === 1 ? origins[0]! : "estimate";
      const note = [
        origins.map((item) => COST_ORIGIN_LABEL[item]).join(", "),
        priced.some((item) => item.money.norm) ? "укрупнённая норма по главе ГЭСН и единице" : "",
        estimateNote,
        missing ? `без цены: ${missing} из ${members.length}` : `${members.length} поз.`,
      ].filter(Boolean).join(" · ");
      return {
        id: `wq-${phase.id}`,
        phase: phase.title,
        name: phase.title,
        unit,
        quantity,
        rate: quantity > 0 ? roundMoney(amount / quantity) : null,
        amount,
        origin,
        note,
        sourceCount: members.length,
        ...(estimateAmount > 0 ? { customerEstimateAmount: estimateAmount } : {}),
      };
    });
  const unpriced = lines.filter((line) => line.origin === "unpriced").length;
  const hasEstimate = lines.some((line) => (line.customerEstimateAmount ?? 0) > 0);
  return {
    lines,
    note: unpriced
      ? `Укрупнённые работы: ${lines.length}. Без цены: ${unpriced} — для них нет нормы и нет ставки.`
      : `Укрупнённые работы: ${lines.length}. У каждой строки указан источник цены.`,
    ...(hasEstimate ? { customerEstimateNote: "Оценка из итога сметы заказчика разложена по работам пропорционально нормо-часам. Это ориентир рядом с общестроем." } : {}),
  };
}

function durationFromHours(hours: number, crew: number, shiftHours: number, shifts: number): number | null {
  if (!(hours > 0) || !(crew > 0) || !(shiftHours > 0) || !(shifts > 0)) return null;
  return Math.ceil(hours / (crew * shiftHours * shifts));
}

/**
 * A schedule built from stated labor hours, graph-15 or an ЕНиР/file-4 norm
 * stays line-by-line. Pulp and drilling are that schedule.
 * A single output shift or a ГЭСН cipher on an otherwise dateless estimate is not enough:
 * those dumps are packaged into phases.
 */
function stageIsNormativeMark(
  stage: Pick<GprStage, "durationBasis" | "benchmarkSource" | "durationNote" | "durationDays">,
  undatedLaborHours: boolean,
): boolean {
  const source = stage.benchmarkSource ?? "";
  const note = stage.durationNote ?? "";
  if (stage.durationBasis === "site_daily") return true;
  if (/88-127|0-68|ЕНиР/u.test(source)) return true;
  // A machine-hour line with no fleet stays its own stage.
  if (/машин/u.test(note)) return true;
  const dated = (stage.durationDays ?? 0) > 0;
  if (dated && (source.startsWith("Нормативные часы") || note.includes("Нужна бригада"))) return true;
  // Creating a graph keeps a file-hour line as its own stage. Recalculate does not:
  // undated «Нужна бригада» on a general-construction sheet is not a schedule.
  if (undatedLaborHours && (source.startsWith("Нормативные часы") || note.includes("Нужна бригада"))) return true;
  return false;
}

export function isNormativeSchedule(
  stages: Array<Pick<GprStage, "durationBasis" | "benchmarkSource" | "durationNote" | "durationDays"> & { name?: string; sectionName?: string }>,
  opts?: { undatedLaborHours?: boolean },
): boolean {
  if (!stages.length) return false;
  const undatedLaborHours = opts?.undatedLaborHours !== false;
  // Drilling and pulp stay line-by-line even when the day count is only on part of the lines.
  if (stages.some((stage) => {
    const source = stage.benchmarkSource ?? "";
    if (stage.durationBasis === "site_daily") return true;
    if (/88-127|0-68|ЕНиР/u.test(source)) return true;
    const kind = matchSiteWorkKind(`${stage.sectionName ?? ""} ${stage.name ?? ""}`);
    return kind === "drilling" || kind === "pipe";
  })) return true;
  const marked = stages.filter((stage) => stageIsNormativeMark(stage, undatedLaborHours)).length;
  if (marked / stages.length >= 0.5) return true;
  const dated = stages.filter((stage) => (stage.durationDays ?? 0) > 0).length;
  return dated / stages.length >= 0.5;
}

/** Collapse a flat estimate list into technological phases. Crew and machines are resources. */
export function packageLooseWorks(input: {
  positions: SourceRow[];
  anchor: string;
  weekendDays: number[];
  shiftsPerDay: number;
  hoursPerShift: number;
}): GprStage[] {
  const works = input.positions.filter((row) => !skipNoise(row) && isWorkRow(row) && !subcontractLine(row.name, row.code));
  if (!works.length) return [];
  const byPhase = new Map<string, { phase: (typeof PHASES)[number]; works: SourceRow[] }>();
  for (const row of works) {
    const phase = phaseOf(row.name, row.sourceSectionName ?? "", row.code);
    const group = byPhase.get(phase.id) ?? { phase, works: [] };
    group.works.push(row);
    byPhase.set(phase.id, group);
  }
  const ordered = [...byPhase.values()].sort((left, right) => left.phase.rank - right.phase.rank);
  const drafted = ordered.map(({ phase, works: members }) => {
    const names = new Set(members.map((row) => (row.sourceWorkName || row.name).trim()));
    const resources: GprStageResource[] = [];
    let hours = 0;
    let usedAggregate = false;
    for (const row of members) {
      const stated = hoursForWork(row, input.positions);
      if (stated > 0) {
        hours += stated;
        continue;
      }
      const norm = aggregateLaborHours(row.name, row.sourceSectionName ?? "", row.unit, row.quantity, row.code);
      if (norm > 0) {
        hours += norm;
        usedAggregate = true;
      }
    }
    let crew = 0;
    let crewAssumed = false;
    for (const row of input.positions) {
      if (skipNoise(row) || isPlaceholderResource(row.name) || isPriceListLine(row.name, row.code) || isReturnLine(row.name)) continue;
      if (row.isWorkItem) continue;
      const parent = (row.sourceWorkName || row.sourceSectionName || "").trim();
      if (parent) {
        const owned = names.has(parent) || members.some((work) => work.name === parent);
        if (!owned) continue;
      } else if (phaseOf(row.name, "").id !== phase.id) {
        continue;
      }
      if (hourUnit(row.unit) && (row.resourceKind === "labor" || /чел/iu.test(row.unit))) continue;
      if (row.resourceKind === "labor" && /чел/iu.test(row.unit)) {
        crew = Math.max(crew, Math.abs(row.quantity));
        resources.push({
          id: `res-${phase.id}-labor-${row.id}`,
          sourceKey: row.id,
          kind: "labor",
          name: row.name,
          quantity: Math.abs(row.quantity),
          unit: row.unit || "чел",
          rate: row.rate > 0 && !row.rateMissing ? row.rate : null,
          quantityBasis: "count_per_shift",
        });
        continue;
      }
      if (row.resourceKind === "equipment" || row.resourceKind === "bus") {
        resources.push({
          id: `res-${phase.id}-eq-${row.id}`,
          sourceKey: row.id,
          kind: row.resourceKind,
          name: row.name,
          quantity: Math.abs(row.quantity),
          unit: row.unit || "маш",
          rate: row.rate > 0 && !row.rateMissing ? row.rate : null,
          quantityBasis: hourUnit(row.unit) ? "total_hours" : "uncertain",
        });
        continue;
      }
      if (row.resourceKind === "material" && row.quantity > 0) {
        resources.push({
          id: `res-${phase.id}-mat-${row.id}`,
          sourceKey: row.id,
          kind: "material",
          name: row.name,
          quantity: row.quantity,
          unit: row.unit || "шт",
          rate: row.rate > 0 && !row.rateMissing ? row.rate : null,
          quantityBasis: "material_qty",
        });
      }
    }
    if (crew <= 0 && hours > 0) {
      crew = DEFAULT_PACK_CREW;
      crewAssumed = true;
    }
    const days = durationFromHours(hours, crew, input.hoursPerShift, input.shiftsPerDay);
    const note = days == null
      ? DURATION_NO_NORM_NOTE
      : [
          usedAggregate ? "Часы: укрупнённая норма по виду работ и единице, в смете нет ЗТ." : "",
          crewAssumed ? `Численность в смете не указана, для срока принята бригада ${crew}.` : "",
          `Длительность = ceil(чел.-ч / (бригада ${crew} × ${input.hoursPerShift} ч × ${input.shiftsPerDay} смены)) = ${days} дн.`,
        ].filter(Boolean).join(" ");
    return {
      id: `gs-pack-${phase.id}`,
      name: phase.title,
      sectionName: phase.title,
      workName: phase.title,
      workNames: [...names],
      start: input.anchor,
      end: input.anchor,
      sequence: phase.rank + 1,
      crewSize: crew,
      autoCrewSize: crew,
      durationBasis: days != null ? "output_shift" as const : "unconfirmed" as const,
      ...(days != null ? { durationDays: days } : {}),
      ...(hours > 0 ? { laborHours: hours, formulaVolume: hours } : {}),
      durationNote: note,
      estimatePositionIds: members.map((row) => row.id),
      resources,
      rank: phase.rank,
    };
  });
  const placed = placeStagePhases(
    input.anchor,
    input.weekendDays,
    drafted.map((stage) => ({ phase: stage.rank, durationDays: stage.durationDays ?? null })),
  );
  return drafted.map((stage, index) => {
    const spot = placed[index];
    const predecessor = spot?.dependsOn;
    const { rank: _rank, ...rest } = stage;
    void _rank;
    return {
      ...rest,
      start: spot?.start ?? input.anchor,
      end: spot?.end ?? input.anchor,
      ...(predecessor != null ? { dependsOn: drafted[predecessor]?.id, dependencyType: "FS" as const } : {}),
    };
  });
}

/** Materials to buy. Price lists and returns are not a purchase. */
export function purchaseMaterials(input: {
  stages?: Array<Pick<GprStage, "name" | "start" | "resources">>;
  positions?: SourceRow[];
}): PurchaseMaterial[] {
  const buckets = new Map<string, { name: string; unit: string; stageQty: number; linkedQty: number; unlinkedQty: number; needBy: string | null; stageName: string }>();
  const sourceBucket = new Map<string, string>();
  const keyOf = (name: string, unit: string) => `${name.trim().toLocaleLowerCase("ru-RU")}|${unit.trim().toLocaleLowerCase("ru-RU")}`;
  const ensure = (name: string, unit: string, stageName: string) => {
    const key = keyOf(name, unit);
    const prev = buckets.get(key);
    if (prev) return { key, bucket: prev };
    const bucket = { name: name.trim(), unit: unit || "шт", stageQty: 0, linkedQty: 0, unlinkedQty: 0, needBy: null as string | null, stageName };
    buckets.set(key, bucket);
    return { key, bucket };
  };
  for (const stage of input.stages ?? []) {
    for (const resource of stage.resources ?? []) {
      if (resource.kind !== "material" || !(resource.quantity > 0)) continue;
      if (isPriceListLine(resource.name) || isReturnLine(resource.name) || isPlaceholderResource(resource.name)) continue;
      const { key, bucket } = ensure(resource.name, resource.unit, stage.name);
      bucket.stageQty = roundMoney(bucket.stageQty + resource.quantity);
      const needBy = stage.start || null;
      if (needBy && (!bucket.needBy || needBy < bucket.needBy)) bucket.needBy = needBy;
      const keys = new Set<string>([
        ...(resource.sourceKey ? [resource.sourceKey] : []),
        ...(resource.sourceKeys ?? []),
      ]);
      for (const sourceKey of keys) sourceBucket.set(sourceKey, key);
    }
  }
  for (const row of input.positions ?? []) {
    if (row.resourceKind !== "material" || row.isWorkItem || !(row.quantity > 0)) continue;
    if (isPriceListLine(row.name, row.code) || isReturnLine(row.name) || isPlaceholderResource(row.name)) continue;
    const linked = sourceBucket.get(row.id) ?? (row.sourcePositionId ? sourceBucket.get(row.sourcePositionId) : undefined);
    if (linked) {
      const bucket = buckets.get(linked);
      if (bucket) bucket.linkedQty = roundMoney(bucket.linkedQty + row.quantity);
      continue;
    }
    const { bucket } = ensure(row.name, row.unit, row.sourceWorkName || row.sourceSectionName || "");
    bucket.unlinkedQty = roundMoney(bucket.unlinkedQty + row.quantity);
  }
  const rows: PurchaseMaterial[] = [];
  for (const bucket of buckets.values()) {
    const alreadyOnStage = bucket.stageQty > 0 ? Math.max(0, roundMoney(bucket.stageQty - bucket.linkedQty)) : 0;
    const extra = bucket.stageQty > 0
      ? Math.max(0, roundMoney(bucket.unlinkedQty - alreadyOnStage))
      : roundMoney(bucket.linkedQty + bucket.unlinkedQty);
    const quantity = bucket.stageQty > 0 ? roundMoney(bucket.stageQty + extra) : extra;
    if (!(quantity > 0)) continue;
    rows.push({
      name: bucket.name,
      unit: bucket.unit,
      quantity,
      needBy: bucket.stageQty > 0 ? bucket.needBy : null,
      stageName: bucket.stageName,
    });
  }
  return rows;
}

function dateParts(iso: string): { week: number; month: number } {
  const date = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return { week: 1, month: 1 };
  const month = date.getUTCMonth() + 1;
  const start = Date.UTC(date.getUTCFullYear(), 0, 1);
  const week = Math.max(1, Math.ceil((date.getTime() - start) / 604800000));
  return { week, month };
}

const ADVANCE_WORD = /аванс(?:ировани\p{L}*|овыми|овых|овые|ового|овому|овым|овом|овая|овой|овую|овое|овый|ами|ах|ов|ом|ая|ую|ое|ые|а|у|е)?/iu;

/** Words that may sit between «аванс» and its percent. Anything else is doubt, and then there is no advance. */
function advanceGapIsClear(gap: string): boolean {
  const rest = gap
    .replace(/в\s+течение\s+\d+(?:[.,]\d+)?(?:\s+\p{L}+){0,2}\s*(?:дн\p{L}*|сут\p{L}*)/giu, " ")
    .replace(/в\s+размере/giu, " ")
    .replace(/составляет|равен|равна|равно|не\s+более/giu, " ")
    .replace(/плат[её]ж\p{L}*/giu, " ")
    .replace(/по\s+договору/giu, " ")
    .replace(/от\s+(?:цен\p{L}*|стоимост\p{L}*|сумм\p{L}*)/giu, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return rest.length === 0;
}

/** Advance percent in the same sentence as «аванс». VAT, a penalty and any unclear percent are not an advance. */
function contractAdvancePercent(text: string): number {
  const sentences = text.split(/(?<=[.!?])\s+|\n\s*\n/u);
  for (const sentence of sentences) {
    const word = ADVANCE_WORD.exec(sentence);
    if (!word) continue;
    const after = sentence.slice(word.index + word[0].length);
    const found = /^((?:[^\S\n]*\n[^\S\n]*|[^.!?\n]){0,160}?)(\d+(?:[.,]\d+)?)\s*%/u.exec(after);
    if (!found || !advanceGapIsClear(found[1] ?? "")) continue;
    const percent = Number((found[2] ?? "").replace(",", "."));
    if (percent > 0 && percent <= 100) return percent;
  }
  return 0;
}

function resourceSpend(
  resource: NonNullable<GprStage["resources"]>[number],
  personHourRate: number,
  tariffBase = 0,
): { amount: number; note: string } | null {
  if (isPlaceholderResource(resource.name) || isPriceListLine(resource.name) || isReturnLine(resource.name)) return null;
  if (resource.kind === "labor" && !hourUnit(resource.unit)) return null;
  if (!(resource.quantity > 0)) return null;
  // A missing rate, or the bare person-hour tariff, is the same price as the quote: hours × tariff × district.
  // A different directory rate stays as stated.
  const tariffFill = resource.rate == null || !(resource.rate > 0) || (tariffBase > 0 && Math.abs(resource.rate - tariffBase) < 0.01);
  if (resource.kind === "labor" && hourUnit(resource.unit) && personHourRate > 0 && tariffFill) {
    return { amount: roundMoney(resource.quantity * personHourRate), note: "план ГПР · общестрой норма, чел.-ч" };
  }
  if (resource.rate != null && resource.rate > 0) {
    return { amount: roundMoney(resource.quantity * resource.rate), note: "план ГПР · ставка ресурса" };
  }
  return null;
}

export function planCashEvents(input: {
  stages: Array<Pick<GprStage, "id" | "name" | "start" | "resources" | "planVolume" | "laborHours">>;
  personHourRate?: number;
  /** Bare tariff before the district coefficient. A labor row priced at this rate is repriced with personHourRate. */
  personHourTariffBase?: number;
  contractText?: string;
  quoteTotal?: number;
  production?: Array<{ workName: string; fact: number; plan: number }>;
  manual?: MoneyPayment[];
}): MoneyPayment[] {
  const manual = (input.manual ?? []).filter((payment) => payment.origin == null || payment.origin === "manual");
  const auto: MoneyPayment[] = [];
  const personHourRate = input.personHourRate ?? 0;
  const tariffBase = input.personHourTariffBase ?? 0;
  input.stages.forEach((stage, stageIndex) => {
    const date = stage.start || new Date().toISOString().slice(0, 10);
    const parts = dateParts(date);
    const lines: Array<{ id: string; name: string; amount: number; note: string }> = [];
    let pricedHourLabor = false;
    for (const resource of stage.resources ?? []) {
      const spend = resourceSpend(resource, personHourRate, tariffBase);
      if (!spend) continue;
      if (resource.kind === "labor" && hourUnit(resource.unit)) pricedHourLabor = true;
      lines.push({ id: resource.id, name: resource.name, amount: spend.amount, note: spend.note });
    }
    if (!pricedHourLabor && (stage.laborHours ?? 0) > 0 && personHourRate > 0) {
      lines.push({
        id: `labor-${stage.id}`,
        name: "Труд",
        amount: roundMoney((stage.laborHours ?? 0) * personHourRate),
        note: "план ГПР · общестрой норма, чел.-ч",
      });
    }
    const stageCost = lines.reduce((sum, line) => sum + line.amount, 0);
    const factEntry = (input.production ?? []).find((entry) => entry.fact > 0 && entry.workName.trim() === stage.name.trim());
    const ratio = factEntry && factEntry.plan > 0 ? factEntry.fact / factEntry.plan : 0;
    const factAmount = ratio > 0 ? roundMoney(stageCost * ratio) : 0;
    const planLeft = ratio > 0 ? roundMoney(Math.max(0, stageCost - factAmount)) : stageCost;
    const scale = stageCost > 0 && ratio > 0 ? planLeft / stageCost : 1;
    if (scale > 0) {
      for (const line of lines) {
        const amount = ratio > 0 ? roundMoney(line.amount * scale) : line.amount;
        if (!(amount > 0)) continue;
        auto.push({
          id: `pay-gpr-${stageIndex}-${line.id}`,
          type: "spisanie",
          title: `Расход: ${line.name}`,
          amount,
          date,
          week: parts.week,
          month: parts.month,
          note: `${line.note} · ${stage.name}`,
          origin: "gpr",
        });
      }
    }
    if (factAmount > 0 && factEntry) {
      auto.push({
        id: `pay-fact-${stageIndex}`,
        type: "spisanie",
        title: `Факт: ${factEntry.workName}`,
        amount: factAmount,
        date,
        week: parts.week,
        month: parts.month,
        note: "факт с площадки · доля плана, прейскурант и возврат не входят",
        origin: "production",
      });
    }
  });
  const percent = contractAdvancePercent(input.contractText ?? "");
  const total = input.quoteTotal ?? 0;
  if (percent > 0 && percent <= 100 && total > 0) {
    const date = input.stages.find((stage) => stage.start)?.start || new Date().toISOString().slice(0, 10);
    const parts = dateParts(date);
    auto.push({
      id: "pay-contract-advance",
      type: "avans",
      title: `Аванс ${percent}% по договору`,
      amount: roundMoney(total * percent / 100),
      date,
      week: parts.week,
      month: parts.month,
      note: "условие договора",
      origin: "contract",
    });
  }
  return [...auto, ...manual];
}
