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
    id: "penalty-delay",
    pattern: /штраф[^.\n]{0,120}(срок|сутк|дн)|неустойк/i,
    text: "Штрафные санкции за нарушение сроков",
    severity: "high",
  },
  {
    id: "penalty-pct",
    pattern: /(?:0[.,]\d+\s*%|\d+\s*%\s*в\s*сут)/i,
    text: "Штраф/пеня с процентной ставкой в сутки",
    severity: "high",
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
    pattern: /ответственност\p{L}*\s+сторон|нес[её]т\s+ответственност|ограничен\p{L}*\s+ответственност/iu,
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

function excerptAround(text: string, index: number, len: number, window = 90): string {
  const start = Math.max(0, index - 20);
  const end = Math.min(text.length, index + len + window);
  return text.slice(start, end).replace(/\s+/g, " ").trim();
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

  const found: ParsedRiskRemark[] = [];
  const seen = new Set<string>();
  for (const rule of RULES) {
    const match = rule.pattern.exec(text);
    if (!match) continue;
    if (seen.has(rule.id)) continue;
    seen.add(rule.id);
    found.push({
      text: rule.text,
      sourceExcerpt: excerptAround(text, match.index, match[0].length, rule.excerptWindow),
      status: "otkryto",
      severity: rule.severity,
    });
  }

  return {
    remarks: found,
    status: found.length > 0 ? "ok" : "нет данных",
    disclaimer: RISK_HELPER_DISCLAIMER,
  };
}
