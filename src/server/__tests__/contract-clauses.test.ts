import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { analysisFromDocx, contractConditionLines, parseDocxBuffer, parseDocxNumberedParagraphs } from "@/server/docx-parse";
import { formatRiskClauseLabel, isGeneralClauseWithoutSanction } from "@/lib/contract-remarks";
import { ensureReady, readAppData } from "@/server/db";
import { createDocument, createManualProcurement } from "@/server/repo";
import { runReanalyzePipeline } from "@/server/jobs";
import { saveUpload } from "@/server/uploads";
import "./setup";
import {
  assembleContractClauses,
  isProgramContractText,
  isTableOfContentsLine,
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

  it("restores Word autonumbers, quotes the whole clause, and keeps high risks after grouping", async () => {
    const penaltyParent = "Подрядчик уплачивает пеню в случаях:";
    const penaltyChild = "в размере 0,4% от цены договора за каждый день просрочки.";
    const penaltyTail = "- подлежащего зачету авансового платежа,";
    const penaltySecond = "За просрочку заказчик уплачивает пеню 0,2% от цены за каждый день.";
    const refusal = "Заказчик вправе отказаться от договора в одностороннем порядке.";
    const warranty = "Гарантийные обязательства сохраняются на весь срок.";
    const jurisdiction = "Споры рассматриваются в арбитражном суде по месту нахождения заказчика.";
    const numbered = (text: string, ilvl: number) => {
      const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
      return `<w:p><w:pPr><w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t xml:space="preserve">${escaped}</w:t></w:r></w:p>`;
    };
    const plain = (text: string) => {
      const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
      return `<w:p><w:r><w:t xml:space="preserve">${escaped}</w:t></w:r></w:p>`;
    };
    const toc = `<w:p><w:pPr><w:pStyle w:val="TOC1"/></w:pPr><w:hyperlink w:anchor="_Toc20"><w:r><w:t>20.ГАРАНТИЙНЫЙ СРОК</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>40</w:t></w:r></w:hyperlink></w:p>`;
    const body = [
      toc,
      numbered("ОТВЕТСТВЕННОСТЬ СТОРОН", 0),
      numbered(penaltyParent, 1),
      numbered(penaltyChild, 2),
      plain(penaltyTail),
      numbered(penaltySecond, 1),
      ...Array.from({ length: 7 }, () => numbered(refusal, 1)),
      numbered("ГАРАНТИЙНЫЙ СРОК", 0),
      ...Array.from({ length: 30 }, () => numbered(warranty, 1)),
      numbered("ПОДСУДНОСТЬ", 0),
      numbered(jurisdiction, 1),
    ].join("");
    const numbering = `<?xml version="1.0" encoding="UTF-8"?>
      <w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:abstractNum w:abstractNumId="0">
          <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>
          <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2."/></w:lvl>
          <w:lvl w:ilvl="2"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2.%3."/></w:lvl>
        </w:abstractNum>
        <w:num w:numId="1"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="12"/></w:lvlOverride></w:num>
      </w:numbering>`;
    const zip = new JSZip();
    zip.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`);
    zip.file("word/numbering.xml", numbering);
    const rows = await parseDocxNumberedParagraphs(Buffer.from(await zip.generateAsync({ type: "nodebuffer" })));
    expect(rows?.find((row) => row.text === penaltyChild)?.clause).toBe("12.1.1");
    expect(rows?.find((row) => row.text === penaltyChild)?.section).toBe("ОТВЕТСТВЕННОСТЬ СТОРОН");
    expect(rows?.some((row) => row.toc && row.text.includes("ГАРАНТИЙНЫЙ СРОК"))).toBe(true);
    const review = parseContractParagraphs(assembleContractClauses(rows ?? []));
    const penalty = review.remarks.find((remark) => remark.text.startsWith("Штраф или пеня"));
    const advance = review.remarks.find((remark) => remark.text === "Аванс");
    const refusalRemark = review.remarks.find((remark) => /односторонн/i.test(remark.text));
    const warrantyRemark = review.remarks.filter((remark) => remark.text.startsWith("Гарантийные"));
    const court = review.remarks.find((remark) => remark.text.startsWith("Подсудность"));
    expect(review.remarks).toHaveLength(5);
    expect(review.remarks.map((remark) => remark.severity)).toEqual(["high", "high", "medium", "medium", "low"]);
    expect(penalty?.clause).toBe("12.1.1 · ОТВЕТСТВЕННОСТЬ СТОРОН; 12.2 · ОТВЕТСТВЕННОСТЬ СТОРОН");
    expect(penalty?.sourceExcerpt).toContain("0,4%");
    expect(penalty?.sourceExcerpt).toContain(penaltyParent);
    expect(penalty?.clause).toContain("12.2 · ОТВЕТСТВЕННОСТЬ СТОРОН");
    expect(penalty?.sourceExcerpt).toContain("подлежащего зачету авансового платежа");
    expect(penalty?.sourceExcerpt.startsWith("-")).toBe(false);
    expect(advance?.sourceExcerpt).toContain(penaltyParent);
    expect(advance?.sourceExcerpt.startsWith("-")).toBe(false);
    expect(refusalRemark?.clause?.split("; ")).toHaveLength(7);
    expect(refusalRemark?.severity).toBe("high");
    expect(warrantyRemark).toHaveLength(1);
    expect(warrantyRemark[0]?.clause).toContain("13.1 · ГАРАНТИЙНЫЙ СРОК");
    expect(warrantyRemark[0]?.clause).toContain("13.30 · ГАРАНТИЙНЫЙ СРОК");
    expect(warrantyRemark[0]?.sourceExcerpt.endsWith(".")).toBe(true);
    expect(warrantyRemark[0]?.sourceExcerpt.length).toBeLessThanOrEqual(900);
    expect(court?.clause).toBe("14.1 · ПОДСУДНОСТЬ");
    expect(review.remarks.some((remark) => /СРОК40|20\.ГАРАНТИЙНЫЙ|_Toc/.test(remark.sourceExcerpt))).toBe(false);
    expect(review.remarks.some((remark) => remark.sourceExcerpt.trim() === penaltyTail)).toBe(false);
  });

  it("keeps a number on an empty paragraph, skips lawyer comments, and quotes the matching clause", async () => {
    const rates = [
      "Подрядчик нарушил сроки Работ, Демонтажных работ",
      "0,1% за каждый день просрочки, если просрочка менее 15 к.д.;",
      "0,2% за каждый день просрочки, если просрочка от 15 до 30 к.д.;",
      "0,4% за каждый день просрочки, если просрочка 30 и более к.д.",
      "Данное положение не признается отказом от договора.",
      "Базис расчета неустойки:",
    ];
    const tail = "- подлежащего зачету авансового платежа,";
    const suspension = "Заказчик вправе приостановить работы в одностороннем порядке.";
    const refusalSentence = "Заказчик вправе отказаться от договора в одностороннем порядке при существенном нарушении.";
    const longRefusal = `${refusalSentence} ${"Дальнейшие условия отказа повторяются и не меняют смысл этого пункта. ".repeat(18)}`;
    const shortRefusal = "Заказчик вправе отказаться от договора в одностороннем порядке при просрочке.";
    const paragraph = (text: string, options?: { ilvl?: number; style?: string }) => {
      const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
      const style = options?.style ? `<w:pStyle w:val="${options.style}"/>` : "";
      const num = options?.ilvl == null ? "" : `<w:numPr><w:ilvl w:val="${options.ilvl}"/><w:numId w:val="40"/></w:numPr>`;
      const props = style || num ? `<w:pPr>${style}${num}</w:pPr>` : "";
      const run = text ? `<w:r><w:t xml:space="preserve">${escaped}</w:t></w:r>` : "";
      return `<w:p>${props}${run}</w:p>`;
    };
    const body = [
      paragraph("ОТВЕТСТВЕННОСТЬ СТОРОН", { ilvl: 0, style: "1" }),
      paragraph("", { style: "SL0CommentSimplawyer" }),
      paragraph("Нарушение", { style: "SL0CommentSimplawyer" }),
      paragraph("Неустойка", { style: "SL0CommentSimplawyer" }),
      paragraph("", { ilvl: 1 }),
      ...rates.map((line) => paragraph(line, { style: "SL0TextSimplawyer" })),
      paragraph("Сумма к оплате уменьшается на величину:", { ilvl: 1 }),
      paragraph(tail),
      paragraph("ОПЛАТА", { ilvl: 0, style: "1" }),
      paragraph("Оплата производится в течение 15 рабочих дней после приёмки."),
      paragraph("РАСТОРЖЕНИЕ", { ilvl: 0, style: "1" }),
      paragraph(suspension, { ilvl: 1 }),
      paragraph(longRefusal, { ilvl: 1 }),
      paragraph(shortRefusal, { ilvl: 1 }),
    ].join("");
    const numbering = `<?xml version="1.0" encoding="UTF-8"?>
      <w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:abstractNum w:abstractNumId="10">
          <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>
          <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2."/></w:lvl>
        </w:abstractNum>
        <w:num w:numId="40"><w:abstractNumId w:val="10"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="21"/></w:lvlOverride></w:num>
      </w:numbering>`;
    const zip = new JSZip();
    zip.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`);
    zip.file("word/numbering.xml", numbering);
    const rows = await parseDocxNumberedParagraphs(Buffer.from(await zip.generateAsync({ type: "nodebuffer" })));
    expect(rows?.find((row) => row.clause === "21.1" && row.text === "")).toBeTruthy();
    expect(rows?.filter((row) => row.comment).map((row) => row.text)).toEqual(["Нарушение", "Неустойка"]);
    const review = parseContractParagraphs(assembleContractClauses(rows ?? []));
    const penalty = review.remarks.find((remark) => remark.text.startsWith("Штраф или пеня"));
    const advance = review.remarks.find((remark) => remark.text === "Аванс");
    const refusal = review.remarks.find((remark) => remark.text.startsWith("Право одностороннего"));
    const payment = review.remarks.find((remark) => remark.text.startsWith("Срок и порядок оплаты"));
    expect(penalty?.clause).toBe("21.1 · ОТВЕТСТВЕННОСТЬ СТОРОН");
    expect(penalty?.sourceExcerpt.startsWith("Подрядчик нарушил сроки Работ")).toBe(true);
    expect(penalty?.sourceExcerpt).toContain("0,1%");
    expect(penalty?.sourceExcerpt).toContain("0,2%");
    expect(penalty?.sourceExcerpt).toContain("0,4%");
    expect(penalty?.sourceExcerpt).not.toMatch(/Нарушение|Неустойка/);
    expect(advance?.clause).toBe("21.2 · ОТВЕТСТВЕННОСТЬ СТОРОН");
    expect(advance?.sourceExcerpt.startsWith("Сумма к оплате")).toBe(true);
    expect(advance?.sourceExcerpt).toContain("подлежащего зачету авансового платежа");
    expect(advance?.sourceExcerpt.startsWith("-")).toBe(false);
    expect(payment?.clause).toBe("ОПЛАТА");
    expect(refusal?.clause).toContain("23.2 · РАСТОРЖЕНИЕ");
    expect(refusal?.clause).toContain("23.3 · РАСТОРЖЕНИЕ");
    expect(refusal?.clause).not.toMatch(/23\.1\b/);
    expect(refusal?.sourceExcerpt.startsWith(refusalSentence)).toBe(true);
    expect(refusal?.sourceExcerpt.endsWith(".…")).toBe(true);
    expect(refusal?.sourceExcerpt).not.toContain("приостановить");
    expect(refusal?.sourceExcerpt.length).toBeLessThanOrEqual(901);
    expect(review.remarks.some((remark) => remark.sourceExcerpt.trim() === tail || remark.sourceExcerpt.trim() === "Нарушение" || remark.sourceExcerpt.trim() === "Неустойка")).toBe(false);
  });

  it("keeps a same-level numbered clause separate and does not match a penalty across a sentence", () => {
    const clauses = assembleContractClauses([
      { text: "Подрядчик уплачивает пеню 0,1% за каждый день.", clause: "21.1", ilvl: 1 },
      { text: "в случае просрочки заказчик отдельно уплачивает пеню 0,2% за каждый день.", clause: "21.2", ilvl: 1 },
      { text: "- подлежащего зачету авансового платежа,", ilvl: null },
      { text: "А) Заказчик вправе отказаться от договора в одностороннем порядке.", clause: "21.3", ilvl: 1 },
    ]);
    const review = parseContractParagraphs(clauses);
    const penalty = review.remarks.find((remark) => remark.text.startsWith("Штраф или пеня"));
    const advance = review.remarks.find((remark) => remark.text === "Аванс");
    const refusal = review.remarks.find((remark) => remark.text.startsWith("Право одностороннего"));
    expect(penalty?.clause).toContain("21.1");
    expect(penalty?.clause).toContain("21.2");
    expect(penalty?.sourceExcerpt).toBe("Подрядчик уплачивает пеню 0,1% за каждый день.");
    expect(advance?.sourceExcerpt.startsWith("в случае просрочки")).toBe(true);
    expect(advance?.sourceExcerpt).toContain("подлежащего зачету авансового платежа");
    expect(refusal?.clause).toBe("21.3");
    expect(refusal?.sourceExcerpt.startsWith("А)")).toBe(true);
    const split = parseContractParagraphs(assembleContractClauses([
      { text: "Договор предусматривает штраф за брак. Оплата производится за каждый день работы бригады на объекте.", clause: "4.1", ilvl: 1 },
    ]));
    expect(split.remarks.some((remark) => remark.text.startsWith("Штраф или пеня"))).toBe(false);
    const choice = parseContractParagraphs([
      { text: "Оплата производится в течение 15 рабочих дней после приёмки.", clause: "6.1" },
      { text: "Оплата производится в течение 10 рабочих дней. [10 рабочих дней / 30 календарных дней]", clause: "6.2" },
    ]);
    const payment = choice.remarks.find((remark) => remark.text.startsWith("Срок и порядок оплаты"));
    expect(payment?.text).toMatch(/Нужно выбрать/);
    expect(payment?.sourceExcerpt).toContain("[10 рабочих дней");
    expect(payment?.clause).toContain("6.1");
    expect(payment?.clause).toContain("6.2");
  });

  it("reads numbering from the paragraph style and keeps a linked sentence", async () => {
    const sentence = "Подрядчик уплачивает пеню 0,1% за каждый день просрочки.";
    const document = `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
        <w:p><w:pPr><w:pStyle w:val="Clause"/></w:pPr>
          <w:r><w:t>${sentence}</w:t></w:r>
          <w:hyperlink w:anchor="_Toc99"><w:r><w:t> см. раздел</w:t></w:r></w:hyperlink>
        </w:p>
      </w:body></w:document>`;
    const numbering = `<?xml version="1.0" encoding="UTF-8"?>
      <w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:abstractNum w:abstractNumId="0">
          <w:lvl w:ilvl="0"><w:start w:val="1"/><w:lvlText w:val="%1."/></w:lvl>
          <w:lvl w:ilvl="1"><w:start w:val="1"/><w:lvlText w:val="%1.%2."/></w:lvl>
        </w:abstractNum>
        <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
      </w:numbering>`;
    const styles = `<?xml version="1.0" encoding="UTF-8"?>
      <w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:style w:type="paragraph" w:styleId="Clause"><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr></w:pPr></w:style>
      </w:styles>`;
    const zip = new JSZip();
    zip.file("word/document.xml", document);
    zip.file("word/numbering.xml", numbering);
    zip.file("word/styles.xml", styles);
    const rows = await parseDocxNumberedParagraphs(Buffer.from(await zip.generateAsync({ type: "nodebuffer" })));
    expect(rows?.[0]?.toc).toBe(false);
    expect(rows?.[0]?.clause).toBe("1.1");
    const review = parseContractParagraphs(assembleContractClauses(rows ?? []));
    expect(review.remarks.find((remark) => remark.text.startsWith("Штраф или пеня"))?.sourceExcerpt).toContain(sentence);
  });

  it("keeps a penalty sentence that ends with a tab and a year", async () => {
    const sentence = "Подрядчик уплачивает пеню 0,1% за каждый день.";
    const document = `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
        <w:p><w:r><w:t xml:space="preserve">${sentence}</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>2024</w:t></w:r></w:p>
      </w:body></w:document>`;
    const zip = new JSZip();
    zip.file("word/document.xml", document);
    const rows = await parseDocxNumberedParagraphs(Buffer.from(await zip.generateAsync({ type: "nodebuffer" })));
    expect(rows?.[0]?.toc).toBe(false);
    const review = parseContractParagraphs(assembleContractClauses(rows ?? []));
    expect(review.remarks.find((remark) => remark.text.startsWith("Штраф или пеня"))?.sourceExcerpt).toContain("0,1%");
  });

  it("writes a contract note from body clauses and leaves the contents out", async () => {
    const paragraph = (text: string, options?: { ilvl?: number; style?: string }) => {
      const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
      const style = options?.style ? `<w:pStyle w:val="${options.style}"/>` : "";
      const num = options?.ilvl == null ? "" : `<w:numPr><w:ilvl w:val="${options.ilvl}"/><w:numId w:val="1"/></w:numPr>`;
      const props = style || num ? `<w:pPr>${style}${num}</w:pPr>` : "";
      const run = text ? `<w:r><w:t xml:space="preserve">${escaped}</w:t></w:r>` : "";
      return `<w:p>${props}${run}</w:p>`;
    };
    const toc = `<w:p><w:pPr><w:pStyle w:val="TOC1"/></w:pPr><w:r><w:t>2.СРОКИ</w:t></w:r><w:r><w:t>2</w:t></w:r></w:p>`;
    const body = [
      toc,
      paragraph("СРОКИ ВЫПОЛНЕНИЯ", { ilvl: 0 }),
      paragraph("Срок выполнения работ составляет 12 месяцев с даты начала.", { ilvl: 1 }),
      paragraph("ЦЕНА", { ilvl: 0 }),
      paragraph("Цена договора составляет 100 руб.", { ilvl: 1 }),
      paragraph("РАСЧЕТЫ", { ilvl: 0 }),
      paragraph("Оплата производится в течение 15 рабочих дней после приёмки.", { ilvl: 1 }),
      paragraph("ОТВЕТСТВЕННОСТЬ СТОРОН", { ilvl: 0 }),
      paragraph("", { ilvl: 1 }),
      paragraph("Подрядчик уплачивает пеню 0,1% за каждый день просрочки."),
      paragraph("ПОДСУДНОСТЬ", { ilvl: 0 }),
      paragraph("Споры рассматриваются в арбитражном суде по месту нахождения заказчика.", { ilvl: 1 }),
    ].join("");
    const numbering = `<?xml version="1.0" encoding="UTF-8"?>
      <w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:abstractNum w:abstractNumId="0">
          <w:lvl w:ilvl="0"><w:start w:val="1"/><w:lvlText w:val="%1."/></w:lvl>
          <w:lvl w:ilvl="1"><w:start w:val="1"/><w:lvlText w:val="%1.%2."/></w:lvl>
        </w:abstractNum>
        <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
      </w:numbering>`;
    const zip = new JSZip();
    zip.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`);
    zip.file("word/numbering.xml", numbering);
    const bytes = Buffer.from(await zip.generateAsync({ type: "nodebuffer" }));
    const parsed = await parseDocxBuffer(bytes);
    const numbered = await parseDocxNumberedParagraphs(bytes);
    const analysis = analysisFromDocx("Проект договора.docx", parsed!, numbered);
    expect(analysis.analyticalNote.startsWith("Договор: ")).toBe(true);
    expect(analysis.analyticalNote).toMatch(/найдено \d+ существенных условий/);
    expect(analysis.analyticalNote).toContain("п. 1.1: Срок выполнения работ составляет 12 месяцев с даты начала.");
    expect(analysis.analyticalNote).toContain("0,1% за каждый день");
    expect(analysis.analyticalNote).toContain("арбитражном суде");
    expect(analysis.analyticalNote).not.toMatch(/СРОКИ2|2\.СРОКИ/);
    expect(analysis.analyticalNote).toMatch(/Проверьте цитаты/);
    expect(analysis.status).toBe("gotovo");
    expect(analysis.citations.some((citation) => citation.text.startsWith("п. 1.1:"))).toBe(true);
    expect(analysis.citations.some((citation) => /СРОКИ2|2\.СРОКИ/.test(citation.text))).toBe(false);
    const lines = analysis.analyticalNote.split("\n").filter((line) => line.startsWith("п. "));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThanOrEqual(10);
  });

  it("hides a general ecology clause and keeps the clause label to four numbers", () => {
    const review = parseContractParagraphs([
      { text: "Подрядчик несет ответственность за охрану окружающей среды на объекте.", clause: "8.1", section: "ОХРАНА" },
      { text: "За просрочку подрядчик уплачивает пеню 0,1% от цены договора за каждый день.", clause: "21.1" },
    ]);
    expect(review.remarks.some((remark) => /окружающ/.test(remark.sourceExcerpt))).toBe(false);
    expect(review.remarks.some((remark) => /пеню/.test(remark.sourceExcerpt))).toBe(true);
    const payment = parseContractParagraphs([
      { text: "Оплата производится в течение 15 рабочих дней за поставленные материально-технические ресурсы.", clause: "6.2" },
    ]);
    expect(payment.remarks.some((remark) => remark.text.startsWith("Срок и порядок оплаты"))).toBe(true);
    expect(isGeneralClauseWithoutSanction("Порядок оплаты за материально-технические ресурсы согласуется отдельно.")).toBe(false);
    expect(isGeneralClauseWithoutSanction("Цена работ включает охрану окружающей среды на площадке.")).toBe(false);
    expect(isGeneralClauseWithoutSanction("Аванс перечисляется на охрану труда до начала работ.")).toBe(false);
    expect(isGeneralClauseWithoutSanction("Срок поставки материально-технических ресурсов составляет 10 дней.")).toBe(false);
    const kept = parseContractParagraphs([
      { text: "Порядок оплаты за материально-технические ресурсы согласуется отдельно.", clause: "6.3" },
      { text: "Аванс перечисляется на охрану труда до начала работ.", clause: "7.1" },
    ]);
    expect(kept.remarks.map((remark) => remark.clause).sort()).toEqual(["6.3", "7.1"]);
    const lines = contractConditionLines([
      { index: 1, text: "Срок действия договора — 24 мес. с даты подписания.", clause: "2.1", ilvl: 1, section: "СРОКИ", toc: false, comment: false },
      { index: 2, text: "Срок выполнения работ составляет 12 мес. с даты начала и до полного окончания.", clause: "3.1", ilvl: 1, section: "СРОКИ", toc: false, comment: false },
    ]);
    expect(lines.map((item) => item.line).join("\n")).toMatch(/п\. 3\.1:.*окончания/);
    expect(contractConditionLines([
      { index: 3, text: "Срок выполнения работ — один год. Затем начинается гарантийный период на объекте.", clause: "3.2", ilvl: 1, section: "СРОКИ", toc: false, comment: false },
    ])[0]?.sentence).toBe("Срок выполнения работ — один год.");
    expect(contractConditionLines([
      { index: 4, text: "Цена договора составляет 12 млн. рублей без НДС.", clause: "4.1", ilvl: 1, section: "ЦЕНА", toc: false, comment: false },
    ])[0]?.sentence).toBe("Цена договора составляет 12 млн. рублей без НДС.");
    expect(contractConditionLines([
      { index: 5, text: "Срок выполнения работ составляет 30 сут. с даты начала.", clause: "3.4", ilvl: 1, section: "СРОКИ", toc: false, comment: false },
    ])[0]?.sentence).toContain("даты начала");
    const label = formatRiskClauseLabel(["4.1", "4.2", "10.1", "11.3.1", "14.8", "24.16"].map((number) => `${number} · РАЗДЕЛ`).join("; "));
    expect(label).toBe("4.1, 4.2, 10.1, 11.3.1 и ещё 2");
    expect(label.split(" и ещё ")[0].match(/\d+(?:\.\d+)*/g)?.length).toBe(4);
  });

  it("replaces a saved contents note when the contract is read again", async () => {
    ensureReady();
    const paragraph = (text: string, ilvl?: number) => {
      const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
      const num = ilvl == null ? "" : `<w:pPr><w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="1"/></w:numPr></w:pPr>`;
      return `<w:p>${num}<w:r><w:t xml:space="preserve">${escaped}</w:t></w:r></w:p>`;
    };
    const toc = `<w:p><w:pPr><w:pStyle w:val="TOC1"/></w:pPr><w:r><w:t>2.СРОКИ2 3.ЦЕНА2 4.ПОРЯДОК РАСЧЕТОВ5</w:t></w:r></w:p>`;
    const body = [
      toc,
      paragraph("СРОКИ ВЫПОЛНЕНИЯ", 0),
      paragraph("Срок выполнения работ составляет 12 месяцев с даты начала.", 1),
      paragraph("ЦЕНА", 0),
      paragraph("Цена договора составляет 12 млн. рублей без НДС.", 1),
    ].join("");
    const numbering = `<?xml version="1.0" encoding="UTF-8"?>
      <w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:abstractNum w:abstractNumId="0">
          <w:lvl w:ilvl="0"><w:start w:val="1"/><w:lvlText w:val="%1."/></w:lvl>
          <w:lvl w:ilvl="1"><w:start w:val="1"/><w:lvlText w:val="%1.%2."/></w:lvl>
        </w:abstractNum>
        <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
      </w:numbering>`;
    const zip = new JSZip();
    zip.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`);
    zip.file("word/numbering.xml", numbering);
    const bytes = Buffer.from(await zip.generateAsync({ type: "nodebuffer" }));
    const stored = await saveUpload("refresh-note", "scan.docx", bytes);
    const { id: procurementId } = createManualProcurement("u-tender", { title: "Пульпопровод", region: "ЯНАО" });
    const orgId = readAppData().users.find((user) => user.id === "u-tender")!.orgId;
    const { documentId } = createDocument("u-tender", {
      orgId,
      procurementId,
      title: "Проект договора ТОФ-ЭПВГ",
      fileName: "scan.docx",
      fileType: "docx",
      category: "contract",
      storedPath: stored.storedPath,
    });
    const { mutateAppData } = await import("@/server/db");
    mutateAppData((data) => {
      const document = data.documents.find((item) => item.id === documentId)!;
      document.analyticalNote = "Разбор DOCX: 1101 абз.\nСроки и условия: 2. СРОКИ2 3. ЦЕНА2. 4. ПОРЯДОК РАСЧЕТОВ5";
      document.status = "trebuet_proverki";
      return data;
    });
    await runReanalyzePipeline("u-tender", documentId, { useLlm: false });
    const document = readAppData().documents.find((item) => item.id === documentId)!;
    expect(document.analyticalNote.startsWith("Договор:")).toBe(true);
    expect(document.analyticalNote).toMatch(/найдено \d+ существенных условий/);
    expect(document.analyticalNote).toContain("12 млн. рублей без НДС");
    expect(document.analyticalNote).not.toMatch(/СРОКИ2|ПОРЯДОК РАСЧЕТОВ5/);
    expect(document.status).toBe("gotovo");
    expect(document.versions.at(-1)?.note).toBe("Повторный разбор договора");
    expect(isTableOfContentsLine("2.СРОКИ2 3.ЦЕНА2 4.ПОРЯДОК РАСЧЕТОВ5")).toBe(true);
    expect(isTableOfContentsLine("Согласно разделам 2.СРОКИ2 и 3.ЦЕНА2 срок выполнения работ составляет 12 месяцев.")).toBe(false);
  });
});
