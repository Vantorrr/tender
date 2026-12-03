import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { parseDocxBuffer } from "@/server/docx-parse";
import {
  isProgramContractText,
  parseContractParagraphs,
  contractParagraphs,
} from "@/server/contract-risk";
import { isContractDocument } from "@/server/contract-source";

const CLAUSES = [
  "5.1. За просрочку подрядчик уплачивает пеню 0,1% от цены договора за каждый день, то есть в сутки.",
  "6.2. Оплата производится в течение 15 рабочих дней после приёмки. [10 рабочих дней / 30 календарных дней — выбирает Заказчик]",
  "7.1. Аванс составляет 30% от цены договора.",
  "8.1. Заказчик вправе отказаться от договора в одностороннем порядке.",
  "9.1. Стороны несут ответственность за неисполнение обязательств.",
  "10.1. Гарантийные обязательства действуют 36 месяцев.",
  "11.2. Споры рассматриваются в арбитражном суде по месту нахождения заказчика.",
  "Проверьте цитаты и формулировки вручную перед решением. Это не юридическая экспертиза.",
  "Снегоборьба",
];

async function contractDocx(paragraphs: string[]): Promise<Buffer> {
  const body = paragraphs.map((paragraph) => {
    const escaped = paragraph.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    return `<w:p><w:r><w:t xml:space="preserve">${escaped}</w:t></w:r></w:p>`;
  }).join("");
  const zip = new JSZip();
  zip.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`);
  return Buffer.from(await zip.generateAsync({ type: "nodebuffer" }));
}

describe("contract clauses from the source document", () => {
  it("quotes whole numbered paragraphs and marks a bracket choice", async () => {
    const parsed = await parseDocxBuffer(await contractDocx(CLAUSES));
    const paragraphs = contractParagraphs((parsed?.paragraphs ?? []).map((paragraph) => paragraph.text).join("\n"));
    const review = parseContractParagraphs(paragraphs);
    const byClause = new Map(review.remarks.map((remark) => [remark.clause, remark]));
    expect(byClause.get("5.1")?.text).toMatch(/ставкой в сутки/);
    expect(byClause.get("5.1")?.sourceExcerpt).toBe(CLAUSES[0]);
    expect(byClause.get("5.1")?.severity).toBe("high");
    expect(byClause.get("6.2")?.text).toMatch(/Нужно выбрать/);
    expect(byClause.get("6.2")?.sourceExcerpt).toBe(CLAUSES[1]);
    expect(byClause.get("7.1")?.text).toMatch(/Аванс/);
    expect(byClause.get("8.1")?.text).toMatch(/односторонн/i);
    expect(byClause.get("9.1")?.text).toMatch(/Ответственность/);
    expect(byClause.get("10.1")?.text).toMatch(/Гарантийные/);
    expect(byClause.get("11.2")?.text).toMatch(/Подсудность/);
    expect(review.remarks.some((remark) => /Проверьте цитаты|Снегоборьба/.test(remark.sourceExcerpt))).toBe(false);
    expect(review.remarks.every((remark) => remark.sourceExcerpt === CLAUSES.find((line) => line.startsWith(`${remark.clause}.`) || line.startsWith(`${remark.clause} `)))).toBe(true);
    expect(isProgramContractText(CLAUSES[7])).toBe(true);
  });

  it("picks a contract by category or by the project-contract name, not by an appendix title", () => {
    expect(isContractDocument({ category: "contract", fileName: "Приложение 4.xlsx", title: "Снегоборьба" })).toBe(true);
    expect(isContractDocument({ fileName: "Проект договора ТОФ-ЭПВГ.docx", title: "Проект договора" })).toBe(true);
    expect(isContractDocument({ fileName: "Договор.docx", title: "Договор" })).toBe(true);
    expect(isContractDocument({ fileName: "Контракт.pdf", title: "Контракт" })).toBe(true);
    expect(isContractDocument({ fileName: "1.2 Проект договора.docx", title: "1.2 Проект договора" })).toBe(true);
    expect(isContractDocument({ fileName: "№5 Договор.docx", title: "№5 Договор" })).toBe(true);
    expect(isContractDocument({ fileName: "01.12.2024 Договор.docx", title: "01.12.2024 Договор" })).toBe(true);
    expect(isContractDocument({ category: "estimate", fileName: "Приложение 4.xlsx", title: "Снегоборьба" })).toBe(false);
    expect(isContractDocument({ fileName: "Приложение 2 к договору.xlsx", title: "к договору" })).toBe(false);
    expect(isContractDocument({ fileName: "смета.xlsx", title: "договорная цена" })).toBe(false);
    expect(isContractDocument({ fileName: "извещение.pdf", title: "Извещение" })).toBe(false);
  });
});
