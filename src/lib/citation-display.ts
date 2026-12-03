import { repairDisplayedProse } from "@/lib/analytical-note";
import type { Citation } from "@/lib/types";

const MISSING_VALUE = /^(?:нет данных|не указан(?:а|о|ы)?(?: в файле| в документе)?|не найден(?:а|о|ы)?|—|-|n\/?a)$/iu;

function tidy(value: string): string {
  return value.replace(/\s+/gu, " ").replace(/[«»]/gu, "").trim();
}

/** Remove parser placeholders and header-only fragments from user-facing evidence. */
export function citationTextForDisplay(citation: Citation): string | null {
  let text = tidy(citation.text)
    .replace(/(?:^|[;,]\s*)(?:зона(?: сметного района)?|регион(?: в смете)?|стоимость|основание|площадка|объект|смета)\s*:\s*(?:нет данных|не указан(?:а|о|ы)?(?: в файле| в документе)?)(?=$|[;,])/giu, " ")
    .replace(/\s*[;,]\s*[;,]/gu, ";")
    .replace(/^[;,.\s]+|[;,.\s]+$/gu, "");

  if (!text || MISSING_VALUE.test(text)) return null;
  if (citation.confidence === "unconfirmed" && /нет данных|не указан(?:а|о|ы)?|не найден(?:а|о|ы)?/iu.test(text)) return null;
  if (/^(?:зона|регион|срок подачи предложения|срок подачи заявки|сметная стоимость)\s*:?$/iu.test(text)) return null;
  if (/^срок подачи (?:предложения|заявки)\b/iu.test(text) && !/\d{1,2}[./]\d{1,2}[./]\d{2,4}|\d{1,2}\s+(?:января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)\s+\d{4}/iu.test(text)) return null;

  // Grand-Smeta codes are useful for an estimator but obscure the meaning for
  // a procurement manager. Keep the item name and quantity in the short view.
  text = text.replace(/^(?:ФЕР|ТЕР|ГЭСН|ФССЦ|ФСБЦ|ФЕРм|ФЕРр|ФЕРп)\s*[-\w.]+\s+/iu, "");
  text = repairDisplayedProse(text);
  if (!text || isBareBasisText(text)) return null;
  return text;
}

/** A basis label with nothing after it. A filled line such as «Основание: Дефектная ведомость №1.2» stays. */
export function isBareBasisText(text: string): boolean {
  return /^основание\s*:?\s*$/iu.test(text.replace(/\s+/gu, " ").trim());
}

/** Extra confirmations: no bare basis line, no cut scrap, no fragment of another contract. */
export function isShownConfirmation(citation: { text: string; sourceFile: string }): boolean {
  const raw = citation.text.replace(/\s+/gu, " ").trim();
  const text = repairDisplayedProse(raw);
  if (!text) return false;
  if (/^основание(?:\s*:|\s|$)/iu.test(raw) || /^основание(?:\s*:|\s|$)/iu.test(text)) return false;
  if (/invoice|инвойс/iu.test(citation.sourceFile)) return false;
  if (/(?:^|[^\p{L}])стес(?:$|[^\p{L}])|потранспиляц/iu.test(text)) return false;
  const estimateFile = /\.xlsx|\.xls|смет|лс[-_\s]?\d/iu.test(citation.sourceFile);
  const foreignContractScrap = estimateFile
    && /договор|контракт/iu.test(text)
    && (/^[а-яё]/u.test(raw) || (text.length < 90 && !/[.!?]$/u.test(text)));
  if (foreignContractScrap) return false;
  return true;
}

export function citationTopicLabel(text: string): string {
  if (/дефектн\p{L}*\s+ведомост/iu.test(text)) return "Прочее";
  if (/сметн\p{L}*\s+стоимост/iu.test(text)) return "Прочее";
  if (/штраф|пени|неустойк|удержан|ответствен/iu.test(text)) return "Ответственность";
  if (/оплат|аванс|отсроч|при[её]мк/iu.test(text)) return "Оплата";
  if (/срок подачи|подач[аи] предложен|окончан.{0,16}заяв/iu.test(text)) return "Срок подачи";
  if (/срок|календар|начало работ|окончание работ/iu.test(text)) return "Сроки выполнения";
  if (/материал|комплект|поставк/iu.test(text)) return "Материалы";
  if (/объ[её]м|количеств|перечень работ|предмет закуп/iu.test(text)) return "Объём работ";
  if (/регион|зон[аеы]/iu.test(text)) return "Регион и условия";
  if (/^(?:ФЕР|ТЕР|ГЭСН|ФССЦ|ФСБЦ)/iu.test(text)) return "Позиция сметы";
  return "Прочее";
}

function relevantClause(text: string): string {
  const clauses = text.split(/(?<=[.!?;])\s+(?=[А-ЯЁA-Z«])/u).map((item) => item.trim()).filter(Boolean);
  if (clauses.length < 2) return text;
  const patterns = [
    [/штраф|пени|неустойк|удержан|ответствен/iu, /штраф|пени|неустойк|удержан|ответствен/iu],
    [/оплат|аванс|отсроч|при[её]мк/iu, /оплат|аванс|отсроч|при[её]мк/iu],
    [/срок подачи|подач[аи] предложен|окончан.{0,16}заяв/iu, /срок подачи|подач[аи] предложен|окончан.{0,16}заяв/iu],
    [/срок|календар|начало работ|окончание работ/iu, /срок|календар|начало работ|окончание работ/iu],
    [/материал|комплект|поставк/iu, /материал|комплект|поставк/iu],
    [/объ[её]м|количеств|перечень работ|предмет закуп/iu, /объ[её]м|количеств|перечень работ|предмет закуп/iu],
  ];
  const topic = patterns.find(([topicPattern]) => topicPattern.test(text));
  const matching = topic ? clauses.filter((clause) => topic[1].test(clause)) : [];
  return (matching.length ? matching : clauses).join(" ");
}

export function readableCitations(citations: Citation[]): Array<Citation & { displayText: string; topicLabel: string }> {
  return citations.flatMap((citation) => {
    const rawText = citationTextForDisplay(citation);
    const displayText = rawText ? relevantClause(rawText) : null;
    return displayText ? [{ ...citation, displayText, topicLabel: citationTopicLabel(citation.text) }] : [];
  });
}

export function submissionDeadlineFromCitations(citations: Citation[]): string | null {
  const date = String.raw`(?:\d{1,2}[./]\d{1,2}[./]\d{2,4}|\d{1,2}\s+(?:января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)\s+\d{4})`;
  const trigger = /(?:срок\s+подачи(?:\s+(?:заявки|предложения))?|окончани[ея]\s+(?:срока\s+)?(?:подачи|при[её]ма)(?:\s+(?:заявок|предложений))?|подать\s+предложение)/iu;
  const texts = citations.map(citationTextForDisplay);
  const deadlines: Array<{ value: string; sourceFile: string; amendment: number | null }> = [];
  for (let index = 0; index < citations.length; index += 1) {
    const text = texts[index];
    if (!text) continue;
    let clause = text;
    for (let next = index + 1; next < citations.length && clause.length < 360; next += 1) {
      const current = citations[index];
      const following = citations[next];
      if (current.sourceFile !== following.sourceFile || current.page !== following.page) break;
      if (current.paragraph != null && following.paragraph != null && current.paragraph !== following.paragraph) break;
      clause += ` ${texts[next] ?? ""}`;
    }
    const start = clause.search(trigger);
    if (start < 0) continue;
    const deadlineClause = clause.slice(start).split(/\r?\n/u, 1)[0].slice(0, 360);
    const dateMatch = deadlineClause.match(new RegExp(date, "iu"));
    if (!dateMatch) continue;
    const time = deadlineClause.match(/\b(\d{1,2}:\d{2})\b/u)?.[1];
    const amendmentMatch = citations[index].sourceFile.match(/изменени[ея][^0-9]{0,20}(\d+)/iu);
    deadlines.push({
      value: `${dateMatch[0]}${time ? `, ${time}` : ""}`,
      sourceFile: citations[index].sourceFile,
      amendment: amendmentMatch ? Number(amendmentMatch[1]) : null,
    });
  }
  const amended = deadlines.filter((deadline) => deadline.amendment != null);
  if (amended.length) {
    return amended.reduce((latest, candidate) =>
      candidate.amendment! > latest.amendment! ? candidate : latest
    ).value;
  }
  return deadlines[0]?.value ?? null;
}

export function submissionDeadlineHasPassed(value: string | null, now = new Date()): boolean {
  if (!value) return false;
  const months = new Map([
    ["января", 0], ["февраля", 1], ["марта", 2], ["апреля", 3],
    ["мая", 4], ["июня", 5], ["июля", 6], ["августа", 7],
    ["сентября", 8], ["октября", 9], ["ноября", 10], ["декабря", 11],
  ]);
  const numeric = value.match(/^\s*(\d{1,2})[./](\d{1,2})[./](\d{4})(?:,\s*(\d{1,2}):(\d{2}))?\s*$/u);
  const named = value.match(/^\s*(\d{1,2})\s+(января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)\s+(\d{4})(?:,\s*(\d{1,2}):(\d{2}))?\s*$/iu);
  const isoDate = value.match(/^\s*(\d{4})-(\d{2})-(\d{2})$/u);

  let year: number;
  let month: number;
  let day: number;
  let hour: number;
  let minute: number;
  if (numeric) {
    day = Number(numeric[1]);
    month = Number(numeric[2]) - 1;
    year = Number(numeric[3]);
    hour = numeric[4] == null ? 23 : Number(numeric[4]);
    minute = numeric[5] == null ? 59 : Number(numeric[5]);
  } else if (named) {
    day = Number(named[1]);
    month = months.get(named[2]!.toLocaleLowerCase("ru-RU")) ?? -1;
    year = Number(named[3]);
    hour = named[4] == null ? 23 : Number(named[4]);
    minute = named[5] == null ? 59 : Number(named[5]);
  } else if (isoDate) {
    year = Number(isoDate[1]);
    month = Number(isoDate[2]) - 1;
    day = Number(isoDate[3]);
    hour = 23;
    minute = 59;
  } else {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && parsed <= now.getTime();
  }

  if (month < 0 || month > 11 || day < 1 || day > 31 || hour > 23 || minute > 59) return false;
  const deadlineUtc = Date.UTC(year, month, day, hour - 3, minute);
  return deadlineUtc <= now.getTime();
}

export function withDocumentSubmissionDeadline(summary: string, deadline: string | null): string {
  if (!deadline) return summary;
  return summary.replace(
    /Срок подачи:.*?(?=\s+Пакет:|\n|$)/u,
    `Срок подачи: ${deadline} · из документа`,
  );
}

export function nmckFromCitations(citations: Citation[]): {
  rubles: number;
  quote: string;
  citationId: string;
  sourceFile: string;
} | null {
  const term = /(?:(?<![\p{L}\p{N}])нмцк(?![\p{L}\p{N}])|начальн\p{L}*[^.\n]{0,50}?(?:цен\p{L}*|стоимост\p{L}*)|максимальн\p{L}*[^.\n]{0,30}?(?:цен\p{L}*|стоимост\p{L}*))/iu;
  const amountPattern = /(\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?:[,.]\d{1,2})?|\d+(?:[,.]\d{1,2})?)(?:\s*\([^)]{0,180}\))?(?:\s*(тыс\.?|млн\.?))?\s*(?:руб(?:\.|лей|ля|ль)?|₽)(?:\s*(\d{1,2})\s*коп(?:еек|ейки|ейка)?)?/iu;
  const found: Array<{
    rubles: number;
    quote: string;
    citationId: string;
    sourceFile: string;
    amendment: number | null;
  }> = [];

  for (const citation of citations) {
    const label = term.exec(citation.text);
    if (!label || label.index == null) continue;
    const tail = citation.text.slice(label.index + label[0].length)
      .split(/\r?\n/u, 1)[0]
      .split(/[.!?](?=\s+[А-ЯЁA-Z])/u, 1)[0]
      .slice(0, 240);
    const amount = amountPattern.exec(tail);
    if (!amount) continue;

    const amountStart = label.index + label[0].length + amount.index;
    const amountEnd = amountStart + amount[0].length;
    const beforeAmount = citation.text.slice(Math.max(0, amountStart - 180), amountStart);
    const afterAmount = citation.text.slice(amountEnd, amountEnd + 48);
    const isThreshold = /(?:^|[\s(])(?:не\s+менее|не\s+более|свыше|от)\s*$/iu.test(beforeAmount)
      || /^\s*(?:(?:и|или)\s+более|свыше|не\s+менее|не\s+более)/iu.test(afterAmount);
    if (isThreshold) continue;

    const number = Number(amount[1]!.replace(/[ \u00a0\u202f]/g, "").replace(",", "."));
    if (!Number.isFinite(number)) continue;
    const unit = (amount[2] ?? "").toLocaleLowerCase("ru-RU");
    const multiplier = unit.startsWith("млн") ? 1_000_000 : unit.startsWith("тыс") ? 1_000 : 1;
    const cents = amount[3] ? Number(amount[3]) / 100 : 0;
    const amendment = citation.sourceFile.match(/изменени[ея][^0-9]{0,20}№?\s*(\d+)/iu);
    found.push({
      rubles: Math.round((number * multiplier + cents) * 100) / 100,
      quote: citation.text,
      citationId: citation.id,
      sourceFile: citation.sourceFile,
      amendment: amendment ? Number(amendment[1]) : null,
    });
  }

  if (!found.length) return null;
  const numbered = found.filter((item) => item.amendment != null);
  const latestAmendment = numbered.length
    ? Math.max(...numbered.map((item) => item.amendment!))
    : null;
  const candidates = latestAmendment == null
    ? found
    : numbered.filter((item) => item.amendment === latestAmendment);
  const first = candidates[0]!;
  if (candidates.some((item) => Math.abs(item.rubles - first.rubles) > 0.01)) return null;
  return first;
}

export function regionFromCitations(citations: Citation[]): string | null {
  for (const citation of citations) {
    const text = citationTextForDisplay(citation);
    if (!text) continue;
    const match = text.match(/регион(?: в смете)?\s*:\s*([^;,]+)/iu);
    if (match && !MISSING_VALUE.test(match[1].trim())) return match[1].trim();
  }
  return null;
}
