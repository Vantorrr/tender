/**
 * Heuristic contract risk helper (NOT legal expertise).
 * Scans plain text for typical tender/contract risk phrases and returns
 * remarks with source excerpts. Empty/short input → no invented risks.
 */

import { isGeneralClauseWithoutSanction } from "@/lib/contract-remarks";
import type { RiskRemark } from "@/lib/types";
import { CONTRACT_CHECKLIST, parseContractChecklist } from "@/lib/wave23";
import { completeJson, modelConfigured } from "@/server/openrouter";

export type ParsedRiskRemark = Omit<RiskRemark, "id">;

export const RISK_HELPER_DISCLAIMER =
  "Проверьте цитаты и формулировки вручную перед решением. Это не юридическая экспертиза.";

type Rule = {
  id: string;
  pattern: RegExp;
  text: string;
  severity: RiskRemark["severity"];
  excerptWindow?: number;
};

const RULES: Rule[] = [
  {
    id: "penalty-daily",
    pattern: /(?:штраф|неустойк|пен\p{L}*)[^.\n]{0,220}(?:в\s+сутки|за\s+каждый\s+день)|(?:в\s+сутки|за\s+каждый\s+день)[^.\n]{0,120}(?:штраф|неустойк|пен)|0,\d+\s*%\s*за\s+каждый\s+день/iu,
    text: "Штраф или пеня со ставкой в сутки",
    severity: "high",
  },
  {
    id: "advance",
    pattern: /аванс/iu,
    text: "Аванс",
    severity: "medium",
  },
  {
    id: "security",
    pattern: /обеспечени[ея]\s+исполнени[яи]\s+(контракта|договора)/i,
    text: "Требование обеспечения исполнения контракта",
    severity: "medium",
  },
  {
    id: "warranty",
    pattern: /гарантийн\p{L}*\s+(?:срок|обязательств|удержан)/iu,
    text: "Гарантийные обязательства",
    severity: "low",
  },
  {
    id: "unilateral",
    pattern: /односторонн\p{L}*\s+(?:отказ|расторжен)|(?:отказ|расторг)\p{L}{0,16}.{0,160}?односторонн|односторонн\p{L}*.{0,80}?(?:отказ|расторг)/iu,
    text: "Право одностороннего отказа или расторжения",
    severity: "high",
  },
  {
    id: "payment-term",
    pattern: /срок\p{L}{0,4}\s+оплат|оплат\p{L}{0,6}\s+в\s+течение|порядок\s+оплаты|оплата\s+производится/iu,
    text: "Срок и порядок оплаты",
    severity: "medium",
  },
  {
    id: "liability",
    pattern: /ответственност\p{L}*\s+сторон|нес\p{L}*\s+ответственност|ограничен\p{L}*\s+ответственност/iu,
    text: "Ответственность сторон",
    severity: "medium",
  },
  {
    id: "jurisdiction",
    pattern: /подсудност|арбитражн\p{L}*\s+суд/iu,
    text: "Подсудность споров",
    severity: "medium",
  },
  {
    id: "retention",
    pattern: /удержани[ея]\s+\d+\s*%/i,
    text: "Удержание процента от суммы работ",
    severity: "medium",
  },
  {
    id: "force-majeure",
    pattern: /обстоятельств[а]\s+непреодолимой\s+силы|форс[- ]?мажор/i,
    text: "Оговорка о форс-мажоре",
    severity: "low",
  },
];

export type ContractParagraph = {
  text: string;
  clause?: string;
  /** Section heading this clause belongs to, for example «ГАРАНТИЙНЫЙ СРОК». */
  section?: string;
  /** Numbered pieces glued into this clause. The quote is their joined text. */
  parts?: Array<{ text: string; clause?: string }>;
};

export type ClauseRow = {
  text: string;
  clause?: string | null;
  ilvl?: number | null;
  toc?: boolean;
  /** Lawyer-comment style. Not part of the clause. */
  comment?: boolean;
};

const QUOTE_LIMIT = 900;
const REMARK_LIMIT = 24;
const TOC_LINE = /^\d+(?:\.\d+)*\.[A-ZА-ЯЁ][A-ZА-ЯЁ]{2,}\d{1,4}$/u;

/** Contents line: page number glued to a heading, or a short title, a tab, and a page. */
export function isTableOfContentsLine(text: string): boolean {
  const compact = text.replace(/\s+/gu, "");
  if (TOC_LINE.test(compact)) return true;
  if (!/[а-яёa-z]/u.test(compact) && (compact.match(/\d+\.[A-ZА-ЯЁ]{3,}\d{1,4}/gu) ?? []).length >= 2) return true;
  const flat = text.replace(/[ \t]+/gu, " ").trim();
  return flat.length > 0 && flat.length < 80 && !/[.!?]/u.test(flat) && /\t\s*\d{1,4}\s*$/u.test(text);
}

/** Short all-caps title such as «ГАРАНТИЙНЫЙ СРОК», not a sentence of the clause. */
export function looksLikeSectionHeading(text: string): boolean {
  const core = text.replace(/^\d+(?:\.\d+)*[.)\s]*/u, "").trim();
  if (!core || core.length > 80 || /[.!?]/.test(core)) return false;
  const words = core.split(/\s+/u).filter(Boolean);
  if (words.length > 8) return false;
  const letters = core.replace(/[^A-Za-zА-Яа-яЁё]/gu, "");
  if (letters.length < 4) return false;
  const upper = letters.replace(/[^A-ZА-ЯЁ]/gu, "").length;
  return upper / letters.length >= 0.75;
}

function sectionTitle(text: string): string {
  return text.replace(/^\d+(?:\.\d+)*[.)\s]*/u, "").trim() || text;
}

function isTail(text: string): boolean {
  return /^[-–—−•·▪◦]\s*/u.test(text) || /^[а-яё]\)/u.test(text);
}

function decimalClause(value: string | null | undefined): string | null {
  return value && /^\d+(?:\.\d+)*$/u.test(value) ? value : null;
}

const PROGRAM_TEXT = /проверьте цитаты|не юридическ|разбор docx|ии-анализ недоступен|это не замена юридическ|служебн\p{L}*\s+текст/iu;

export function isProgramContractText(text: string): boolean {
  return PROGRAM_TEXT.test(text);
}

/** Number at the start of a clause: «5.1.», «п. 12.3», «Статья 7». */
export function clauseNumberOf(paragraph: string): string | null {
  const match = paragraph.match(/^(?:статья|пункт|п\.)\s*(\d+(?:\.\d+){0,4})\b|^(\d+(?:\.\d+){0,4})(?:[\.)]\s+|\s+)/iu);
  return match?.[1] ?? match?.[2] ?? null;
}

export function needsCustomerChoice(paragraph: string): boolean {
  return /\[[^\]\n]{1,240}\]/.test(paragraph);
}

/**
 * A numbered paragraph, including an empty one, owns the following text
 * until the next numbered paragraph or heading. Comment styles and blank
 * lines are skipped. A dash tail stays with the nearest clause above.
 */
export function assembleContractClauses(rows: ClauseRow[]): ContractParagraph[] {
  const clauses: ContractParagraph[] = [];
  let section = "";
  let current: { clause?: string; section: string; ilvl: number | null; parts: Array<{ text: string; clause?: string }> } | null = null;
  const flush = () => {
    if (!current) return;
    const text = current.parts.map((part) => part.text).join(" ").replace(/\s+/gu, " ").trim();
    if (text.length >= 8 && !isProgramContractText(text)) {
      clauses.push({
        text,
        ...(current.clause ? { clause: current.clause } : {}),
        ...(current.section ? { section: current.section } : {}),
        parts: current.parts,
      });
    }
    current = null;
  };
  for (const row of rows) {
    const text = row.text.replace(/\s+/gu, " ").trim();
    if (row.comment) continue;
    if (row.toc || (text && (isTableOfContentsLine(text) || isProgramContractText(text)))) continue;
    const numbered = decimalClause(row.clause) ?? (text ? clauseNumberOf(text) : null);
    if (!text && !numbered) continue;
    const heading = Boolean(text) && (row.ilvl === 0 || row.ilvl == null) && looksLikeSectionHeading(text);
    if (heading) {
      flush();
      section = sectionTitle(text);
      continue;
    }
    const tail = Boolean(text && isTail(text));
    const lowerFragment = Boolean(text && /^[а-яё]/u.test(text));
    const deeper = Boolean(numbered && current && row.ilvl != null && current.ilvl != null && row.ilvl > current.ilvl);
    if (numbered && !(deeper && (tail || lowerFragment))) {
      flush();
      current = { clause: numbered, section, ilvl: row.ilvl ?? null, parts: text ? [{ text, clause: numbered }] : [] };
      continue;
    }
    if (current && text && (tail || lowerFragment || (deeper && numbered))) {
      current.parts.push({ text, ...(numbered ? { clause: numbered } : {}) });
      continue;
    }
    if (current && text && (current.ilvl != null || lowerFragment)) {
      current.parts.push({ text });
      continue;
    }
    flush();
    if (text.length >= 8) clauses.push({ text, ...(section ? { section } : {}), parts: [{ text }] });
  }
  flush();
  return clauses;
}

/** Split a contract into whole clauses. A numbered line starts a clause; a dash line continues it. */
export function contractParagraphs(text: string): ContractParagraph[] {
  const lines = text.split(/\n+/u).map((line) => line.replace(/[ \t]+/gu, " ").trim()).filter(Boolean);
  const source = lines.length ? lines : [text.replace(/\s+/gu, " ").trim()];
  return assembleContractClauses(source.map((line) => ({ text: line })));
}

export type RiskParseResult = {
  remarks: ParsedRiskRemark[];
  status: "ok" | "нет данных";
  disclaimer: string;
};

/** Parse contract body; empty/short text → нет данных (no invented baseline risks). */
export function parseContractRisks(contractText: string | null | undefined): ParsedRiskRemark[] {
  return parseContractRisksDetailed(contractText).remarks;
}

const CONTRACT_REVIEW_SYSTEM = `Разбери договор по чек-листу: ${CONTRACT_CHECKLIST.join("; ")}. Ответ — один JSON {"items":[{"item":"пункт чек-листа","severity":"high|medium|low","quote":"дословная цитата из договора"}]}. Цитата обязана быть непрерывным фрагментом договора. Нет цитаты — не добавляй пункт. Не выдумывай условия.`;

export async function reviewContractText(
  contractText: string,
  options?: { ask?: (system: string, user: string) => Promise<string>; configured?: boolean },
): Promise<{ mode: "model" | "local"; label: string; remarks: ParsedRiskRemark[] }> {
  const configured = options?.configured ?? modelConfigured();
  if (!configured) {
    return {
      mode: "local",
      label: "Локальный разбор: модель не подключена",
      remarks: parseContractRisks(contractText),
    };
  }
  const raw = await (options?.ask ?? ((system: string, prompt: string) => completeJson(system, prompt, 0, { purpose: "contract-review" })))(CONTRACT_REVIEW_SYSTEM, contractText.slice(0, 14_000));
  const parsed = parseContractChecklist(raw, contractText);
  if (parsed.error) throw new Error(parsed.error);
  return {
    mode: "model",
    label: "Разбор по чек-листу с цитатами",
    remarks: parsed.items.map((item) => ({
      text: item.item,
      sourceExcerpt: item.quote,
      status: "otkryto" as const,
      severity: item.severity,
    })),
  };
}

function pointsFor(rule: Rule, paragraph: ContractParagraph): string[] {
  const parts = paragraph.parts?.length ? paragraph.parts : [{ text: paragraph.text, clause: paragraph.clause }];
  const hits: string[] = [];
  let accumulated = "";
  let last = paragraph.clause;
  let spanned = false;
  for (const part of parts) {
    if (part.clause && rule.pattern.test(part.text)) hits.push(part.clause);
    accumulated = accumulated ? `${accumulated} ${part.text}` : part.text;
    if (part.clause) last = part.clause;
    if (!spanned && rule.pattern.test(accumulated) && last) {
      hits.push(last);
      spanned = true;
    }
  }
  const unique = [...new Set(hits)];
  if (unique.length) return unique;
  return last && rule.pattern.test(paragraph.text) ? [last] : [];
}

function clauseLabel(points: string[], section?: string): string {
  const numbers = [...new Set(points.filter(Boolean))].join(", ");
  if (!numbers) return section ?? "";
  return section ? `${numbers} · ${section}` : numbers;
}

const ABBREVIATION_PERIOD = /(?:^|\s)(?:к\.д|т\.д|т\.п|т\.е|пр|ст|см|мм|руб|коп|тыс|млн|ул|стр|рис|табл|п|г|д)\.$/iu;

/** Cut at the last sentence end inside the limit and mark the cut. */
export function clipQuote(text: string, limit = QUOTE_LIMIT): string {
  const clean = text.replace(/\s+/gu, " ").trim();
  if (clean.length <= limit) return clean;
  const window = clean.slice(0, limit + 1);
  let best = -1;
  for (const match of window.matchAll(/[.!?](?=\s)/gu)) {
    const at = match.index ?? -1;
    if (at < 8 || at >= limit) continue;
    if (match[0] === "." && ABBREVIATION_PERIOD.test(window.slice(Math.max(0, at - 8), at + 1))) continue;
    best = at;
  }
  if (best >= 8) return `${clean.slice(0, best + 1).trim()}…`;
  const word = window.lastIndexOf(" ");
  if (word > 40) return `${clean.slice(0, word).trim()}…`;
  return `${clean.slice(0, limit).trim()}…`;
}

const SEVERITY_ORDER: Record<RiskRemark["severity"], number> = { high: 0, medium: 1, low: 2 };

export function parseContractParagraphs(paragraphs: ContractParagraph[]): RiskParseResult {
  type Group = { rule: Rule; choice: boolean; labels: string[]; quote: string; order: number };
  const groups = new Map<string, Group>();
  let order = 0;
  for (const paragraph of paragraphs) {
    if (isProgramContractText(paragraph.text) || isTableOfContentsLine(paragraph.text)) continue;
    if (isGeneralClauseWithoutSanction(paragraph.text)) continue;
    let penaltyTaken = false;
    for (const rule of RULES) {
      if (!rule.pattern.test(paragraph.text)) continue;
      if (rule.id.startsWith("penalty") && penaltyTaken) continue;
      if (rule.id.startsWith("penalty")) penaltyTaken = true;
      const label = clauseLabel(pointsFor(rule, paragraph), paragraph.section);
      const choice = needsCustomerChoice(paragraph.text);
      let group = groups.get(rule.id);
      if (!group) {
        group = { rule, choice, labels: [], quote: paragraph.text, order: order++ };
        groups.set(rule.id, group);
      } else if (choice && !group.choice) {
        group.choice = true;
        group.quote = paragraph.text;
      }
      if (label && !group.labels.includes(label)) group.labels.push(label);
    }
  }
  const remarks: ParsedRiskRemark[] = [...groups.values()]
    .sort((a, b) => SEVERITY_ORDER[a.rule.severity] - SEVERITY_ORDER[b.rule.severity] || a.order - b.order)
    .slice(0, REMARK_LIMIT)
    .map((group) => {
      const clause = group.labels.filter(Boolean).join("; ");
      return {
        text: group.choice ? `${group.rule.text}. Нужно выбрать` : group.rule.text,
        sourceExcerpt: clipQuote(group.quote),
        ...(clause ? { clause } : {}),
        status: "otkryto" as const,
        severity: group.rule.severity,
      };
    });
  return {
    remarks,
    status: remarks.length > 0 ? "ok" : "нет данных",
    disclaimer: RISK_HELPER_DISCLAIMER,
  };
}

export function parseContractRisksDetailed(
  contractText: string | null | undefined
): RiskParseResult {
  const text = (contractText ?? "").trim();
  if (text.length < 40) {
    return {
      remarks: [],
      status: "нет данных",
      disclaimer: RISK_HELPER_DISCLAIMER,
    };
  }
  return parseContractParagraphs(contractParagraphs(text));
}
