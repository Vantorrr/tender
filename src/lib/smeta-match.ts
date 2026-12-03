import { isApprovalBanner } from "@/lib/estimate-noise";

export type SmetaQtyRow = { code: string; quantity: number; name?: string };

/** Rate code without the estimate-number prefix the import adds for display. */
export function canonicalRateCode(code: string): string {
  const trimmed = code.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  const parts = trimmed.split(/\s*·\s*/u).map((part) => part.trim()).filter(Boolean);
  return (parts.at(-1) ?? "").replace(/\s+/g, "").toLocaleLowerCase("ru-RU");
}

function closeQuantity(left: number, right: number): boolean {
  return Number.isFinite(left) && Number.isFinite(right) && Math.abs(left - right) <= 0.001;
}

/**
 * Compare an imported sheet with the calculation it was exported from.
 * A header stamp is not a position. The same rate code matches with or without
 * the estimate number, and quantities match within a thousandth.
 */
export function smetaDiscrepancies(
  mapped: SmetaQtyRow[],
  ours: SmetaQtyRow[],
): { code: string; ours: number; theirs: number }[] {
  const pool = ours
    .filter((row) => !isApprovalBanner(row.name ?? "", row.code))
    .map((row) => ({ ...row, used: false }));
  const found: { code: string; ours: number; theirs: number }[] = [];
  for (const row of mapped) {
    if (isApprovalBanner(row.name ?? "", row.code)) continue;
    const key = canonicalRateCode(row.code);
    if (!key || key === "code" || key === "код") continue;
    const same = pool.find((item) => !item.used && canonicalRateCode(item.code) === key && closeQuantity(item.quantity, row.quantity));
    const hit = same ?? pool.find((item) => !item.used && canonicalRateCode(item.code) === key);
    if (!hit) {
      found.push({ code: row.code, ours: 0, theirs: row.quantity });
      continue;
    }
    hit.used = true;
    if (!closeQuantity(hit.quantity, row.quantity)) {
      found.push({ code: row.code, ours: hit.quantity, theirs: row.quantity });
    }
  }
  return found;
}
