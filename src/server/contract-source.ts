import ExcelJS from "exceljs";
import type { DocumentItem } from "@/lib/types";
import { parseDocxBuffer, parseDocxNumberedParagraphs } from "@/server/docx-parse";
import {
  assembleContractClauses,
  contractParagraphs,
  type ContractParagraph,
} from "@/server/contract-risk";
import { readUpload } from "@/server/uploads";

const CONTRACT_HEAD = /^(?:проект\s+)?(?:договор|контракт)(?:а|у|ом|е|ы|ов|ам|ами|ах)?(?![а-яё])/iu;

/** The file or title itself is the contract, not a passing mention such as «к договору» or «договорная цена». */
function contractHeading(value: string): boolean {
  const bare = value
    .replace(/\.[a-z0-9]{1,5}$/iu, "")
    .replace(/^[«"(\s]+/u, "")
    .replace(/^(?:№\s*)?(?:\d{1,4}(?:[./-]\d{1,4})*[\s.)-]*)+/u, "")
    .trim();
  return CONTRACT_HEAD.test(bare);
}

/** A contract file, or a document the user explicitly picked. Appendices stay out unless they are marked as the contract. */
export function isContractDocument(document: { category?: string; fileName?: string; title?: string }): boolean {
  if (document.category === "contract") return true;
  return contractHeading(document.title ?? "") || contractHeading(document.fileName ?? "");
}

export function selectContractDocuments<T extends { id: string; category?: string; fileName?: string; title?: string }>(
  documents: T[],
  documentIds?: string[],
): T[] {
  if (documentIds?.length) {
    const wanted = new Set(documentIds);
    return documents.filter((document) => wanted.has(document.id));
  }
  return documents.filter((document) => isContractDocument(document));
}

function cellText(value: ExcelJS.CellValue): string {
  if (value == null) return "";
  if (typeof value === "string" || typeof value === "number") return String(value).trim();
  if (value instanceof Date) return "";
  if (typeof value === "object" && "richText" in value && Array.isArray(value.richText)) {
    return value.richText.map((part) => part.text ?? "").join("").trim();
  }
  if (typeof value === "object" && "text" in value && typeof value.text === "string") return value.text.trim();
  if (typeof value === "object" && "result" in value) return cellText(value.result as ExcelJS.CellValue);
  return "";
}

async function paragraphsFromXlsx(buf: Buffer): Promise<string[]> {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(buf as unknown as ExcelJS.Buffer);
  const lines: string[] = [];
  for (const sheet of book.worksheets.slice(0, 6)) {
    sheet.eachRow((row) => {
      if (lines.length >= 400) return;
      const cells: string[] = [];
      row.eachCell((cell) => {
        const text = cellText(cell.value);
        if (text) cells.push(text);
      });
      const line = cells.join(" ").replace(/\s+/g, " ").trim();
      if (line.length >= 12) lines.push(line);
    });
  }
  return lines;
}

/** Paragraphs of the stored file. The analytical note is not a source. */
export async function paragraphsFromDocument(document: Pick<DocumentItem, "fileName" | "storedPath">): Promise<ContractParagraph[]> {
  if (!document.storedPath) return [];
  const bytes = readUpload(document.storedPath);
  if (!bytes) return [];
  const name = document.fileName.toLowerCase();
  if (name.endsWith(".docx")) {
    const numbered = await parseDocxNumberedParagraphs(bytes);
    if (numbered) return assembleContractClauses(numbered);
    const parsed = await parseDocxBuffer(bytes);
    return contractParagraphs((parsed?.paragraphs ?? []).map((paragraph) => paragraph.text).join("\n"));
  }
  if (name.endsWith(".xlsx") || name.endsWith(".xlsm")) {
    return contractParagraphs((await paragraphsFromXlsx(bytes)).join("\n"));
  }
  return [];
}
