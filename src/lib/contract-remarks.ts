import type { RiskRemark } from "@/lib/types";

/** Ecology, supplies and labor-safety talk with no money or legal consequence. */
const GENERAL_TOPIC =
  /охран\p{L}*\s+окружающ|экологическ|(?<![а-яё])мтр(?![а-яё])|материально-техническ|охран\p{L}*\s+труда|техник\p{L}*\s+безопасност|промышленн\p{L}*\s+безопасност|ходовые/iu;

const SANCTION =
  /пен\p{L}*|штраф|неустойк|удержан|односторонн|подсудност|арбитраж|аванс|коммерческ\p{L}*\s+кредит|оплат|порядок\s+расчет|гарант|санкц/iu;

/** Payment, term, price and advance clauses stay even if they also mention materials or the environment. */
const NEVER_HIDE = /оплат|порядок\s+(?:оплат|расчет)|цен[аыуе]|аванс|стоимость|срок/iu;

/** Drop only an explicit ecology, supply or labor-safety clause with no financial wording. */
export function isGeneralClauseWithoutSanction(text: string): boolean {
  if (NEVER_HIDE.test(text)) return false;
  return GENERAL_TOPIC.test(text) && !SANCTION.test(text);
}

/** Decimal clause numbers in the order they appear. */
export function clauseNumbers(clause: string): string[] {
  return [...new Set([...clause.matchAll(/\d+(?:\.\d+)*/gu)].map((match) => match[0]))];
}

/**
 * Group title: the first clause and at most three more, then «и ещё N».
 * A section name without digits stays as written.
 */
export function formatRiskClauseLabel(clause: string | undefined): string {
  if (!clause) return "";
  const numbers = clauseNumbers(clause);
  if (!numbers.length) return clause;
  const shown = numbers.slice(0, 4);
  const rest = numbers.length - shown.length;
  const body = shown.join(", ");
  return rest > 0 ? `${body} и ещё ${rest}` : body;
}

const SEVERITY_RANK: Record<RiskRemark["severity"], number> = { high: 0, medium: 1, low: 2 };

/** Screen order: high risks first, general clauses without a sanction hidden. */
export function remarksForScreen(remarks: RiskRemark[]): RiskRemark[] {
  return remarks
    .filter((remark) => !isGeneralClauseWithoutSanction(`${remark.text}\n${remark.sourceExcerpt}`))
    .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
}
