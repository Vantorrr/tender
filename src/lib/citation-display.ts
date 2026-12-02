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

export function withDocumentSubmissionDeadline(summary: string, deadline: string | null): string {
  if (!deadline) return summary;
  return summary.replace(
    /Срок подачи:.*?(?=\s+Пакет:|\n|$)/u,
    `Срок подачи: ${deadline} · из документа`,
  );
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
