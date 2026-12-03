/**
 * Heuristic contract risk helper (NOT legal expertise).
 * Scans plain text for typical tender/contract risk phrases and returns
 * remarks with source excerpts. Empty/short input → no invented risks.
 */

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
    pattern: /(?:штраф|неустойк|пен\p{L}*)[^.\n]{0,180}(?:в\s+сутки|за\s+каждый\s+день)|(?:в\s+сутки|за\s+каждый\s+день)[^.\n]{0,80}(?:штраф|неустойк|пен)/iu,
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
    pattern: /односторонн\p{L}*\s+(?:отказ|расторжен)|в\s+одностороннем\s+порядке/iu,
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
};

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

/** Split a contract into whole paragraphs. A numbered line is one clause, not a cut window. */
export function contractParagraphs(text: string): ContractParagraph[] {
  const lines = text.split(/\n+/u).map((line) => line.replace(/[ \t]+/gu, " ").trim()).filter(Boolean);
  const source = lines.length ? lines : [text.replace(/\s+/gu, " ").trim()];
  return source.filter((line) => line.length >= 8 && !isProgramContractText(line)).map((line) => {
    const clause = clauseNumberOf(line);
    return clause ? { text: line, clause } : { text: line };
  });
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

function remarkFor(rule: Rule, paragraph: ContractParagraph): ParsedRiskRemark {
  const choice = needsCustomerChoice(paragraph.text);
  return {
    text: choice ? `${rule.text}. Нужно выбрать` : rule.text,
    sourceExcerpt: paragraph.text,
    ...(paragraph.clause ? { clause: paragraph.clause } : {}),
    status: "otkryto",
    severity: rule.severity,
  };
}

export function parseContractParagraphs(paragraphs: ContractParagraph[]): RiskParseResult {
  const found: ParsedRiskRemark[] = [];
  const seen = new Set<string>();
  for (const paragraph of paragraphs) {
    if (isProgramContractText(paragraph.text)) continue;
    let penaltyTaken = false;
    for (const rule of RULES) {
      if (!rule.pattern.test(paragraph.text)) continue;
      if (rule.id.startsWith("penalty") && penaltyTaken) continue;
      const key = `${rule.id}:${paragraph.clause ?? paragraph.text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (rule.id.startsWith("penalty")) penaltyTaken = true;
      found.push(remarkFor(rule, paragraph));
      if (found.length >= 24) break;
    }
    if (found.length >= 24) break;
  }
  return {
    remarks: found,
    status: found.length > 0 ? "ok" : "нет данных",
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
