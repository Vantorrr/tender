/**
 * Commercial package duration from client output norms.
 * Days = volume / (output per 11h shift × shifts per day × mechanisms or crews).
 * A TZ window is a deadline, never an equal slice across estimate lines.
 * GESN hours stay a hint and do not become the stage length.
 * File 4 daily norms (ОРЧ, pipe, extension) staff the crew and,
 * when the file states a daily output, set the length. They are not a price.
 * Drilling has no daily rate in file 4. Estimate labor hours (ЗТ) then
 * become days as ceil(hours / (N × 11 h × shifts)). A TZ window is still not sliced.
 */
import { foldNormSearch } from "@/lib/client-norms";
import { directoryCrew, type CrewBenchmarkKey } from "@/lib/crew-benchmarks";
import { collectionCrewKey, isDrillingCipher } from "@/lib/fsnb-collections";

export const GPR_DURATION_FROM_OUTPUT =
  "Длительность этапов посчитана из выработки за смену 11 часов, числа смен и числа механизмов. Срок ТЗ не делится поровну по строкам сметы.";

export const GPR_GESN_HINT_ONLY =
  "Часы ГЭСН остаются в подсказке и не становятся длительностью ГПР.";

export const GPR_UNCONFIRMED_DURATION =
  "Для части этапов нет однозначной выработки. Их дата не растянута на срок ТЗ.";

export const GPR_CREW_FROM_FILE4 =
  "Комплектация совпавших работ взята из эталона файла 4 (фото рабочего дня и потребность участков) и подписана источником. Это не ставка.";

export const GPR_NORM_HOURS_SOURCE =
  "Нормативные часы сметы (ЗТ), смена 11 ч. Срок ТЗ по строкам сметы не делится.";

export const CUSTOMER_GRAPH15_SOURCE =
  "Нормативные часы сметы заказчика, графа 15. Смена 11 ч, 2 смены. Срок ТЗ по строкам сметы не делится.";

/**
 * Machine hours with no stated fleet stay out of the GPR total, the same way a
 * stage without a crew does. A stage that one machine would finish within this
 * many shifts is short enough that assuming one machine cannot set the schedule,
 * so that duration is kept. Six shifts is three days on the 2×11 profile.
 * The bound is a rule of thumb, not a number taken from any estimate.
 */
export const ASSUMED_MACHINE_FLEET_MAX_SHIFTS = 6;

export function formatMeasure(value: number): string {
  return String(Math.round((value + Number.EPSILON) * 100) / 100);
}

/** One formula for the note and the stored length, so both use the same N. */
export function crewDurationQuote(
  hours: number,
  heads: number,
  shiftHours: number,
  shifts: number,
  unit: "маш.-ч" | "чел.-ч",
): { days: number; note: string } {
  const days = Math.ceil(hours / (heads * shiftHours * shifts));
  const note = `Длительность = ceil(${formatMeasure(hours)} ${unit} / (${heads} × ${shiftHours} ч × ${shifts} смены)) = ${days} дн.`;
  return { days, note };
}

/** Target durations for the inverse fleet hint. Not a chosen park. */
export const MACHINE_FLEET_TARGET_DAYS = [30, 60, 90] as const;

/**
 * Machines for a target duration. MDS / SNiP 3.01.01-85 §8.8: T = machine-shifts / (n · m).
 * machine-shifts = machine-hours / shift length. m is the profile's shifts per day (2 on 2×11).
 * The designer sets n; the estimate does not.
 */
export function machinesForTargetDays(hours: number, shiftHours: number, shiftsPerDay: number, days: number): number {
  const machineShifts = hours / shiftHours;
  return Math.ceil(machineShifts / (days * shiftsPerDay));
}

export function assumedMachineEstimate(hours: number, shiftHours: number, shifts: number, noun: "машин" | "установок" = "машин"): string {
  const counts = MACHINE_FLEET_TARGET_DAYS.map((days) => machinesForTargetDays(hours, shiftHours, shifts, days));
  const source = noun === "установок"
    ? "Число буровых установок в смете не задано."
    : "Графа ЭМ суммирует все машины позиции (экскаваторы, самосвалы, краны и т.д.), не только ведущую: срок по сумме маш.-ч — оценка без источника.";
  return `Для срока ${MACHINE_FLEET_TARGET_DAYS.join("/")} сут. нужно ${counts.join("/")} ${noun}. Допущение, парк задаёт ПТО. ${source} Срок не посчитан и в итог графика не входит.`;
}

/** Stages whose trade was not recognized. Their hours stay out of the GPR total. */
export function gprUncrewedSummary(stages: { durationNote?: string | null; durationDays?: number | null; laborHours?: number | null }[]): string | null {
  const bare = stages.filter((stage) => (stage.durationNote ?? "").includes("Нужна бригада") && !((stage.durationDays ?? 0) > 0));
  if (!bare.length) return null;
  const hours = bare.reduce((sum, stage) => sum + (Number.isFinite(stage.laborHours) ? stage.laborHours! : 0), 0);
  const shown = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(hours);
  const count = bare.length;
  const mod10 = count % 10;
  const mod100 = count % 100;
  const word = mod10 === 1 && mod100 !== 11 ? "этап" : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? "этапа" : "этапов";
  return `Без бригады: ${count} ${word}, ${shown} чел.-ч. Срок по ним не посчитан и в итог графика не входит.`;
}

/** Machine stages with no stated fleet. Their hours stay out of the GPR total. */
export function gprUnparkedMachinesSummary(stages: { durationNote?: string | null; durationDays?: number | null; formulaVolume?: number | null }[]): string | null {
  const bare = stages.filter((stage) => (stage.durationNote ?? "").includes("парк задаёт ПТО") && (stage.durationNote ?? "").includes("не входит") && !((stage.durationDays ?? 0) > 0));
  if (!bare.length) return null;
  const hours = bare.reduce((sum, stage) => sum + (Number.isFinite(stage.formulaVolume) ? stage.formulaVolume! : 0), 0);
  const shown = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(hours);
  const count = bare.length;
  const mod10 = count % 10;
  const mod100 = count % 100;
  const word = mod10 === 1 && mod100 !== 11 ? "этап" : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? "этапа" : "этапов";
  return `Без парка машин: ${count} ${word}, ${shown} маш.-ч. Срок по ним не посчитан и в итог графика не входит. Срок графика — только по этапам с известными ресурсами; машинные этапы не учтены.`;
}

/** Legacy hand-entered draft rows. They stay until a person deletes them. */
export function manualDraftRowsNote(positions: { code: string }[]): string | null {
  const found = ["LAB-1", "LAB-2"].filter((code) => positions.some((position) => position.code === code));
  if (!found.length) return null;
  return `Ручные строки ${found.join(" и ")} без нормы. Автоматически не удаляются: уберите их в расчёте вручную, если они не нужны.`;
}

export type DurationBasis = "output_shift" | "site_daily" | "unconfirmed";
export type SiteWorkKind = "orch" | "pipe" | "drilling" | "extension";

export interface BenchmarkCrewLine {
  role: string;
  count: number;
  kind: "labor" | "equipment";
}

export interface ShiftOutputCandidate {
  catalog: "output" | "labor";
  workName: string;
  unit: string | null;
  outputPerShift11h: number;
  mechanism: string | null;
  soilName: string | null;
  material: string | null;
  size: string | null;
  source: string;
}

export interface CommercialStagePlan {
  durationBasis: DurationBasis;
  durationDays: number | null;
  formulaVolume: number | null;
  outputPerShift11h: number | null;
  dailyOutput: number | null;
  statedLinks: number | null;
  statedShifts: number | null;
  mechanismCount: number | null;
  durationShifts: number | null;
  benchmarkSource: string | null;
  benchmarkCrew: BenchmarkCrewLine[];
  gesnHoursHint: number | null;
  note: string | null;
}

const FILE4 = "04 фото рабочего дня и потребность участков";

export function durationDaysFromOutput(input: {
  volume: number;
  outputPerShift11h: number;
  shiftsPerDay: number;
  mechanisms: number;
}): number | null {
  const { volume, outputPerShift11h, shiftsPerDay, mechanisms } = input;
  if (![volume, outputPerShift11h, shiftsPerDay, mechanisms].every((value) => Number.isFinite(value) && value > 0)) {
    return null;
  }
  return volume / (outputPerShift11h * shiftsPerDay * mechanisms);
}

export function matchSiteWorkKind(name: string): SiteWorkKind | null {
  const text = foldNormSearch(name);
  if (/бурен/u.test(text)) return "drilling";
  if (/трубопровод|монтаж трубы|сварк\p{L}*\s+труб|стык\p{L}*\s+труб/u.test(text)) return "pipe";
  if (/наращ/u.test(text)) return "extension";
  if (/орч|опорн\p{L}*\s+рам|монтаж опор/u.test(text)) return "orch";
  return null;
}

function siteHint(name: string): "0-68" | "88-127" | null {
  if (/88\s*[-–]\s*127/u.test(name)) return "88-127";
  if (/0\s*[-–]\s*68/u.test(name)) return "0-68";
  return null;
}

function foldUnit(unit: string): string {
  return foldNormSearch(unit)
    .replace(/м³/gu, "м3")
    .replace(/м²/gu, "м2")
    .replace(/[\s.]/gu, "");
}

/** Scale a physical volume into the norm's unit. Null means the units do not match. */
export function volumeInNormUnits(volume: number, workUnit: string | null, normUnit: string | null): number | null {
  if (!Number.isFinite(volume) || volume <= 0) return null;
  if (!workUnit || !normUnit) return volume;
  const left = foldUnit(workUnit);
  const right = foldUnit(normUnit);
  if (!left || !right) return volume;
  if (left === right) return volume;
  const pairs: Array<[string, string, number]> = [
    ["м3", "1000м3", 1 / 1000],
    ["1000м3", "м3", 1000],
    ["шт", "100шт", 1 / 100],
    ["100шт", "шт", 100],
    ["м", "км", 1 / 1000],
    ["км", "м", 1000],
    ["га", "1га", 1],
    ["1га", "га", 1],
  ];
  const hit = pairs.find(([from, to]) => from === left && to === right);
  return hit ? volume * hit[2] : null;
}

function namesOverlap(query: string, work: string): boolean {
  const left = foldNormSearch(query);
  const right = foldNormSearch(work).replace(/\s*\([^)]*\)\s*/gu, " ").replace(/\s+/g, " ").trim();
  if (right.length < 6 || left.length < 6) return false;
  return left.includes(right) || right.includes(left);
}

function narrowByField(
  rows: ShiftOutputCandidate[],
  query: string,
  field: "mechanism" | "soilName" | "material" | "size",
): ShiftOutputCandidate[] {
  const foldedQuery = foldNormSearch(query);
  const hits = rows.filter((row) => {
    const value = row[field];
    if (!value) return false;
    const folded = foldNormSearch(value);
    return folded.length >= 4 && foldedQuery.includes(folded);
  });
  if (!hits.length) return rows;
  const longest = hits.reduce((best, row) => (
    foldNormSearch(row[field] ?? "").length > foldNormSearch(best[field] ?? "").length ? row : best
  ));
  const bestLength = foldNormSearch(longest[field] ?? "").length;
  return hits.filter((row) => foldNormSearch(row[field] ?? "").length === bestLength);
}

export function pickShiftOutput(
  workName: string,
  unit: string | null,
  rows: ShiftOutputCandidate[],
): { status: "unique"; row: ShiftOutputCandidate; volume: number } | { status: "ambiguous" } | { status: "none" } {
  const named = rows.filter((row) => namesOverlap(workName, row.workName));
  if (!named.length) return { status: "none" };
  const compatible = named.flatMap((row) => {
    const volume = volumeInNormUnits(1, unit, row.unit);
    return volume == null ? [] : [row];
  });
  if (!compatible.length) return { status: "none" };
  let pool = narrowByField(compatible, workName, "mechanism");
  pool = narrowByField(pool, workName, "soilName");
  pool = narrowByField(pool, workName, "material");
  pool = narrowByField(pool, workName, "size");
  const first = pool[0]?.outputPerShift11h;
  if (first == null || !pool.every((row) => Math.abs(row.outputPerShift11h - first) < 1e-6)) {
    return { status: "ambiguous" };
  }
  const volume = volumeInNormUnits(1, unit, pool[0].unit);
  if (volume == null) return { status: "none" };
  const soils = new Set(pool.map((row) => row.soilName).filter(Boolean));
  const source = soils.size > 1
    ? `${pool[0].source}, выработка совпала по группам грунта`
    : pool[0].source;
  return { status: "unique", row: { ...pool[0], source }, volume };
}

function orchCrew(name: string): BenchmarkCrewLine[] {
  return directoryCrew(siteHint(name) === "88-127" ? "orch88127" : "orch068");
}

function emptyPlan(gesnHoursHint: number | null, note: string | null, crew: BenchmarkCrewLine[] = [], source: string | null = null): CommercialStagePlan {
  return {
    durationBasis: "unconfirmed",
    durationDays: null,
    formulaVolume: null,
    outputPerShift11h: null,
    dailyOutput: null,
    statedLinks: null,
    statedShifts: null,
    mechanismCount: null,
    durationShifts: null,
    benchmarkSource: source,
    benchmarkCrew: crew,
    gesnHoursHint,
    note,
  };
}

function heuristicDaily(name: string, unit: string | null): { perDay: number; normUnit: string } | null {
  const text = foldNormSearch(name);
  const foldedUnit = foldUnit(unit ?? "");
  const area = foldedUnit.includes("м2");
  const rules: Array<{ test: RegExp; perDay: number; normUnit: string }> = [
    { test: /заземл/u, perDay: 6, normUnit: "шт" },
    { test: /кабел/u, perDay: 60, normUnit: "м" },
    { test: /фундамент/u, perDay: 8, normUnit: "м3" },
    { test: /щебен|пес(?:ок|к)|песчан|геомат|геореш/u, perDay: area ? 300 : 120, normUnit: area ? "м2" : "м3" },
    { test: /бурен|скважин/u, perDay: 24, normUnit: "м" },
    { test: /(?<![а-яё])земл|транше|котлован|разработк\p{L}*\s+грунт/u, perDay: 180, normUnit: "м3" },
  ];
  return rules.find((rule) => rule.test.test(text)) ?? null;
}

/** Spoil banks and tampers are not the excavator link, even in collection 01. */
function blocksEarthCrew(name: string): boolean {
  return /трамбовк|уплотнение грунта|на отвале/u.test(name);
}

/** A chapter crew that names a different trade than the work title. */
function cipherContradictsName(key: CrewBenchmarkKey, name: string): boolean {
  if (/конструкция сварная|металлическ\p{L}*\s+конструкц/u.test(name) && key !== "weldedStructure") return true;
  if (/очистка участка|уборка территор/u.test(name) && key !== "siteCleanup") return true;
  if (/стен подвалов|подпорных стен/u.test(name) && key !== "monolithWall") return true;
  if (key === "earth" && blocksEarthCrew(name)) return true;
  if (key === "demolition" && !/демонтаж|покрыт/u.test(name)) return true;
  return false;
}

function directoryCrewForCustomerHours(name: string, code = ""): BenchmarkCrewLine[] {
  const text = foldNormSearch(name);
  if (isDrillingWork(name, code)) return [];
  if (/изоляц/.test(text)) return directoryCrew("insulation");
  if (/трубопровод|монтаж труб|демонтаж труб|укладк\p{L}*\s+труб/u.test(text) || matchSiteWorkKind(name) === "pipe") return directoryCrew("pipe");
  if (/заземл|кабел|электромонтаж/.test(text)) return directoryCrew("cable");
  if (/сварк/.test(text) && !/труб/.test(text)) return directoryCrew("welding");
  if (/благоустр|озелен|газон/.test(text)) return directoryCrew("landscape");
  if (/отделк|штукатур|маляр|облицов/.test(text)) return directoryCrew("finishing");
  if (/демонтаж/.test(text)) return directoryCrew("demolition");
  const type = workTypeHint(name);
  if ((type === "earth" || type === "backfill") && !blocksEarthCrew(text)) return directoryCrew("earth");
  if (blocksEarthCrew(text)) return [];
  if (type === "concrete" || type === "rebar" || type === "formwork") return directoryCrew("concrete");
  if (/фундамент/.test(text)) return directoryCrew("foundation");
  if (type === "piles" && /щебен|пес(?:ок|к)|геомат|основан/.test(text)) return directoryCrew("earth");
  const enir = enirCrewMatch(name);
  if (enir && !looseMonolithBlocksConcrete(text, code, enir.crew)) return enir.crew;
  if (isCrewExcluded(text)) return [];
  const cipherCrew = collectionCrewKey(code);
  if (cipherCrew && !cipherContradictsName(cipherCrew, text)) return directoryCrew(cipherCrew);
  if (type === "install") return directoryCrew("install");
  return [];
}

/** Е4-1-49 is a wall link. A bare «монолит» must not replace the concrete brigade of collection 06. */
function looseMonolithBlocksConcrete(name: string, code: string, crew: BenchmarkCrewLine[]): boolean {
  if (collectionCrewKey(code) !== "concrete") return false;
  if (!/монолит/u.test(name)) return false;
  if (/стен подвалов|подпорных стен|монолитн\p{L}*\s+стен/u.test(name)) return false;
  return sameCrew(crew, directoryCrew("monolithWall"));
}

function isDrillingWork(name: string, code = ""): boolean {
  return workTypeHint(name) === "drilling" || isDrillingCipher(code);
}

const ENIR_LINK_NOTE = "ЕНиР даёт состав звена, не всей бригады, поэтому срок консервативный. Допущение, подтвердить ПТО.";

function sameCrew(left: BenchmarkCrewLine[], right: BenchmarkCrewLine[]): boolean {
  return left.length === right.length && left.every((line, index) => line.role === right[index]?.role && line.count === right[index]?.count && line.kind === right[index]?.kind);
}

/** Names that must stay without a crew. A broader keyword must not pull them in. */
function isCrewExcluded(text: string): boolean {
  return /отвал|вывоз мусора|(?<![а-яё])бак|сверлен|анкер|разъединител|высокопрочн\p{L}*\s+болт|силикатизац|асфальтобетон|27-07|гараж|контейнерн\p{L}*\s+здан|(?<![а-яё])связь(?![а-яё])/u.test(text);
}

/**
 * Link-sized crews from the named norm. Checked only after the existing
 * directory rules, so a pipeline, a weld or a foundation keeps its own crew.
 * Headcount is the figure from the norm, not a full brigade.
 */
function enirCrewMatch(name: string): { crew: BenchmarkCrewLine[]; note: string } | null {
  const text = foldNormSearch(name).replace(/[–—]/g, "-");
  if (isCrewExcluded(text)) return null;
  if (/шпальн/u.test(text)) {
    return {
      crew: directoryCrew("sleeperStack"),
      note: `ЕНиР Е25-1 табл.1: такелажники 4 и 2 разр., 2 чел. при высоте до 1,5 м (при 1,5–4 м в норме 4 чел.). ${ENIR_LINK_NOTE}`,
    };
  }
  if (/окраска|огрунтовк|обеспыливан|химическая очистка|грунтовк/u.test(text)) {
    return {
      crew: directoryCrew("painting"),
      note: `ЕНиР Е8-1-15 табл.9: звено 3 маляров. ${ENIR_LINK_NOTE}`,
    };
  }
  if (/очистка участка|уборка территор/u.test(text)) {
    return {
      crew: directoryCrew("siteCleanup"),
      note: `ЕНиР Е20-1-255: 1 чел. ${ENIR_LINK_NOTE}`,
    };
  }
  if (/конструкция сварная|металлическ\p{L}*\s+конструкц/u.test(text)) {
    return {
      crew: directoryCrew("weldedStructure"),
      note: `ЕНиР Е5-1-6 табл.1: 4 чел. Машинист крана в ЗТм, в бригаду не входит. ${ENIR_LINK_NOTE}`,
    };
  }
  if (/кронштейн|закладн|(?<![а-яё])полка/u.test(text)) {
    return {
      crew: directoryCrew("bracket"),
      note: `ЕНиР Е5-1-18: 3 чел. ${ENIR_LINK_NOTE}`,
    };
  }
  if (/лотк|водосброс|подножник|сборн\p{L}*\s+железобетон/u.test(text)) {
    return {
      crew: directoryCrew("precastTray"),
      note: `ЕНиР Е4-1-20: 3 чел. Машинист крана отдельно, в бригаду не входит. ${ENIR_LINK_NOTE}`,
    };
  }
  if (/стен подвалов|подпорных стен|монолит/u.test(text)) {
    return {
      crew: directoryCrew("monolithWall"),
      note: `ЕНиР Е4-1-49: 2 чел. Низкая уверенность. ${ENIR_LINK_NOTE}`,
    };
  }
  if (/электросварн|полиэтилен/u.test(text)) {
    return {
      crew: directoryCrew("polyethylene"),
      note: `ЕНиР Е9-2-7: 2 чел. ${ENIR_LINK_NOTE}`,
    };
  }
  if (/вл 6-10|проводов вл|вл 0,38|опор вл/u.test(text)) {
    return {
      crew: directoryCrew("overheadLine"),
      note: "ТК I-4-10: 3 чел. Допущение, подтвердить ПТО.",
    };
  }
  return null;
}

function heuristicCrew(name: string): BenchmarkCrewLine[] {
  const text = foldNormSearch(name);
  if (/заземл|кабел/u.test(text)) return directoryCrew("cable");
  if (/бурен|скважин/u.test(text)) return directoryCrew("drilling");
  if (/(?<![а-яё])земл|транше|котлован|щебен|пес(?:ок|к)|геомат/u.test(text)) return directoryCrew("earth");
  if (/фундамент/u.test(text)) return directoryCrew("foundation");
  return [];
}

/** Orientation for a common construction line when the estimate has volume but no ЗТ and no catalog row. */
function planFromWorkHeuristic(input: {
  workName: string;
  unit: string | null;
  volume: number | null;
  shifts: number;
  gesnHoursHint: number | null;
}): CommercialStagePlan | null {
  const rule = heuristicDaily(input.workName, input.unit);
  if (!rule || input.volume == null) return null;
  const scaled = volumeInNormUnits(input.volume, input.unit, rule.normUnit);
  if (scaled == null) return null;
  const durationDays = scaled / rule.perDay;
  if (!(durationDays >= 1)) return null;
  const shifts = input.shifts > 0 ? input.shifts : 1;
  return {
    durationBasis: "output_shift",
    durationDays,
    formulaVolume: scaled,
    outputPerShift11h: rule.perDay / shifts,
    dailyOutput: rule.perDay,
    statedLinks: 1,
    statedShifts: 1,
    mechanismCount: 1,
    durationShifts: shifts,
    benchmarkSource: `Оценка без источника: ${rule.perDay} ${rule.normUnit}/день. Это не норма справочника и не нарезка срока ТЗ. Значение можно изменить.`,
    benchmarkCrew: heuristicCrew(input.workName),
    gesnHoursHint: input.gesnHoursHint,
    note: "Суточный ориентир уже включает число смен и повторно на календарь не умножается.",
  };
}

/** Working crew is the largest named labor role, not the sum of every support trade. */
export function laborCrewSize(crew: BenchmarkCrewLine[]): number | null {
  const counts = crew.filter((line) => line.kind === "labor" && line.count > 0).map((line) => line.count);
  if (!counts.length) return null;
  return Math.max(...counts);
}

function planFromNormHours(input: {
  hours: number | null | undefined;
  hoursPerShift: number;
  shifts: number;
  gesnHoursHint: number | null;
  crew: BenchmarkCrewLine[];
  crewSize?: number | null;
  crewNote?: string | null;
}): CommercialStagePlan | null {
  const hours = input.hours ?? 0;
  const shiftHours = input.hoursPerShift;
  const shifts = input.shifts;
  if (!(hours > 0) || !(shiftHours > 0) || !(shifts > 0)) return null;
  const crewSize = input.crewSize != null && input.crewSize > 0 ? input.crewSize : laborCrewSize(input.crew);
  if (!crewSize) {
    return {
      durationBasis: "unconfirmed",
      durationDays: null,
      formulaVolume: hours,
      outputPerShift11h: shiftHours,
      dailyOutput: null,
      statedLinks: null,
      statedShifts: null,
      mechanismCount: null,
      durationShifts: shifts,
      benchmarkSource: GPR_NORM_HOURS_SOURCE,
      benchmarkCrew: input.crew,
      gesnHoursHint: input.gesnHoursHint,
      note: "Нужна бригада: вид работ не распознан, численность не задана. Срок не посчитан и в итог графика не входит.",
    };
  }
  const durationDays = durationDaysFromCrewHours(hours, crewSize, shiftHours, shifts);
  if (!(durationDays > 0)) return null;
  return {
    durationBasis: "output_shift",
    durationDays,
    formulaVolume: hours,
    outputPerShift11h: shiftHours,
    dailyOutput: null,
    statedLinks: 1,
    statedShifts: 1,
    mechanismCount: crewSize,
    durationShifts: shifts,
    benchmarkSource: GPR_NORM_HOURS_SOURCE,
    benchmarkCrew: input.crew,
    gesnHoursHint: input.gesnHoursHint,
    note: [
      durationDays <= 1 && hours < crewSize * shiftHours * shifts
        ? `Нормативных часов меньше одной смены на бригаду из ${crewSize} чел. Этап поставлен на 1 день. Срок ТЗ по строкам сметы не делится.`
        : `Длительность = ceil(чел.-ч / (бригада ${crewSize} × ${shiftHours} ч × ${shifts} смены)) = ${durationDays} дн. Срок ТЗ по строкам сметы не делится.`,
      input.crewNote ?? "",
    ].filter(Boolean).join(" "),
  };
}

function durationDaysFromCrewHours(hours: number, heads: number, shiftHours: number, shifts: number): number {
  return Math.ceil(hours / (heads * shiftHours * shifts));
}

/** Graph-15 hours. ЗТм is stored apart and is not added to worker hours. */
function planFromCustomerGraph(input: {
  labor: number;
  machine: number;
  operator: number;
  crewLines: BenchmarkCrewLine[];
  crewSize: number | null;
  /** Set only when a person stated the fleet. A typical-crew excavator is not a fleet. */
  machineCount: number | null;
  shiftHours: number;
  shifts: number;
  gesnHoursHint: number | null;
  unitNote: string | null;
  crewNote?: string | null;
  /** Drilling: the estimate does not state how many rigs. Do not assume one. */
  forceUnparked?: boolean;
  fleetNoun?: "машин" | "установок";
}): CommercialStagePlan {
  const crew = input.crewSize != null && input.crewSize > 0 ? input.crewSize : laborCrewSize(input.crewLines);
  const mechanized = Boolean(input.forceUnparked) || (!(input.labor > 0) && (input.machine > 0 || input.operator > 0));
  const hours = input.forceUnparked
    ? input.machine
    : input.labor > 0 ? input.labor : input.machine > 0 ? input.machine : input.operator;
  const statedMachines = input.machineCount != null && input.machineCount > 0 ? input.machineCount : null;
  const shortFleet = mechanized && !input.forceUnparked && hours > 0 && hours / input.shiftHours <= ASSUMED_MACHINE_FLEET_MAX_SHIFTS;
  const heads = mechanized ? (statedMachines ?? (shortFleet ? 1 : null)) : crew;
  const quoted = hours > 0 && heads ? crewDurationQuote(hours, heads, input.shiftHours, input.shifts, mechanized ? "маш.-ч" : "чел.-ч") : null;
  const durationDays = quoted?.days ?? null;
  const note = [
    quoted?.note ?? "",
    input.labor > 0 && (input.operator > 0 || input.machine > 0) ? "ЗТм к чел.-ч не прибавлены." : "",
    mechanized && statedMachines == null && durationDays != null ? "Число машин 1, допущение, подтвердить ПТО." : "",
    mechanized && durationDays == null && hours > 0 ? assumedMachineEstimate(hours, input.shiftHours, input.shifts, input.fleetNoun ?? "машин") : "",
    !mechanized && hours > 0 && !heads ? "Нужна бригада: вид работ не распознан, численность не задана. Срок не посчитан и в итог графика не входит." : "",
    !input.crewSize && !mechanized && heads ? (input.crewNote ?? "Типовая бригада, допущение, подтвердить ПТО.") : "",
    input.unitNote ?? "",
    hours > 0 ? "Зима и север длительность не меняют. Производительность не пересчитана." : "",
  ].filter(Boolean).join(" ");
  if (durationDays == null) {
    return {
      durationBasis: "unconfirmed",
      durationDays: null,
      formulaVolume: hours > 0 ? hours : null,
      outputPerShift11h: input.shiftHours,
      dailyOutput: null,
      statedLinks: null,
      statedShifts: null,
      mechanismCount: null,
      durationShifts: input.shifts,
      benchmarkSource: input.labor > 0 || input.machine > 0 || input.operator > 0 ? CUSTOMER_GRAPH15_SOURCE : null,
      benchmarkCrew: input.crewLines,
      gesnHoursHint: input.gesnHoursHint,
      note: input.labor > 0 || input.machine > 0 || input.operator > 0
        ? note
        : input.unitNote ?? "Нет нормы: в графе 15 нет чел.-ч, и единица работы не совпала с нормой. Длительность не назначается.",
    };
  }
  return {
    durationBasis: "output_shift",
    durationDays,
    formulaVolume: hours,
    outputPerShift11h: input.shiftHours,
    dailyOutput: null,
    statedLinks: 1,
    statedShifts: 1,
    mechanismCount: heads,
    durationShifts: input.shifts,
    benchmarkSource: CUSTOMER_GRAPH15_SOURCE,
    benchmarkCrew: input.crewLines,
    gesnHoursHint: input.gesnHoursHint,
    note,
  };
}

export function planCommercialStage(input: {
  workName: string;
  workCode?: string | null;
  unit: string | null;
  volume: number | null;
  shiftsPerDay: number;
  hoursPerShift?: number;
  /** Worker or machine hours from the estimate. Not the GESN hint. */
  normHours?: number | null;
  /** Headcount from the estimate or a saved stage. Not invented. */
  crewSize?: number | null;
  /** Fleet the user stated. A typical crew's excavator does not count. */
  machineCount?: number | null;
  /** Present only when graph 15 was read. Zero means the cell was empty. */
  customerHours?: { labor: number; machine: number; operator?: number };
  lookups: ShiftOutputCandidate[];
  gesnHoursHint: number | null;
}): CommercialStagePlan {
  const shifts = Number.isFinite(input.shiftsPerDay) && input.shiftsPerDay > 0 ? input.shiftsPerDay : 1;
  const hoursPerShift = Number.isFinite(input.hoursPerShift) && (input.hoursPerShift ?? 0) > 0 ? input.hoursPerShift! : 11;
  const kind = matchSiteWorkKind(input.workName);
  const sitePreview = kind ? sitePlan(kind, input.workName, input.unit, input.volume, input.gesnHoursHint) : null;
  const drillHours = (input.customerHours?.labor ?? 0) + (input.customerHours?.machine ?? 0) + (input.customerHours?.operator ?? 0) || (input.normHours ?? 0);
  if (isDrillingWork(input.workName, input.workCode ?? "") && drillHours > 0 && !(input.crewSize != null && input.crewSize > 0)) {
    return planFromCustomerGraph({
      labor: 0,
      machine: drillHours,
      operator: 0,
      crewLines: [],
      crewSize: null,
      machineCount: null,
      shiftHours: hoursPerShift,
      shifts,
      gesnHoursHint: input.gesnHoursHint,
      unitNote: null,
      forceUnparked: true,
      fleetNoun: "установок",
    });
  }
  const enir = enirCrewMatch(input.workName);
  const hoursCrew = sitePreview?.benchmarkCrew?.length
    ? sitePreview.benchmarkCrew
    : directoryCrewForCustomerHours(input.workName, input.workCode ?? "");
  const crewNote = enir && sameCrew(hoursCrew, enir.crew) ? enir.note : null;
  if (input.customerHours) {
    const unitNote = sitePreview?.note?.startsWith("Единицы не совпадают") ? sitePreview.note : null;
    const labor = input.customerHours.labor;
    const machine = input.customerHours.machine;
    const operator = input.customerHours.operator ?? 0;
    const mechanizedOnly = !(labor > 0) && (machine > 0 || operator > 0);
    return planFromCustomerGraph({
      labor,
      machine,
      operator,
      crewLines: mechanizedOnly ? [] : hoursCrew,
      crewSize: mechanizedOnly ? null : input.crewSize ?? null,
      machineCount: input.machineCount ?? null,
      shiftHours: hoursPerShift,
      shifts,
      gesnHoursHint: input.gesnHoursHint,
      unitNote,
      crewNote,
    });
  }
  const site = sitePreview;
  if (site && (site.durationDays ?? 0) > 0) return site;
  const picked = pickShiftOutput(input.workName, input.unit, input.lookups);
  if (picked.status === "unique" && input.volume != null && input.volume > 0) {
    const formulaVolume = input.volume * picked.volume;
    const durationDays = durationDaysFromOutput({
      volume: formulaVolume,
      outputPerShift11h: picked.row.outputPerShift11h,
      shiftsPerDay: shifts,
      mechanisms: 1,
    });
    if ((durationDays ?? 0) > 0) return {
      durationBasis: "output_shift",
      durationDays,
      formulaVolume,
      outputPerShift11h: picked.row.outputPerShift11h,
      dailyOutput: null,
      statedLinks: 1,
      statedShifts: 1,
      mechanismCount: 1,
      durationShifts: shifts,
      benchmarkSource: picked.row.source,
      benchmarkCrew: [],
      gesnHoursHint: input.gesnHoursHint,
      note: null,
    };
  }
  const enirWins = Boolean(enir && crewNote);
  const fromHours = planFromNormHours({
    hours: input.normHours,
    hoursPerShift,
    shifts,
    gesnHoursHint: input.gesnHoursHint,
    crew: site?.benchmarkCrew?.length ? site.benchmarkCrew : (enirWins ? enir!.crew : []),
    crewSize: input.crewSize,
    crewNote: enirWins ? crewNote : null,
  });
  if (fromHours) return fromHours;
  const heuristic = planFromWorkHeuristic({
    workName: input.workName,
    unit: input.unit,
    volume: input.volume,
    shifts,
    gesnHoursHint: input.gesnHoursHint,
  });
  if (heuristic) return heuristic;
  if (picked.status === "ambiguous") {
    return emptyPlan(input.gesnHoursHint, "Несколько норм выработки, механизм или группа грунта не выбраны. Длительность не назначена.");
  }
  if (site) return site;
  return emptyPlan(
    input.gesnHoursHint,
    input.gesnHoursHint != null
      ? "Часы сметы сохранены как подсказка. Длительность по ним не считается."
      : null,
  );
}

function sitePlan(
  kind: SiteWorkKind,
  workName: string,
  unit: string | null,
  volume: number | null,
  gesnHoursHint: number | null,
): CommercialStagePlan | null {
  if (kind === "drilling") {
    return emptyPlan(
      gesnHoursHint,
      "Суточной нормы бурения в файле 4 нет. Длительность не назначена.",
      directoryCrew("drilling"),
      `${FILE4}, шифр 88-127: бурение. Состав техники с листа потребности, отдельной суточной нормы нет.`,
    );
  }
  if (kind === "pipe") {
    const scaled = volumeInNormUnits(volume ?? 0, unit, "м");
    const source = `${FILE4}, шифр 0-68: 1 сварщик делает 3 стыка = 30 м, 4 сварщика 12 стыков = 120 м в день`;
    if (scaled == null || volume == null) {
      return emptyPlan(gesnHoursHint, `Единицы не совпадают: норма трубы в метрах, у работы «${unit || "не указана"}». Длительность по этой норме не назначается.`, directoryCrew("pipe"), source);
    }
    return {
      durationBasis: "site_daily",
      durationDays: scaled / 120,
      formulaVolume: scaled,
      outputPerShift11h: null,
      dailyOutput: 120,
      statedLinks: 4,
      statedShifts: 1,
      mechanismCount: 4,
      durationShifts: 1,
      benchmarkSource: source,
      benchmarkCrew: directoryCrew("pipe"),
      gesnHoursHint,
      note: "120 м в день уже суточная норма четырёх сварщиков и на число смен повторно не умножается.",
    };
  }
  const crew = orchCrew(workName);
  const site = siteHint(workName) === "88-127" ? "88-127" : "0-68";
  const daily = kind === "orch" ? 4 : 4;
  const label = kind === "orch"
    ? `${FILE4}, шифр ${site}: фото рабочего дня, 4 смонтированных ОРЧ за день`
    : `${FILE4}: 4 нарощенных опоры за день. Состав — потребность шифра ${site}.`;
  const scaled = volumeInNormUnits(volume ?? 0, unit, "шт");
  if (scaled == null || volume == null) {
    return emptyPlan(gesnHoursHint, `Единицы не совпадают: норма в штуках, у работы «${unit || "не указана"}». Длительность по этой норме не назначается.`, crew, label);
  }
  return {
    durationBasis: "site_daily",
    durationDays: scaled / daily,
    formulaVolume: scaled,
    outputPerShift11h: null,
    dailyOutput: daily,
    statedLinks: 1,
    statedShifts: 1,
    mechanismCount: 1,
    durationShifts: 1,
    benchmarkSource: label,
    benchmarkCrew: crew,
    gesnHoursHint,
    note: "Суточная норма файла 4 не умножается повторно на смены календаря.",
  };
}

function floorNormHourDay(days: number | null, benchmarkSource?: string | null): number | null {
  if (days == null || !(days > 0)) return days;
  if ((benchmarkSource ?? "").startsWith("Нормативные часы")) return Math.ceil(days);
  return days;
}

export function durationFromStored(stage: {
  durationBasis?: DurationBasis | null;
  formulaVolume?: number | null;
  outputPerShift11h?: number | null;
  dailyOutput?: number | null;
  statedLinks?: number | null;
  statedShifts?: number | null;
  mechanismCount?: number | null;
  durationShifts?: number | null;
  benchmarkSource?: string | null;
}): number | null {
  const volume = stage.formulaVolume;
  if (volume == null || !(volume > 0)) return null;
  if (stage.durationBasis === "output_shift") {
    return floorNormHourDay(durationDaysFromOutput({
      volume,
      outputPerShift11h: stage.outputPerShift11h ?? 0,
      shiftsPerDay: stage.durationShifts ?? 0,
      mechanisms: stage.mechanismCount ?? 0,
    }), stage.benchmarkSource);
  }
  if (stage.durationBasis === "site_daily") {
    const daily = stage.dailyOutput ?? 0;
    const statedLinks = stage.statedLinks ?? 0;
    const statedShifts = stage.statedShifts ?? 0;
    const links = stage.mechanismCount ?? 0;
    const shifts = stage.durationShifts ?? 0;
    if (![daily, statedLinks, statedShifts, links, shifts].every((value) => value > 0)) return null;
    const scale = (links / statedLinks) * (shifts / statedShifts);
    if (!(scale > 0)) return null;
    return volume / (daily * scale);
  }
  return null;
}

export type AccelerationLever = "shift" | "mechanism";

export function applyLeverToStored<T extends {
  durationBasis?: DurationBasis | null;
  durationDays?: number | null;
  formulaVolume?: number | null;
  outputPerShift11h?: number | null;
  dailyOutput?: number | null;
  statedLinks?: number | null;
  statedShifts?: number | null;
  mechanismCount?: number | null;
  durationShifts?: number | null;
  durationNote?: string | null;
}>(stage: T, lever: AccelerationLever): T {
  if (stage.durationBasis !== "output_shift" && stage.durationBasis !== "site_daily") return stage;
  const next = { ...stage };
  if (lever === "shift") {
    if ((next.durationShifts ?? 1) >= 2) return stage;
    next.durationShifts = 2;
  } else {
    next.mechanismCount = (next.mechanismCount ?? next.statedLinks ?? 1) + 1;
  }
  next.durationDays = durationFromStored(next);
  if ((next.durationNote ?? "").startsWith("Длительность = ceil") && (next.mechanismCount ?? 0) > 0 && (next.formulaVolume ?? 0) > 0) {
    const unit = next.durationNote!.includes("маш.-ч") ? "маш.-ч" as const : "чел.-ч" as const;
    const quoted = crewDurationQuote(next.formulaVolume!, next.mechanismCount!, next.outputPerShift11h ?? 11, next.durationShifts ?? 1, unit);
    const rest = next.durationNote!.replace(/^Длительность = ceil\([\s\S]*? дн\./u, "").trim();
    next.durationNote = rest ? `${quoted.note} ${rest}` : quoted.note;
    next.durationDays = quoted.days;
  }
  return next;
}

const HOUR_UNIT = /(?:маш|чел|н)\s*[.\u00b7\-]*\s*ч/iu;

export function gesnHoursHint(resources: Array<{ quantity: number; unit: string; quantityBasis?: string | null }>): number | null {
  let sum = 0;
  let any = false;
  for (const resource of resources) {
    if (resource.quantityBasis !== "total_hours") continue;
    if (!HOUR_UNIT.test(resource.unit)) continue;
    if (!Number.isFinite(resource.quantity)) continue;
    sum += Math.abs(resource.quantity);
    any = true;
  }
  if (!any) return null;
  return Math.round(sum * 1000) / 1000;
}

function addDays(iso: string, days: number): string {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** A stage longer than this is rejected. The date itself is not walked day by day. */
export const MAX_SCHEDULE_DAYS = 20_000;

/** Physical VOR quantity above this is a validation error, not a schedule. */
export const MAX_VOR_VOLUME = 1e12;

function weekday(iso: string): number {
  return new Date(`${iso}T12:00:00Z`).getUTCDay();
}

function uniqueWeekdays(weekendDays: number[]): number[] {
  return [...new Set(weekendDays.filter((day) => day >= 0 && day <= 6))];
}

function alignToWorkday(iso: string, weekendDays: number[]): string {
  const weekend = uniqueWeekdays(weekendDays);
  if (weekend.length >= 7) throw new Error("Календарь не содержит рабочих дней");
  let cursor = iso;
  for (let step = 0; step < 7; step += 1) {
    if (!weekend.includes(weekday(cursor))) return cursor;
    cursor = addDays(cursor, 1);
  }
  throw new Error("Календарь не содержит рабочих дней");
}

/**
 * Inclusive working-day end in constant time.
 * No weekends: start plus ceil(days) − 1.
 * Saturday and Sunday off: full weeks of 7 calendar days plus a remainder of 0–4,
 * with the remainder pushed past the weekend when it would land there.
 */
export function endAfterWorkingDays(start: string, days: number, weekendDays: number[]): string {
  const need = Math.max(1, Math.ceil(days - 1e-9));
  if (!Number.isFinite(need) || need > MAX_SCHEDULE_DAYS) {
    throw new Error("Срок этапа слишком большой. Уменьшите объём или добавьте выработку.");
  }
  const aligned = alignToWorkday(start, weekendDays);
  const weekend = uniqueWeekdays(weekendDays);
  const extra = need - 1;
  if (weekend.length === 0) return addDays(aligned, extra);
  const workdaysPerWeek = 7 - weekend.length;
  if (workdaysPerWeek <= 0) throw new Error("Календарь не содержит рабочих дней");
  const weeks = Math.floor(extra / workdaysPerWeek);
  let remainder = extra % workdaysPerWeek;
  if (weekend.length === 2 && weekend.includes(0) && weekend.includes(6)) {
    const startDow = weekday(aligned);
    if (startDow + remainder > 5) remainder += 2;
    return addDays(aligned, weeks * 7 + remainder);
  }
  let cursor = addDays(aligned, weeks * 7);
  let left = remainder;
  for (let step = 0; left > 0 && step < 14; step += 1) {
    cursor = addDays(cursor, 1);
    if (!weekend.includes(weekday(cursor))) left -= 1;
  }
  if (left > 0) throw new Error("Календарь не содержит рабочих дней");
  return cursor;
}

/**
 * Confirmed durations chain on working days.
 * A stage without a duration stays on the current day and does not consume the deadline.
 */
export function placeByDuration(
  anchor: string,
  weekendDays: number[],
  durations: Array<number | null>,
): Array<{ start: string; end: string }> {
  let cursor = alignToWorkday(anchor, weekendDays);
  return durations.map((duration) => {
    if (duration == null || !(duration > 0)) {
      const day = alignToWorkday(cursor, weekendDays);
      return { start: day, end: day };
    }
    const start = alignToWorkday(cursor, weekendDays);
    const end = endAfterWorkingDays(start, duration, weekendDays);
    cursor = addDays(end, 1);
    return { start, end };
  });
}

const PHASE_RULES: Array<{ phase: number; test: RegExp }> = [
  { phase: 0, test: /подготов|геодез|мобилиз|разбивк/iu },
  { phase: 4, test: /заземл/iu },
  { phase: 3, test: /кабел|лоток|трубопровод/iu },
  { phase: 2, test: /щебен|пес(?:ок|к)|песч|геомат|геореш|основан|подушк|подсып|подстилающ|выравнивающ/iu },
  // Drilling itself stays phase 1 even when it names what the hole is for («бурение скважин под сваи»).
  { phase: 1, test: /(?<![а-яё])бурен/iu },
  // Every case form of «свая» («сваи», «сваю», «сваей»), not only «свай»: a pile work that
  // mentions the hole («пустот между стенкой скважины и телом сваи») is pile work, not drilling.
  { phase: 3, test: /фундамент|(?<![а-яё])сва[ийяеюё]/iu },
  { phase: 1, test: /(?<![а-яё])земл|транше|котлован|скважин/iu },
  { phase: 4, test: /(?<![а-яё])электро|обвяз|(?<![а-яё])монтаж/iu },
  { phase: 5, test: /испытан|благоустр|сдача|покраск/iu },
  // Added after the original rules, so a name that matched before keeps its phase.
  { phase: 0, test: /расчистк|вырубк|демонтаж|разборк|(?<![а-яё])снос(?![а-яё])/iu },
  { phase: 1, test: /выемк|насып|планировк|корыт|водопонижен/iu },
  { phase: 3, test: /бетон|армирован|арматур|опалубк|ростверк|монолит/iu },
  { phase: 4, test: /металлоконструкц|каркас|ферм[аыуе](?![\p{L}])|балк|колонн|сварк|изоляци|асфальт|покрыти|дорожн\p{L}*\s+одежд/iu },
  { phase: 5, test: /опрессовк|продувк|пусконалад|антикоррозион|огнезащит|рекультивац|уборк/iu },
];

export type WorkType =
  | "prep"
  | "earth"
  | "drilling"
  | "piles"
  | "formwork"
  | "rebar"
  | "concrete"
  | "install"
  | "test"
  | "backfill"
  | "landscape"
  | "unknown";

/** Hint only. Schedule order is the estimate sections, then these ranks inside a section. */
export const WORK_TYPE_RANK: Record<WorkType, number> = {
  prep: 0,
  earth: 10,
  drilling: 15,
  piles: 20,
  formwork: 30,
  rebar: 40,
  concrete: 50,
  install: 60,
  test: 70,
  backfill: 80,
  landscape: 90,
  unknown: 55,
};

/**
 * Work-type hint from the name before the first colon.
 * «с земли» and «при шнековом бурении» sit after the colon and do not reclassify the work.
 * «бурение скважин под сваи» stays drilling; a pile that merely mentions a hole stays a pile.
 */
export function workTypeHint(name: string, section = ""): WorkType {
  const colon = name.indexOf(":");
  const head = (colon > 0 ? name.slice(0, colon) : name).toLocaleLowerCase("ru-RU");
  const fromName = classifyWorkType(head);
  if (fromName !== "unknown") return fromName;
  return classifyWorkType(section.toLocaleLowerCase("ru-RU"));
}

function classifyWorkType(head: string): WorkType {
  if (/обратн\p{L}*\s+засып|засыпк/u.test(head)) return "backfill";
  if (/гидроиспыта|опрессов|испытан/u.test(head)) return "test";
  if (/опалуб/u.test(head)) return "formwork";
  if (/арматур|армирован/u.test(head)) return "rebar";
  if (/бетонир|(?<![а-яё])бетон/u.test(head)) return "concrete";
  if (/благоустр|огнезащит|рекультивац|покраск/u.test(head)) return "landscape";
  if (/(?<![а-яё])бурен/u.test(head)) return "drilling";
  if (/(?<![а-яё])сва[ийяеюё]|основан|подушк|обсадн/u.test(head)) return "piles";
  if (/разработк|транше|котлован|корыт|(?<![а-яё])земл/u.test(head)) return "earth";
  if (/монтаж|укладк|прокладк/u.test(head)) return "install";
  if (/подготов|геодез|расчист|демонтаж/u.test(head)) return "prep";
  return "unknown";
}

export interface ConstructionPhaseInfo {
  phase: number;
  /** name — the work name decided; section — only the section did; default — nothing matched. */
  source: "name" | "section" | "default";
}

export const PHASE_DEFAULT_NOTE =
  "Порядок работ не определён по названию: этап поставлен в основную фазу. Проверьте связи на графике.";

/**
 * Technological phase. The work name decides first; the section only helps when
 * the name says nothing, so «Подготовительные работы» cannot pull a монтаж into phase 0.
 * Among rules, the first listed wins, so «кабель в траншее» stays a cable route.
 *
 * In an estimate name the work comes before the first colon; after it come the conditions
 * («…обсадных труб: при шнековом бурении», «…конструкций: с земли»). The conditions do not
 * name the work, so they are checked only after the section.
 */
export function constructionPhaseInfo(name: string, section = ""): ConstructionPhaseInfo {
  const match = (text: string) => PHASE_RULES.find((rule) => rule.test.test(text));
  const colon = name.indexOf(":");
  const head = colon > 0 ? name.slice(0, colon) : name;
  const byHead = match(head);
  if (byHead) return { phase: byHead.phase, source: "name" };
  const bySection = section ? match(section) : undefined;
  if (bySection) return { phase: bySection.phase, source: "section" };
  const byConditions = colon > 0 ? match(name) : undefined;
  if (byConditions) return { phase: byConditions.phase, source: "name" };
  return { phase: 3, source: "default" };
}

export function constructionPhase(name: string, section = ""): number {
  return constructionPhaseInfo(name, section).phase;
}

/**
 * Stages of one phase start together. The next phase starts the day after
 * the longest predecessor. A stage without a duration inside a phase does not push it;
 * a phase where no stage has a duration holds one marker day, so the order and the
 * links survive and the stages do not all start on one date.
 */
export function placeStagePhases(
  anchor: string,
  weekendDays: number[],
  rows: Array<{ phase: number; durationDays: number | null }>,
): Array<{ start: string; end: string; dependsOn: number | null }> {
  const aligned = placeByDuration(anchor, weekendDays, [null])[0]?.start ?? anchor;
  const order = [...new Set(rows.map((row) => row.phase))].sort((left, right) => left - right);
  const spots: Array<{ start: string; end: string; dependsOn: number | null }> = rows.map(() => ({
    start: aligned,
    end: aligned,
    dependsOn: null,
  }));
  let cursor = aligned;
  let previousIndex: number | null = null;
  for (const phase of order) {
    const indexes = rows.flatMap((row, index) => row.phase === phase ? [index] : []);
    let phaseEnd = cursor;
    let moved = false;
    let driver: number | null = null;
    for (const index of indexes) {
      const duration = rows[index]?.durationDays ?? null;
      if (duration != null && duration > 0) {
        const end = endAfterWorkingDays(cursor, duration, weekendDays);
        spots[index] = { start: cursor, end, dependsOn: previousIndex };
        if (driver == null || end > phaseEnd) {
          phaseEnd = end;
          driver = index;
        }
        moved = true;
      } else {
        spots[index] = { start: cursor, end: cursor, dependsOn: previousIndex };
      }
    }
    if (!moved && indexes.length > 0) {
      // No stage of this phase has a duration. It still takes its place in the order:
      // one marker day, linked to the previous phase. The length stays «не назначена».
      driver = indexes[0];
      phaseEnd = cursor;
      moved = true;
    }
    if (moved) {
      cursor = alignToWorkday(addDays(phaseEnd, 1), weekendDays);
      previousIndex = driver;
    }
  }
  return spots;
}

export type GanttMark = "none" | "no-norm" | "needs-crew" | "estimate";

/** Why a Gantt bar is hatched. Text in the note counts even on a schedule saved before durationBasis. */
export function ganttMark(stage: {
  durationBasis?: string | null;
  durationNote?: string | null;
  benchmarkSource?: string | null;
}): GanttMark {
  const note = stage.durationNote ?? "";
  const source = stage.benchmarkSource ?? "";
  if (note.includes("Нужна бригада")) return "needs-crew";
  if (source.startsWith("Оценка без источника")) return "estimate";
  if (stage.durationBasis === "unconfirmed" || /нет нормы|нет выработки|Нет нормы/iu.test(note)) return "no-norm";
  return "none";
}

/**
 * Re-place stages after a duration changed (volume edit, shift or mechanism lever).
 * Dates follow the stored predecessor, relation and lag, never the array order.
 * A stage with an FS link moves even when it has no estimate rows and no duration basis.
 * A stage with neither a basis nor a predecessor keeps its own dates.
 */
export function repositionByDependencies<T extends {
  id: string;
  start: string;
  end: string;
  durationDays?: number | null;
  durationBasis?: string | null;
  dependsOn?: string;
  dependencyType?: "FS" | "SS" | "FF" | "SF";
  lagDays?: number;
}>(stages: T[], weekendDays: number[]): T[] {
  const byId = new Map(stages.map((stage) => [stage.id, stage]));
  const placed = new Map<string, { start: string; end: string }>();
  const visiting = new Set<string>();

  const place = (stage: T): { start: string; end: string } => {
    const done = placed.get(stage.id);
    if (done) return done;
    const linked = Boolean(stage.dependsOn && byId.has(stage.dependsOn));
    if ((!stage.durationBasis && !linked) || visiting.has(stage.id)) {
      return { start: stage.start, end: stage.end };
    }
    visiting.add(stage.id);
    const parent = stage.dependsOn ? byId.get(stage.dependsOn) : undefined;
    const storedDays = stage.durationBasis
      ? (stage.durationDays != null && stage.durationDays > 0 ? Math.max(1, Math.ceil(stage.durationDays - 1e-9)) : 0)
      : Math.max(1, inclusiveCalendarDays(stage.start, stage.end));
    let wanted = stage.start;
    if (parent) {
      const spot = place(parent);
      const lag = Number.isFinite(stage.lagDays) ? Math.trunc(stage.lagDays ?? 0) : 0;
      const length = storedDays;
      switch (stage.dependencyType ?? "FS") {
        case "SS": wanted = addDays(spot.start, lag); break;
        case "FF": wanted = addDays(addDays(spot.end, lag), -(length - 1)); break;
        case "SF": wanted = addDays(addDays(spot.start, lag), -(length - 1)); break;
        default: wanted = addDays(spot.end, lag + 1);
      }
    }
    const start = placeByDuration(wanted, weekendDays, [null])[0]?.start ?? wanted;
    const end = storedDays > 0 ? endAfterWorkingDays(start, storedDays, weekendDays) : start;
    visiting.delete(stage.id);
    const spot = { start, end };
    placed.set(stage.id, spot);
    return spot;
  };

  return stages.map((stage) => {
    if (!stage.durationBasis && !(stage.dependsOn && byId.has(stage.dependsOn))) return stage;
    const spot = place(stage);
    return spot.start === stage.start && spot.end === stage.end ? stage : { ...stage, start: spot.start, end: spot.end };
  });
}

export function inclusiveCalendarDays(start: string, end: string): number {
  const from = Date.parse(`${start}T00:00:00Z`);
  const to = Date.parse(`${end}T00:00:00Z`);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) return 1;
  return Math.round((to - from) / 86400000) + 1;
}

export interface DeadlineView {
  applicable: boolean;
  incomplete: boolean;
  pathDays: number | null;
  deadlineDays: number | null;
  overrunDays: number | null;
  shiftAvailable: boolean;
  mechanismAvailable: boolean;
  message: string;
}

/**
 * Shifts that the deadline lever should trust.
 * A stage that already stored durationShifts wins over a missing calendar.
 * A missing calendar is 2, the same default a new package is planned with.
 */
export function shiftsForDeadline(
  stages: Array<{ durationShifts?: number | null }>,
  calendarShifts?: number | null,
): number {
  const planned = stages
    .map((stage) => stage.durationShifts)
    .filter((value): value is number => value != null && Number.isFinite(value) && value > 0);
  if (planned.length) return Math.min(...planned);
  if (calendarShifts != null && Number.isFinite(calendarShifts) && calendarShifts > 0) return calendarShifts;
  return 2;
}

export function deadlineView(input: {
  stages: Array<{
    start: string;
    end: string;
    durationBasis?: DurationBasis | null;
    durationDays?: number | null;
    durationShifts?: number | null;
  }>;
  deadline: { start: string; end: string } | null;
  shiftsPerDay?: number | null;
}): DeadlineView {
  const tagged = input.stages.some((stage) => stage.durationBasis != null);
  if (!tagged) {
    return {
      applicable: false,
      incomplete: false,
      pathDays: null,
      deadlineDays: null,
      overrunDays: null,
      shiftAvailable: false,
      mechanismAvailable: false,
      message: "",
    };
  }
  const known = input.stages.filter((stage) => (stage.durationDays ?? 0) > 0 && stage.start && stage.end);
  const incomplete = input.stages.some((stage) => stage.durationBasis === "unconfirmed" || (stage.durationBasis != null && !(stage.durationDays && stage.durationDays > 0)));
  const deadlineDays = input.deadline ? inclusiveCalendarDays(input.deadline.start, input.deadline.end) : null;
  if (!known.length) {
    return {
      applicable: true,
      incomplete: true,
      pathDays: null,
      deadlineDays,
      overrunDays: null,
      shiftAvailable: false,
      mechanismAvailable: false,
      message: deadlineDays != null
        ? "Срок ТЗ есть, но ни один этап не получил длительность по выработке. Срок по строкам сметы не нарезан."
        : "Длительность по выработке не назначена, и срок ТЗ в документах не найден.",
    };
  }
  const start = known.map((stage) => stage.start).sort()[0];
  const end = known.map((stage) => stage.end).sort().at(-1) ?? start;
  const pathDays = inclusiveCalendarDays(start, end);
  const overrunDays = deadlineDays == null ? null : Math.max(0, pathDays - deadlineDays);
  const exceeds = overrunDays != null && overrunDays > 0;
  const shiftAvailable = exceeds && shiftsForDeadline(input.stages, input.shiftsPerDay) < 2;
  const mechanismAvailable = exceeds;
  const span = `${pathDays} сут. (${String(Math.round((pathDays / 30) * 10) / 10).replace(".", ",")} мес.)`;
  let message: string;
  if (deadlineDays == null) {
    message = `Старт ${start}, дата расчёта. Срок графика ${span}. Срок в документации не распознан, сравнение не делается.`;
  } else if (exceeds) {
    message = `Старт ${start}, дата расчёта. Срок графика ${span}. Срок в документации ${deadlineDays} сут. Дольше на ${overrunDays} сут.`;
  } else if (incomplete) {
    message = `Старт ${start}, дата расчёта. Известная часть графика ${span}. Срок в документации ${deadlineDays} сут. Сравнение неполное: есть этапы без длительности.`;
  } else {
    message = `Старт ${start}, дата расчёта. Срок графика ${span}. Срок в документации ${deadlineDays} сут., график укладывается.`;
  }
  return {
    applicable: true,
    incomplete,
    pathDays,
    deadlineDays,
    overrunDays,
    shiftAvailable,
    mechanismAvailable,
    message,
  };
}

export function volumeStatusLabel(status: "unconfirmed" | "confirmed" | undefined): string {
  return status === "confirmed" ? "подтверждено" : "не подтверждено";
}

export function scaleFormulaVolume(previous: number | null | undefined, previousQty: number, nextQty: number): number | null {
  if (!(nextQty > 0)) return 0;
  if (previous == null || !(previousQty > 0)) return previous ?? null;
  return previous * (nextQty / previousQty);
}

/** A stage belongs to this VOR row, not to a same-named work in another section. */
export function stageTracksVolumeRow(
  stage: {
    volumeRowIds?: string[] | null;
    volumeSource?: "vor" | "estimate" | null;
    sectionName?: string | null;
    workName?: string | null;
    name: string;
  },
  position: { id: string; name: string; sourceSectionName?: string | null },
): boolean {
  if (stage.volumeSource === "estimate") return false;
  if (stage.volumeRowIds?.length) return stage.volumeRowIds.includes(position.id);
  if (foldNormSearch(stage.workName ?? stage.name) !== foldNormSearch(position.name)) return false;
  const stageSection = foldNormSearch(stage.sectionName ?? "");
  const rowSection = foldNormSearch(position.sourceSectionName ?? "");
  if (stageSection || rowSection) return stageSection === rowSection;
  return true;
}

/**
 * New formula volume for one physical quantity.
 * Zero clears the length and keeps the per-unit factor.
 * A later positive quantity rebuilds the numerator from that factor.
 */
export function formulaAfterVolumeChange(
  stage: {
    durationBasis?: DurationBasis | null;
    formulaVolume?: number | null;
    planVolume?: number | null;
    formulaPerPhysical?: number | null;
    outputPerShift11h?: number | null;
    dailyOutput?: number | null;
    statedLinks?: number | null;
    statedShifts?: number | null;
    mechanismCount?: number | null;
    durationShifts?: number | null;
    benchmarkSource?: string | null;
  },
  nextPhysical: number,
): { formulaVolume: number; durationDays: number | null; formulaPerPhysical: number | null; planVolume: number } {
  const stored = stage.formulaPerPhysical;
  const derived = stage.planVolume != null && stage.planVolume > 0 && stage.formulaVolume != null
    ? stage.formulaVolume / stage.planVolume
    : null;
  const per = stored != null && stored > 0 ? stored : derived;
  if (!(nextPhysical > 0)) {
    return { formulaVolume: 0, durationDays: 0, formulaPerPhysical: per, planVolume: 0 };
  }
  const formulaVolume = per != null ? nextPhysical * per : nextPhysical;
  return {
    formulaVolume,
    durationDays: durationFromStored({ ...stage, formulaVolume }),
    formulaPerPhysical: per,
    planVolume: nextPhysical,
  };
}
