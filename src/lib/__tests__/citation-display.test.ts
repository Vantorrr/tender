import { describe, expect, it } from "vitest";
import { citationTextForDisplay, nmckFromCitations, readableCitations, regionFromCitations, submissionDeadlineFromCitations, submissionDeadlineHasPassed, withDocumentSubmissionDeadline } from "@/lib/citation-display";
import type { Citation } from "@/lib/types";

const citation = (text: string, confidence: Citation["confidence"] = "confirmed"): Citation => ({
  id: text.slice(0, 12), text, page: 1, sourceFile: "Приглашение.docx", confidence,
});

describe("readable source citations", () => {
  it("hides empty placeholders and keeps a real region from a mixed field", () => {
    expect(citationTextForDisplay(citation("зона: нет данных", "unconfirmed"))).toBeNull();
    expect(citationTextForDisplay(citation("Срок подачи предложения", "heuristic"))).toBeNull();
    const mixed = citation("Регион в смете: Ямало-Ненецкий автономный округ; зона сметного района: не указана в файле", "unconfirmed");
    expect(citationTextForDisplay(mixed)).toBe("Регион в смете: Ямало-Ненецкий автономный округ");
    expect(regionFromCitations([mixed])).toBe("Ямало-Ненецкий автономный округ");
  });

  it("extracts the submission deadline only from a submission clause", () => {
    const citations = [
      citation("Срок выполнения работ до 31.03.2027", "heuristic"),
      citation("Срок подачи предложения 20.11.2026 в 14:30", "heuristic"),
    ];
    expect(submissionDeadlineFromCitations(citations)).toBe("20.11.2026, 14:30");
    expect(submissionDeadlineFromCitations([citation("Срок подачи предложения")])).toBeNull();
  });

  it("extracts deadline and time when the notice puts the time before the date", () => {
    expect(submissionDeadlineFromCitations([
      citation("Дата и время окончания срока подачи заявок: 10:00 ч. (время московское) 21.09.2026."),
    ])).toBe("21.09.2026, 10:00");
  });

  it("checks source deadlines against Moscow time without expiring a bid early", () => {
    expect(submissionDeadlineHasPassed("21.09.2026, 10:00", new Date("2026-09-21T06:59:59.000Z"))).toBe(false);
    expect(submissionDeadlineHasPassed("21.09.2026, 10:00", new Date("2026-09-21T07:00:00.000Z"))).toBe(true);
    expect(submissionDeadlineHasPassed("21.09.2026, 10:00", new Date("2026-12-02T06:00:00.000Z"))).toBe(true);
  });

  it("joins adjacent OCR fragments from the same page to recover split deadlines", () => {
    const first = {
      ...citation("Часть 10 документации изложить в редакции: Дата и время окончания срока подачи заявок: 10:00 ч"),
      sourceFile: "Изменения_№_2.pdf",
      page: 2,
      confidence: "ocr" as const,
    };
    const second = {
      ...citation("(время московское) 21.09.2026"),
      sourceFile: first.sourceFile,
      page: first.page,
      confidence: "ocr" as const,
    };
    expect(submissionDeadlineFromCitations([first, second])).toBe("21.09.2026, 10:00");
    expect(submissionDeadlineFromCitations([
      first,
      { ...second, sourceFile: "another.pdf" },
    ])).toBeNull();
  });

  it("prefers the deadline in the highest-numbered amendment", () => {
    const original = {
      ...citation("Дата и время окончания срока подачи заявок: 28.09.2026 в 10:00"),
      sourceFile: "Документация.pdf",
    };
    const amendmentOne = {
      ...citation("Дата и время окончания срока подачи заявок: 10:00 ч. 11.09.2026"),
      sourceFile: "Изменения_№_1.pdf",
    };
    const amendmentTwo = {
      ...citation("Дата и время окончания срока подачи заявок: 10:00 ч"),
      sourceFile: "Изменения_№_2.pdf",
      page: 2,
      confidence: "ocr" as const,
    };
    const amendmentTwoDate = {
      ...citation("(время московское) 21.09.2026"),
      sourceFile: amendmentTwo.sourceFile,
      page: 2,
      confidence: "ocr" as const,
    };
    expect(submissionDeadlineFromCitations([
      original,
      amendmentOne,
      amendmentTwo,
      amendmentTwoDate,
    ])).toBe("21.09.2026, 10:00");
  });

  it("replaces a stale missing-deadline note without removing adjacent package facts", () => {
    const summary = "Закупка: T02. Срок подачи: не найден в загруженных документах.\nПакет: 26 документов.";
    expect(withDocumentSubmissionDeadline(summary, "21.09.2026, 10:00")).toBe(
      "Закупка: T02. Срок подачи: 21.09.2026, 10:00 · из документа\nПакет: 26 документов.",
    );
    expect(withDocumentSubmissionDeadline(summary, null)).toBe(summary);
  });

  it("extracts a cited initial maximum price including kopecks", () => {
    expect(nmckFromCitations([
      citation("Начальная (максимальная) стоимость Договора составляет: 38 538 213 (тридцать восемь миллионов пятьсот тридцать восемь тысяч двести тринадцать) рублей 90 копеек."),
    ])).toMatchObject({
      rubles: 38_538_213.9,
      quote: "Начальная (максимальная) стоимость Договора составляет: 38 538 213 (тридцать восемь миллионов пятьсот тридцать восемь тысяч двести тринадцать) рублей 90 копеек.",
    });
  });

  it("uses the latest amendment when it explicitly changes the NMCK", () => {
    const first = {
      ...citation("НМЦК составляет 12 000 000 руб."),
      sourceFile: "Изменения № 1.pdf",
    };
    const second = {
      ...citation("Начальная максимальная цена контракта составляет 13 500 000 руб."),
      sourceFile: "Изменения № 2.pdf",
    };
    expect(nmckFromCitations([first, second])?.rubles).toBe(13_500_000);
  });

  it("does not mistake an unrelated contract price for NMCK or resolve conflicting same-edition values", () => {
    expect(nmckFromCitations([citation("Цена договора составляет 38 538 213 рублей.")])).toBeNull();
    expect(nmckFromCitations([citation("НМЦК указана в извещении. Размер обеспечения заявки составляет 900 000 руб.")])).toBeNull();
    expect(nmckFromCitations([
      citation("НМЦК составляет 12 000 000 руб."),
      citation("Начальная максимальная цена контракта составляет 13 500 000 руб."),
    ])).toBeNull();
  });

  it("does not mistake conditional or open-ended price thresholds for the tender's NMCK", () => {
    expect(nmckFromCitations([
      citation("Независимая гарантия, обеспечивающая исполнение всех обязательств по Договору, кроме обязательств по возврату аванса (применимо, если начальная (максимальная) цена Договора составляет 200 млн руб. и более). Не менее 1 (одного) миллиарда рублей."),
    ])).toBeNull();
    expect(nmckFromCitations([
      citation("НМЦК составляет не менее 200 млн руб."),
    ])).toBeNull();
  });

  it("strips estimate shifres in the short view and preserves a readable item", () => {
    const item = citation("ФЕРм-08-02-369 Монтаж кабеля — 120 м");
    expect(citationTextForDisplay(item)).toBe("Монтаж кабеля — 120 м");
    expect(readableCitations([citation("зона: нет данных", "unconfirmed"), item])).toHaveLength(1);
  });

  it("keeps OCR citations available for manual verification", () => {
    const ocr = {
      ...citation("Дата и время окончания срока подачи заявок: 10:00 ч. 21.09.2026.", "ocr"),
      sourceVersion: "ocr-extract",
    };
    expect(readableCitations([ocr]).map(({ displayText }) => displayText)).toEqual([
      "Дата и время окончания срока подачи заявок: 10:00 ч. 21.09.2026",
    ]);
  });

  it("keeps the sentence that supports the topic instead of repeating a whole document paragraph", () => {
    const long = citation("ТЕСТОВАЯ ЗАКУПКА QA-003 Объем работ: ремонт здания, 240 квадратных метров. Срок выполнения: до 31 марта 2027 года. Оплата: в течение 30 календарных дней после приемки работ. Штраф: 0,1 процента за каждый день просрочки. Материал: утеплитель, 120 квадратных метров.");
    const [readable] = readableCitations([long]);
    expect(readable.topicLabel).toBe("Ответственность");
    expect(readable.displayText).toBe("Штраф: 0,1 процента за каждый день просрочки.");
  });
});
