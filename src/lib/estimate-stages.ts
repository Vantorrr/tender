import {
  gesnHoursHint,
  constructionPhaseInfo,
  laborCrewSize,
  PHASE_DEFAULT_NOTE,
  placeByDuration,
  placeStagePhases,
  planCommercialStage,
  WORK_TYPE_RANK,
  workTypeHint,
  type ShiftOutputCandidate,
  type WorkType,
} from "@/lib/commercial-packages";
import { collectionWorkType } from "@/lib/fsnb-collections";
import { CLIENT_2X11_NO_WEEKENDS_SHIFT } from "@/lib/resource-schedule-model";
import { classifyDirectCostBucket, isWorkActivityName } from "@/lib/cost-engine";
import { isUnusableEstimateLine } from "@/lib/estimate-noise";
import { hoursOnPositions, lookupNormHours, type EstimateNormHours } from "@/lib/estimate-norm-hours";
import { mergeStageResources } from "@/lib/resource-merge";
import type { CalcPosition, GprStage, GprStageResource } from "@/lib/types";

export interface CommercialStageOptions {
  weekendDays: number[];
  shiftsPerDay: number;
  hoursPerShift?: number;
  lookups: ShiftOutputCandidate[];
  /** ЗТ / маш.-ч read from the estimate file when the calculation rows omit them. */
  normHours?: EstimateNormHours[];
}

/**
 * One stage per estimate section and work.
 * Identical materials merge only inside that pair, so a row from another section stays put.
 */
export const DURATION_NO_NORM_NOTE =
  "Нет нормы выработки и нормативных часов для этой работы. Длительность не назначена: задайте срок вручную или загрузите нормы.";

export const GPR_DATES_MISSING = "Срок не указан в документах — проставьте даты на графике";

function ruOrIsoDate(value: string): string | null {
  const iso = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) {
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : null;
  }
  const match = value.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})$/);
  if (!match) return null;
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const next = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const date = new Date(`${next}T00:00:00Z`);
  return date.getUTCFullYear() === year && date.getUTCMonth() + 1 === month && date.getUTCDate() === day ? next : null;
}

/** «г.» after a year is an abbreviation, not the end of a sentence. */
function normalizeScheduleText(text: string): string {
  return text.replace(/(\d{4})\s*г\./giu, "$1");
}

/**
 * A work interval is an explicit range or a named start and finish.
 * Loose dates (a protocol, a bid deadline) do not become the schedule.
 */
export function periodFromDocumentText(text: string): { start: string; end: string } | null {
  const normalized = normalizeScheduleText(text);
  const range = /с\s+(\d{1,2}[./]\d{1,2}[./]\d{4})\s+по\s+(\d{1,2}[./]\d{1,2}[./]\d{4})/iu.exec(normalized);
  if (range) {
    const around = normalized.slice(Math.max(0, range.index - 48), range.index + range[0].length + 48);
    const submissionOnly = /подач|заявк|протокол/iu.test(around) && !/работ|выполнен|производств/iu.test(around);
    const start = ruOrIsoDate(range[1]);
    const end = ruOrIsoDate(range[2]);
    if (!submissionOnly && start && end && start < end) return { start, end };
  }
  const startMatch = /начал\p{L}*(?:\s+работ\p{L}*)?\s+(\d{1,2}[./]\d{1,2}[./]\d{4}|\d{4}-\d{2}-\d{2})/iu.exec(normalized);
  const endMatch = /окончан\p{L}*(?:\s+работ\p{L}*)?\s+(\d{1,2}[./]\d{1,2}[./]\d{4}|\d{4}-\d{2}-\d{2})/iu.exec(normalized);
  if (startMatch && endMatch && /работ|выполнен|производств/iu.test(normalized)) {
    const start = ruOrIsoDate(startMatch[1]);
    const end = ruOrIsoDate(endMatch[1]);
    if (start && end && start < end) return { start, end };
  }
  return null;
}

const WORK_DURATION_CUE = /срок\s+выполнен|выполнен\p{L}*\s+работ|производств\p{L}*\s+работ|срок\s+работ/iu;
const OTHER_PERIOD_CUE = /(?<![\p{L}])(?:(?:пред|пере)?оплат|(?:пере)?обеспечен|гарант|при[её]мк|аванс|штраф|неустойк|пен[ия]|подач)\p{L}*(?![\p{L}])/iu;
const CALENDAR_DAYS = /(\d{1,4})\s+календарн\p{L}*\s+дн\p{L}*/iu;

/** One sentence. A date's dots and «г.» are not a sentence break. */
function scheduleSentences(text: string): string[] {
  return normalizeScheduleText(text)
    .split(/\n+|(?<=[.!?])\s+/u)
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Only a duration of the works themselves («срок выполнения работ»).
 * Warranty, payment, acceptance and bid clauses are skipped even when they
 * also mention the works. An earlier advance in another clause does not cancel
 * the works period.
 */
const MONTH_INDEX: Record<string, number> = {
  января: 1, февраля: 2, марта: 3, апреля: 4, мая: 5, июня: 6,
  июля: 7, августа: 8, сентября: 9, октября: 10, ноября: 11, декабря: 12,
};

export interface ScheduleDurationReading {
  calendarDays: number;
  method: string;
}

/**
 * Duration of the works. Working days use a five-day week (× 7/5).
 * A month without a calendar date is 30 days. The words in parentheses
 * («ста двадцати») are not a second number.
 */
export function scheduleDurationReading(text: string): ScheduleDurationReading | null {
  let signingMonths: ScheduleDurationReading | null = null;
  for (const sentence of scheduleSentences(text)) {
    let pendingWork = false;
    for (const clause of sentence.split(/[;,]\s*/u)) {
      const part = clause.trim();
      if (!part) continue;
      const blocked = OTHER_PERIOD_CUE.test(part);
      const work = WORK_DURATION_CUE.test(part);
      const withinWorks = /в течение/iu.test(part) && /выполн|работ/iu.test(part);
      if (blocked) {
        pendingWork = false;
        continue;
      }
      const open = work || withinWorks || pendingWork;
      const calendar = /(\d{1,4})\s*(?:\([^)]*\))?\s*календарн\p{L}*\s+дн/iu.exec(part);
      if (calendar && open) {
        const days = Number(calendar[1]);
        return { calendarDays: days, method: `${days} календарных дней, как в тексте.` };
      }
      const working = /(\d{1,4})\s+рабоч\p{L}*\s+дн/iu.exec(part);
      if (working && open) {
        const days = Number(working[1]);
        const calendarDays = Math.round(days * 7 / 5);
        return {
          calendarDays,
          method: `${days} рабочих дней пересчитаны в ${calendarDays} календарных: × 7/5, пятидневная неделя.`,
        };
      }
      const months = /(\d{1,3})\s+месяц/iu.exec(part);
      const contractLife = /действует|срок\s+действи/iu.test(part);
      if (!signingMonths && months && /подписан/iu.test(part) && !contractLife) {
        const count = Number(months[1]);
        const calendarDays = count * 30;
        signingMonths = {
          calendarDays,
          method: `${count} мес. приняты как ${calendarDays} календарных дней (месяц = 30 дней). Дата подписания в тексте не указана.`,
        };
      }
      pendingWork = work;
    }
  }
  return signingMonths;
}

export function calendarDurationDays(text: string): number | null {
  return scheduleDurationReading(text)?.calendarDays ?? null;
}

/** `.` inside `01.03.2027` is not a sentence end. A real stop is `.` before a space. */
function sentenceBreakBefore(text: string, before: number): number {
  for (let i = before - 1; i >= 0; i -= 1) {
    const ch = text[i];
    if (ch === "\n" || ch === "!" || ch === "?") return i;
    if (ch === "." && /\s/u.test(text[i + 1] ?? " ")) return i;
  }
  return -1;
}

function sentenceBreakAfter(text: string, from: number): number {
  for (let i = from; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\n" || ch === "!" || ch === "?") return i;
    if (ch === "." && /\s/u.test(text[i + 1] ?? " ")) return i;
  }
  return text.length;
}

/** The clause that holds the date, not the neighboring sentence. */
function deadlineContextOk(text: string, index: number, length: number): boolean {
  const sentenceStart = sentenceBreakBefore(text, index) + 1;
  const sentenceEnd = sentenceBreakAfter(text, index + length);
  const clauseStart = Math.max(sentenceStart, text.lastIndexOf(";", index - 1) + 1, text.lastIndexOf(",", index - 1) + 1);
  const clauseEnd = (() => {
    const rest = text.slice(index + length, sentenceEnd);
    const stop = [";", ","].reduce((nearest, mark) => {
      const at = rest.indexOf(mark);
      return at >= 0 && at < nearest ? at : nearest;
    }, rest.length);
    return index + length + stop;
  })();
  const clause = text.slice(clauseStart, clauseEnd).trim();
  if (OTHER_PERIOD_CUE.test(clause)) return false;
  if (WORK_DURATION_CUE.test(clause) || /окончан/iu.test(clause)) return true;
  const earlier = text.slice(sentenceStart, clauseStart).split(/[;,]\s*/u);
  let pendingWork = false;
  for (const part of earlier) {
    if (OTHER_PERIOD_CUE.test(part)) pendingWork = false;
    else if (WORK_DURATION_CUE.test(part)) pendingWork = true;
  }
  return pendingWork;
}

/** «до 15.10.2027» and «не позднее 30 ноября 2027», only for the works themselves. */
export function deadlineDateFromText(text: string): string | null {
  const normalized = normalizeScheduleText(text);
  const numeric = /(?:до|не позднее)\s+(\d{1,2}[./]\d{1,2}[./]\d{4})/giu;
  let match: RegExpExecArray | null;
  while ((match = numeric.exec(normalized))) {
    if (!deadlineContextOk(normalized, match.index, match[0].length)) continue;
    const date = ruOrIsoDate(match[1]);
    if (date) return date;
  }
  const word = /не позднее\s+(\d{1,2})\s+(января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)\s+(\d{4})/giu;
  while ((match = word.exec(normalized))) {
    if (!deadlineContextOk(normalized, match.index, match[0].length)) continue;
    const month = MONTH_INDEX[match[2].toLocaleLowerCase("ru-RU")];
    if (!month) continue;
    const date = ruOrIsoDate(`${match[1]}.${month}.${match[3]}`);
    if (date) return date;
  }
  return null;
}

function addDays(iso: string, days: number): string {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function datesForStage(
  index: number,
  count: number,
  today: string,
  period: { start: string; end: string } | null,
): { start: string; end: string } {
  if (!period || count <= 0) {
    const start = addDays(today, Math.max(0, index));
    return { start, end: start };
  }
  const span = Math.max(1, Math.round((Date.parse(`${period.end}T00:00:00Z`) - Date.parse(`${period.start}T00:00:00Z`)) / 86400000) + 1);
  const slice = Math.max(1, Math.floor(span / Math.max(count, 1)));
  const start = addDays(period.start, Math.min(index * slice, Math.max(0, span - 1)));
  const end = index === count - 1 ? period.end : addDays(start, Math.max(0, slice - 1));
  return end < start ? { start, end: start } : { start, end };
}

export function buildStagesFromEstimatePositions(
  positions: CalcPosition[],
  now: string,
  period?: { start: string; end: string } | null,
  options?: CommercialStageOptions,
): GprStage[] {
  const sections = new Map<string, { sectionName: string; workName: string; positions: CalcPosition[] }>();
  for (const position of positions) {
    if (isUnusableEstimateLine(position)) continue;
    const section = position.sourceSectionName?.trim();
    const work = position.sourceWorkName?.trim();
    const activity = !section && !work && isWorkActivityName(position.name) ? position.name.trim() : "";
    if (!section && !work && !activity) continue;
    const sectionName = section || work || activity || "Прочие позиции";
    const workName = work || activity || sectionName;
    const key = `${sectionName}\u0000${workName}`;
    const group = sections.get(key) ?? { sectionName, workName, positions: [] };
    group.positions.push(position);
    sections.set(key, group);
  }

  const groups = [...sections.values()];
  const today = now.slice(0, 10);
  const weekendDays = options?.weekendDays ?? [];
  const shiftsPerDay = options?.shiftsPerDay ?? CLIENT_2X11_NO_WEEKENDS_SHIFT.personnelShiftsPerDay;
  const hoursPerShift = options?.hoursPerShift && options.hoursPerShift > 0 ? options.hoursPerShift : CLIENT_2X11_NO_WEEKENDS_SHIFT.hoursPerShift;
  const lookups = options?.lookups ?? [];
  const normHourHints = options?.normHours ?? [];
  const anchor = period?.start ?? today;
  const drafted = groups.map(({ sectionName, workName, positions: rows }, index) => {
    const stageId = `gs-est-${index + 1}`;
    const workPositions = rows.filter((position) => position.isWorkItem && position.name === workName);
    const workUnits = new Set(workPositions.map((position) => position.unit));
    const workVolume = workPositions.length > 0 && workUnits.size === 1
      ? workPositions.reduce((total, position) => total + position.quantity, 0)
      : null;
    const volumeRows = rows.filter((position) => position.code === "ВОР");
    const volumeUnits = new Set(volumeRows.map((position) => position.unit));
    const volumeSheet = volumeRows.length > 0 && volumeUnits.size === 1
      ? volumeRows.reduce((total, position) => total + position.quantity, 0)
      : null;
    const physicalVolume = workVolume ?? volumeSheet;
    const physicalUnit = workVolume != null
      ? workPositions[0]?.unit ?? null
      : volumeSheet != null
        ? volumeRows[0]?.unit ?? null
        : null;
    const volumeRowIds = workVolume == null && volumeSheet != null ? volumeRows.map((position) => position.id) : [];
    const resources: GprStageResource[] = rows.flatMap((position) => {
      if (position.isWorkItem) return [];
      const code = position.code.toLocaleUpperCase("ru-RU");
      if (/^(?:НР|СП)(?:$|[-.\s])/iu.test(code)) return [];
      const unit = position.unit.toLocaleLowerCase("ru-RU").replace(/ё/g, "е");
      let kind: GprStageResource["kind"] | null = position.resourceKind ?? null;
      if (!kind && /автобус|bus|^BUS(?:[-\s]|$)/iu.test(`${code} ${position.name}`)) kind = "bus";
      else if (!kind && (/^(?:ФСЭМ|ТСЭМ|EQ(?:-|\s|$))/iu.test(code) || classifyDirectCostBucket(position) === "equipment")) kind = "equipment";
      else if (!kind && /^ФССЦПГ/iu.test(code)) kind = "other";
      else if (!kind && (/^(?:ФССЦ|ТССЦ|ФСБЦ|MAT(?:-|\s|$))/iu.test(code) || /щебен|геотекстил|песок|грунт|цемент|вод[аы]/iu.test(position.name) || classifyDirectCostBucket(position) === "materials")) kind = "material";
      else if (!kind && (/^(?:LAB(?:-|\s|$)|ОТ|ЗП)/iu.test(code) || classifyDirectCostBucket(position) === "labor")) kind = "labor";
      if (!kind) kind = "other";
      if (!Number.isFinite(position.quantity) || position.quantity === 0) return [];

      const quantityBasis: GprStageResource["quantityBasis"] = kind === "material" || kind === "other"
        ? "material_qty"
        : /(?:маш|чел|н)[\s.-]*ч/u.test(unit)
          ? "total_hours"
          : "uncertain";
      return [{
        id: `res-${stageId}-${position.id}`,
        sourceKey: position.id,
        kind,
        name: position.name,
        quantity: position.quantity,
        unit: position.unit,
        rate: position.rateMissing || !(Number.isFinite(position.rate) && position.rate > 0)
          ? null
          : position.rate,
        quantityBasis,
      }];
    });

    const resourcesMerged = mergeStageResources(resources);
    const customerHours = customerHourSplit(rows);
    const normHours = customerHours ? null : hoursOnPositions(rows) ?? lookupNormHours(sectionName, workName, normHourHints);
    const statedCrew = headcountOnRows(rows);
    const plan = planCommercialStage({
      workName,
      workCode: rows.find((position) => position.isWorkItem)?.code ?? "",
      unit: physicalUnit,
      volume: physicalVolume,
      shiftsPerDay,
      hoursPerShift,
      normHours,
      ...(customerHours ? { customerHours } : {}),
      crewSize: statedCrew,
      lookups,
      gesnHoursHint: gesnHoursHint(resourcesMerged),
    });
    const crewSize = statedCrew ?? laborCrewSize(plan.benchmarkCrew) ?? 0;
    return {
      id: stageId,
      name: workName,
      ...(workName !== sectionName ? { sectionName, workName } : { sectionName }),
      start: anchor,
      end: anchor,
      sequence: index + 1,
      crewSize,
      autoCrewSize: crewSize,
      ...(physicalVolume != null && physicalUnit ? { planVolume: physicalVolume, planUnit: physicalUnit } : {}),
      durationBasis: plan.durationBasis,
      ...(plan.durationDays != null ? { durationDays: plan.durationDays } : {}),
      ...(plan.formulaVolume != null ? { formulaVolume: plan.formulaVolume } : {}),
      ...(plan.formulaVolume != null && physicalVolume != null && physicalVolume > 0
        ? { formulaPerPhysical: plan.formulaVolume / physicalVolume }
        : {}),
      ...(volumeRowIds.length ? { volumeRowIds, volumeSource: "vor" as const } : {}),
      ...(workVolume != null ? { volumeSource: "estimate" as const } : {}),
      ...(plan.outputPerShift11h != null ? { outputPerShift11h: plan.outputPerShift11h } : {}),
      ...(plan.dailyOutput != null ? { dailyOutput: plan.dailyOutput } : {}),
      ...(plan.statedLinks != null ? { statedLinks: plan.statedLinks } : {}),
      ...(plan.statedShifts != null ? { statedShifts: plan.statedShifts } : {}),
      ...(plan.mechanismCount != null ? { mechanismCount: plan.mechanismCount } : {}),
      ...(plan.durationShifts != null ? { durationShifts: plan.durationShifts } : {}),
      ...(plan.gesnHoursHint != null ? { gesnHoursHint: plan.gesnHoursHint } : {}),
      ...(plan.benchmarkSource ? { benchmarkSource: plan.benchmarkSource } : {}),
      ...(plan.benchmarkCrew.length ? { benchmarkCrew: plan.benchmarkCrew } : {}),
      ...(plan.note || plan.durationBasis === "unconfirmed"
        ? { durationNote: plan.note ?? DURATION_NO_NORM_NOTE }
        : {}),
      ...(customerHours && customerHours.labor > 0 ? { laborHours: customerHours.labor } : {}),
      estimatePositionIds: rows.map((position) => position.id),
      resources: resourcesMerged,
    };
  });
  const namePhases = drafted.map((stage) => constructionPhaseInfo(stage.name, stage.sectionName ?? ""));
  const types = drafted.map((stage, index) => {
    const byName = workTypeHint(stage.name, stage.sectionName ?? "");
    if (byName !== "unknown") return byName;
    const code = groups[index]?.positions.find((position) => position.isWorkItem)?.code ?? "";
    return collectionWorkType(code) ?? "unknown";
  });
  const placed = placeFronts(anchor, weekendDays, drafted, types);
  const scheduled = drafted.map((stage, index) => {
    const spot = placed[index];
    const predecessor = spot?.dependsOn;
    return {
      ...stage,
      ...(namePhases[index]!.source === "default" ? { phaseNote: PHASE_DEFAULT_NOTE } : {}),
      start: spot?.start ?? anchor,
      end: spot?.end ?? anchor,
      ...(predecessor != null ? { dependsOn: drafted[predecessor]?.id, dependencyType: "FS" as const } : {}),
    };
  });
  return enforceTechnology(scheduled, types, weekendDays);
}

/** Each estimate section is its own front and starts on the anchor day. Work types inside a section stay finish-to-start. */
function placeFronts(
  anchor: string,
  weekendDays: number[],
  stages: GprStage[],
  types: WorkType[],
): Array<{ start: string; end: string; dependsOn: number | null }> {
  const spots = stages.map(() => ({ start: anchor, end: anchor, dependsOn: null as number | null }));
  const groups = new Map<string, number[]>();
  stages.forEach((stage, index) => {
    const key = (stage.sectionName ?? "").trim() || "\0";
    groups.set(key, [...(groups.get(key) ?? []), index]);
  });
  for (const indexes of groups.values()) {
    const local = placeStagePhases(anchor, weekendDays, indexes.map((index) => ({
      phase: WORK_TYPE_RANK[types[index]!] ?? 0,
      durationDays: stages[index]?.durationDays ?? null,
    })));
    indexes.forEach((globalIndex, localIndex) => {
      const spot = local[localIndex];
      const predecessor = spot?.dependsOn;
      spots[globalIndex] = {
        start: spot?.start ?? anchor,
        end: spot?.end ?? anchor,
        dependsOn: predecessor != null ? (indexes[predecessor] ?? null) : null,
      };
    });
  }
  return spots;
}

function addCalendarDays(iso: string, days: number): string {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** Technological FS on top of section order. Does not invent a duration. */
function enforceTechnology(stages: GprStage[], types: WorkType[], weekendDays: number[]): GprStage[] {
  const next = stages.map((stage) => ({ ...stage }));
  const latest = (wanted: WorkType, section: string) => {
    let end = "";
    let id = "";
    types.forEach((type, index) => {
      if (type !== wanted) return;
      if ((next[index]?.sectionName ?? "") !== section) return;
      const stage = next[index]!;
      if (!end || stage.end > end) {
        end = stage.end;
        id = stage.id;
      }
    });
    return end ? { end, id } : null;
  };
  const pushAfter = (index: number, preds: Array<{ end: string; id: string } | null>) => {
    const pred = preds
      .filter((item): item is { end: string; id: string } => item != null)
      .sort((left, right) => (left.end < right.end ? 1 : left.end > right.end ? -1 : 0))[0];
    if (!pred || pred.id === next[index]!.id) return;
    const stage = next[index]!;
    if (stage.start > pred.end) return;
    const start = addCalendarDays(pred.end, 1);
    const days = stage.durationDays != null && stage.durationDays > 0 ? stage.durationDays : null;
    const spot = placeByDuration(start, weekendDays, [days])[0];
    next[index] = {
      ...stage,
      start: spot?.start ?? start,
      end: spot?.end ?? start,
      dependsOn: pred.id,
      dependencyType: "FS",
    };
  };
  for (let pass = 0; pass < 3; pass += 1) {
    types.forEach((type, index) => {
      const section = next[index]?.sectionName ?? "";
      if (type === "concrete") pushAfter(index, [latest("formwork", section), latest("rebar", section)]);
      if (type === "test") pushAfter(index, [latest("install", section)]);
      if (type === "backfill") pushAfter(index, [latest("earth", section), latest("test", section)]);
    });
  }
  return next;
}

function customerHourSplit(rows: CalcPosition[]): { labor: number; machine: number; operator: number } | null {
  const labeled = rows.some((row) => typeof row.laborHours === "number" || typeof row.operatorHours === "number" || typeof row.machineHours === "number");
  let present = false;
  let labor = 0;
  let machine = 0;
  let operator = 0;
  for (const row of rows) {
    if (typeof row.laborHours === "number") {
      present = true;
      labor += row.laborHours;
    }
    if (typeof row.machineHours === "number") {
      present = true;
      machine += row.machineHours;
    }
    if (typeof row.operatorHours === "number") {
      present = true;
      operator += row.operatorHours;
    }
    if (labeled || row.isWorkItem) continue;
    const title = row.name.trim().toLocaleLowerCase("ru-RU");
    if (/^зтм$|затраты труда машинистов/u.test(title)) {
      present = true;
      operator += row.quantity;
    } else if (/^зт$|затраты труда рабочих/u.test(title)) {
      present = true;
      labor += row.quantity;
    }
  }
  return present ? { labor, machine, operator } : null;
}

export function estimateStageBalance(positions: Array<{ id: string; isWorkItem?: boolean }>, stages: Array<{ estimatePositionIds?: string[] }>): string {
  const workIds = positions.filter((position) => position.isWorkItem).map((position) => position.id);
  const linked = stages.flatMap((stage) => stage.estimatePositionIds ?? []);
  const seen = new Set<string>();
  let duplicated = 0;
  for (const id of linked) {
    if (seen.has(id)) duplicated += 1;
    seen.add(id);
  }
  const missing = workIds.filter((id) => !seen.has(id)).length;
  if (!missing && !duplicated) return `Баланс позиций: ${workIds.length} работ сметы вошли в этапы по одному разу.`;
  return `Баланс позиций: не вошло работ ${missing}, повторов ${duplicated}.`;
}

function headcountOnRows(rows: CalcPosition[]): number | null {
  let best = 0;
  for (const row of rows) {
    if (row.isWorkItem) continue;
    const unit = row.unit.toLocaleLowerCase("ru-RU").replace(/\s/g, "");
    if (/(?:маш|чел|н)[.\u00b7\-]*ч/u.test(unit)) continue;
    if (unit !== "чел" && unit !== "чел.") continue;
    if (row.quantity > best) best = row.quantity;
  }
  return best > 0 ? best : null;
}

export function signedQuantityBySection(
  rows: Array<{ section?: string; name: string; unit: string; quantity: number }>,
): Map<string, number> {
  const totals = new Map<string, number>();
  for (const row of rows) {
    const key = [
      (row.section ?? "").trim().toLocaleLowerCase("ru-RU"),
      row.name.replace(/^возврат:\s*/iu, "").trim().toLocaleLowerCase("ru-RU"),
      row.unit.trim().toLocaleLowerCase("ru-RU"),
    ].join("|");
    const signed = /^возврат:/iu.test(row.name) ? -Math.abs(row.quantity) : row.quantity;
    totals.set(key, (totals.get(key) ?? 0) + signed);
  }
  return totals;
}
