/**
 * DOCX paragraph extraction (Office Open XML) — no mammoth dependency.
 * Citations use 1-based paragraph indexes into the document body.
 */

import { clipAtSentence } from "@/lib/analytical-note";
import JSZip from "jszip";
import WordExtractor from "word-extractor";
import type {
  CardStatus,
  Citation,
  DocumentAnalysis,
  Highlight,
} from "@/lib/types";
import { parseDecimal } from "@/lib/calc-math";
import {
  assembleContractClauses,
  clipQuote,
  isTableOfContentsLine,
  looksLikeSectionHeading,
  parseContractRisksDetailed,
  RISK_HELPER_DISCLAIMER,
} from "@/server/contract-risk";

/** Same shape as grand-smeta UploadAnalysis — kept local to avoid import cycle. */
export type DocxUploadAnalysis = {
  title: string;
  analyticalNote: string;
  citations: Citation[];
  highlights: Highlight[];
  status: CardStatus;
  analysis: DocumentAnalysis;
  positions: [];
  noteByModel?: boolean;
};

export type DocxParagraph = {
  /** 1-based index among non-empty body paragraphs. */
  index: number;
  text: string;
};

export type DocxParse = {
  paragraphs: DocxParagraph[];
  plainText: string;
  sourceVersion: string;
};

export type NumberedDocxParagraph = {
  index: number;
  text: string;
  /** Restored from w:numPr, for example 12.3.1. */
  clause: string | null;
  ilvl: number | null;
  /** Latest level-0 heading, the section title. */
  section: string;
  toc: boolean;
  /** Paragraph style contains Comment, for example SL0CommentSimplawyer. */
  comment: boolean;
};

function stripXml(raw: string): string {
  return raw
    .replace(/<w:tab\/>/g, "\t")
    .replace(/<w:br\/>/g, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function xmlAttr(block: string, tag: string, name = "val"): string | null {
  const match = block.match(new RegExp(`<w:${tag}\\b[^>]*\\bw:${name}="([^"]*)"`, "u"));
  return match?.[1] ?? null;
}

function decodeXml(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

type NumberLevel = { start: number; lvlText: string };

function parseNumberingDefinitions(xml: string): Map<string, Map<number, NumberLevel>> {
  const abstracts = new Map<string, Map<number, NumberLevel>>();
  for (const block of xml.match(/<w:abstractNum\b[\s\S]*?<\/w:abstractNum>/g) ?? []) {
    const id = xmlAttr(block, "abstractNum", "abstractNumId");
    const levels = new Map<number, NumberLevel>();
    for (const level of block.match(/<w:lvl\b[\s\S]*?<\/w:lvl>/g) ?? []) {
      const ilvl = Number(xmlAttr(level, "lvl", "ilvl") ?? "0");
      levels.set(ilvl, {
        start: Number(xmlAttr(level, "start") ?? "1"),
        lvlText: decodeXml(xmlAttr(level, "lvlText") ?? `%${ilvl + 1}`),
      });
    }
    if (id) abstracts.set(id, levels);
  }
  const nums = new Map<string, Map<number, NumberLevel>>();
  for (const block of xml.match(/<w:num\b[\s\S]*?<\/w:num>/g) ?? []) {
    const numId = xmlAttr(block, "num", "numId");
    const abstractId = xmlAttr(block, "abstractNumId");
    const levels = new Map(abstracts.get(abstractId ?? "") ?? []);
    for (const override of block.match(/<w:lvlOverride\b[\s\S]*?<\/w:lvlOverride>/g) ?? []) {
      const ilvl = Number(xmlAttr(override, "lvlOverride", "ilvl") ?? "0");
      const previous = levels.get(ilvl) ?? { start: 1, lvlText: `%${ilvl + 1}` };
      const start = xmlAttr(override, "startOverride");
      const lvlText = xmlAttr(override, "lvlText");
      levels.set(ilvl, {
        start: start ? Number(start) : previous.start,
        lvlText: lvlText ? decodeXml(lvlText) : previous.lvlText,
      });
    }
    if (numId && numId !== "0") nums.set(numId, levels);
  }
  return nums;
}

function formatClause(template: string, counts: number[]): string {
  const formatted = template.replace(/%(\d+)/gu, (_match, level) => String(counts[Number(level) - 1] ?? 0));
  return formatted.replace(/[.)\s]+$/u, "");
}

function paragraphRawText(block: string): string {
  const parts: string[] = [];
  for (const match of block.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>/gu)) {
    parts.push(match[0].startsWith("<w:tab") ? "\t" : decodeXml(match[1] ?? ""));
  }
  return parts.join("");
}

function paragraphLooksLikeToc(block: string, text: string): boolean {
  if (/<w:pStyle\b[^>]*w:val="[^"]*TOC/iu.test(block)) return true;
  if (/<w:instrText\b[^>]*>[^<]*\bTOC\b/iu.test(block)) return true;
  if (isTableOfContentsLine(text)) return true;
  const compact = text.replace(/\s+/gu, " ").trim();
  const entry = compact.length > 0 && compact.length < 80 && !/[.!?]/u.test(compact);
  if (!entry) return false;
  if (/w:anchor="_Toc/iu.test(block)) return true;
  return /\t\s*\d{1,4}\s*$/u.test(text);
}

type StyleNumbering = { ilvl: number; numId: string; basedOn?: string };

function styleNumberingMap(xml: string): Map<string, StyleNumbering> {
  const styles = new Map<string, StyleNumbering>();
  for (const block of xml.match(/<w:style\b[\s\S]*?<\/w:style>/g) ?? []) {
    const styleId = xmlAttr(block, "style", "styleId");
    if (!styleId) continue;
    const basedOn = xmlAttr(block, "basedOn");
    const props = block.match(/<w:pPr\b[\s\S]*?<\/w:pPr>/u)?.[0] ?? "";
    const numPr = props.match(/<w:numPr\b[\s\S]*?<\/w:numPr>/u)?.[0] ?? "";
    const numId = numPr ? xmlAttr(numPr, "numId") : null;
    styles.set(styleId, {
      ilvl: Number(xmlAttr(numPr, "ilvl") ?? "0"),
      numId: numId && numId !== "0" ? numId : "",
      ...(basedOn ? { basedOn } : {}),
    });
  }
  const resolved = new Map<string, { ilvl: number; numId: string }>();
  const visit = (styleId: string, seen: Set<string>): { ilvl: number; numId: string } | null => {
    if (resolved.has(styleId)) return resolved.get(styleId) ?? null;
    if (seen.has(styleId)) return null;
    seen.add(styleId);
    const style = styles.get(styleId);
    if (!style) return null;
    if (style.numId) {
      const found = { ilvl: style.ilvl, numId: style.numId };
      resolved.set(styleId, found);
      return found;
    }
    const parent = style.basedOn ? visit(style.basedOn, seen) : null;
    if (parent) resolved.set(styleId, parent);
    return parent;
  };
  for (const styleId of styles.keys()) visit(styleId, new Set());
  return resolved;
}

/**
 * Paragraphs with Word auto-numbering restored from numbering.xml.
 * Table-of-contents lines are marked and left out of the clause text.
 */
export async function parseDocxNumberedParagraphs(buf: Buffer): Promise<NumberedDocxParagraph[] | null> {
  try {
    const zip = await JSZip.loadAsync(buf);
    const docFile = zip.file("word/document.xml");
    if (!docFile) return null;
    const xml = await docFile.async("string");
    const numberingXml = await zip.file("word/numbering.xml")?.async("string") ?? "";
    const stylesXml = await zip.file("word/styles.xml")?.async("string") ?? "";
    const definitions = parseNumberingDefinitions(numberingXml);
    const styleNumbers = styleNumberingMap(stylesXml);
    const counters = new Map<string, Array<number | undefined>>();
    const blocks = xml.match(/<w:p[\s>][\s\S]*?<\/w:p>/g) ?? [];
    const paragraphs: NumberedDocxParagraph[] = [];
    let section = "";
    for (const block of blocks) {
      const props = block.match(/<w:pPr\b[\s\S]*?<\/w:pPr>/u)?.[0] ?? "";
      const numPr = props.match(/<w:numPr\b[\s\S]*?<\/w:numPr>/u)?.[0] ?? "";
      const styleId = xmlAttr(props, "pStyle");
      const styleNum = !numPr && styleId ? styleNumbers.get(styleId) : undefined;
      const ilvl = numPr ? Number(xmlAttr(numPr, "ilvl") ?? "0") : styleNum ? styleNum.ilvl : null;
      const numId = numPr ? xmlAttr(numPr, "numId") : styleNum?.numId ?? null;
      const comment = /comment/i.test(styleId ?? "");
      const raw = paragraphRawText(block);
      const text = raw.replace(/[ \t\r\n]+/gu, " ").trim();
      const toc = !comment && paragraphLooksLikeToc(block, raw);
      let clause: string | null = null;
      if (!toc && numId && numId !== "0" && ilvl != null && definitions.has(numId)) {
        const levels = definitions.get(numId)!;
        const counts = counters.get(numId) ?? [];
        const level = levels.get(ilvl) ?? { start: 1, lvlText: `%${ilvl + 1}` };
        counts[ilvl] = (counts[ilvl] ?? level.start - 1) + 1;
        for (let deeper = ilvl + 1; deeper < counts.length; deeper += 1) counts[deeper] = undefined;
        for (let parent = 0; parent < ilvl; parent += 1) {
          if (counts[parent] == null) counts[parent] = levels.get(parent)?.start ?? 1;
        }
        counters.set(numId, counts);
        const formatted = formatClause(level.lvlText, counts.map((value, index) => value ?? levels.get(index)?.start ?? 1));
        if (/^\d+(?:\.\d+)*$/u.test(formatted)) clause = formatted;
      }
      if (!text && !clause) continue;
      const heading = !toc && !comment && Boolean(text) && (ilvl === 0 || ilvl == null) && looksLikeSectionHeading(text);
      if (heading) section = text.replace(/^\d+(?:\.\d+)*[.)\s]*/u, "").trim() || text;
      paragraphs.push({
        index: paragraphs.length + 1,
        text,
        clause: toc || comment ? null : clause,
        ilvl,
        section: toc || comment ? "" : section,
        toc,
        comment,
      });
    }
    return paragraphs;
  } catch {
    return null;
  }
}

/** Extract ordered non-empty paragraphs from a DOCX buffer. */
export async function parseDocxBuffer(buf: Buffer): Promise<DocxParse | null> {
  try {
    const zip = await JSZip.loadAsync(buf);
    const docFile = zip.file("word/document.xml");
    if (!docFile) return null;
    const xml = await docFile.async("string");
    const blocks = xml.match(/<w:p[\s>][\s\S]*?<\/w:p>/g) ?? [];
    const paragraphs: DocxParagraph[] = [];
    for (const block of blocks) {
      const texts = [...block.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map(
        (m) => stripXml(m[1] ?? "")
      );
      const text = texts.join("").trim();
      if (!text) continue;
      paragraphs.push({ index: paragraphs.length + 1, text });
    }
    return {
      paragraphs,
      plainText: paragraphs.map((p) => p.text).join("\n"),
      sourceVersion: "docx-body",
    };
  } catch {
    return null;
  }
}

/** Extract paragraphs from legacy binary Word .doc files (OLE format). */
export async function parseLegacyWordBuffer(buf: Buffer): Promise<DocxParse | null> {
  try {
    const document = await new WordExtractor().extract(buf);
    const plainText = document.getBody().replace(/\u0000/g, "").trim();
    const paragraphs = plainText
      .split(/\r\n?|\n|\u000b|\u000c/)
      .map((text) => text.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .map((text, index) => ({ index: index + 1, text }));
    return {
      paragraphs,
      plainText: paragraphs.map((paragraph) => paragraph.text).join("\n"),
      sourceVersion: "Microsoft Word .doc (OLE)",
    };
  } catch {
    return null;
  }
}

function findParagraph(
  paragraphs: DocxParagraph[],
  pattern: RegExp
): DocxParagraph | undefined {
  return paragraphs.find((p) => pattern.test(p.text));
}

function cite(
  id: string,
  para: DocxParagraph | undefined,
  fallback: string,
  fileName: string,
  sourceVersion: string,
  confidence: Citation["confidence"]
): Citation {
  return {
    id,
    text: (para?.text ?? fallback).slice(0, 1200),
    page: 1,
    sourceFile: fileName,
    paragraph: para?.index,
    sourceVersion,
    confidence: para ? confidence : "unconfirmed",
  };
}

const CONDITION_TOPICS: Array<{ pattern: RegExp }> = [
  { pattern: /срок\p{L}*\s+(?:выполнен|работ)/iu },
  { pattern: /срок\p{L}*\s+действ|срок\p{L}{0,8}\s+(?:договор|составл)/iu },
  { pattern: /срок\p{L}{0,6}\s+оплат|порядок\s+(?:оплат|расчет)|оплат\p{L}{0,8}\s+в\s+течение/iu },
  { pattern: /цен[аы]\s+договор|договорн\p{L}*\s+цен|стоимость\s+(?:работ|договор)/iu },
  { pattern: /аванс/iu },
  { pattern: /(?:пен\p{L}*|штраф|неустойк)[^.\n]{0,120}за\s+каждый\s+день|0,\d+\s*%\s*за\s+каждый\s+день/iu },
  { pattern: /гарантийн/iu },
  { pattern: /при[её]мк/iu },
  { pattern: /расторжен|односторонн\p{L}*\s+(?:отказ|порядк)|отказаться\s+от\s+договор/iu },
  { pattern: /подсудност|арбитражн\p{L}*\s+суд/iu },
];

function abbreviationPeriod(prefix: string): boolean {
  return /(?:^|[\s(])(?:(?:[кт])\.[дпеи]|млн|мес|раб|руб|тыс|шт|чел|кв|сут|дн|см|мм|стр|коп|ул|п|г|д|ст|м)\.$/iu.test(prefix.slice(-16));
}

function firstConditionSentence(text: string): string {
  const clean = text.replace(/\s+/gu, " ").trim();
  for (const match of clean.matchAll(/[.!?](?=\s|$)/gu)) {
    const at = match.index ?? -1;
    if (at < 12) continue;
    if (match[0] === "." && abbreviationPeriod(clean.slice(0, at + 1))) continue;
    if (at <= 220) return clean.slice(0, at + 1);
    break;
  }
  return clipQuote(clean, 180);
}

/** Up to ten substantive contract clauses, one short sentence each, with the Word number. */
export function contractConditionLines(
  rows: NumberedDocxParagraph[],
): Array<{ line: string; clause?: string; sentence: string }> {
  const assembled = assembleContractClauses(rows);
  const sectionAt = assembled.findIndex((clause) => clause.section);
  const body = (sectionAt > 0 ? assembled.slice(sectionAt) : assembled).filter(
    (clause) => !isTableOfContentsLine(clause.text),
  );
  const used = new Set<string>();
  const found: Array<{ line: string; clause?: string; sentence: string }> = [];
  for (const topic of CONDITION_TOPICS) {
    const match = body.find((clause) => !used.has(clause.text) && topic.pattern.test(clause.text));
    if (!match) continue;
    used.add(match.text);
    const sentence = firstConditionSentence(match.text);
    const line = match.clause ? `п. ${match.clause}: ${sentence}` : sentence;
    found.push({ line, clause: match.clause, sentence });
    if (found.length >= 10) break;
  }
  return found;
}

function contractFileName(fileName: string): boolean {
  const bare = fileName
    .replace(/\.[a-z0-9]{1,5}$/iu, "")
    .replace(/^[«"(\s]+/u, "")
    .replace(/^(?:№\s*)?(?:\d{1,4}(?:[./-]\d{1,4})*[\s.)-]*)+/u, "")
    .trim();
  return /^(?:проект\s+)?(?:договор|контракт)(?:а|у|ом|е|ы|ов|ам|ами|ах)?(?![а-яё])/iu.test(bare);
}

/**
 * Build analysis from DOCX: facts only when located in a paragraph.
 * Unconfirmed / missing → «нет данных», never invent volumes/prices.
 */
export function analysisFromDocx(
  fileName: string,
  parsed: DocxParse,
  numbered?: NumberedDocxParagraph[] | null,
  hints?: { category?: string; title?: string },
): DocxUploadAnalysis {
  const { paragraphs, plainText, sourceVersion } = parsed;
  const zonePara = findParagraph(paragraphs, /зон[аеы]\s*\d+/i);
  const volumePara = findParagraph(
    paragraphs,
    /объ[её]м|п\.?\s*м\.?|м²|м2|штук/i
  );
  const costPara = findParagraph(
    paragraphs,
    /стоимост|руб|нмцк|цена/i
  );
  const termPara = findParagraph(
    paragraphs,
    /срок|гарант|обеспечен|штраф/i
  );

  const zoneMatch = zonePara?.text.match(/зон[аеы]\s*(\d+)/i);
  const zone = zoneMatch?.[1] ?? "";
  const volumeMatch = volumePara?.text.match(
    /(\d[\d\s]*[,.]?\d*)\s*(п\.?\s*м\.?|м²|м2|шт\.?|штук)/i
  );
  const volume =
    volumeMatch != null
      ? `${volumeMatch[1].trim()} ${volumeMatch[2].replace(/\s+/g, "")}`
      : "";
  const costRaw = costPara?.text.match(
    /(\d[\d\s]*[,.]?\d*)\s*(?:руб|тыс)/i
  )?.[1];
  const cost = parseDecimal(costRaw);

  const citations: Citation[] = [];
  if (zone && zonePara) citations.push(cite("c-docx-zone", zonePara, "", fileName, sourceVersion, "confirmed"));
  if (volume && volumePara) citations.push(cite("c-docx-volume", volumePara, "", fileName, sourceVersion, "confirmed"));
  if (cost != null && costPara) citations.push(cite("c-docx-cost", costPara, "", fileName, sourceVersion, "confirmed"));

  // Procurement documents often put a heading and its value in separate
  // paragraphs (for example, “Срок подачи предложения” followed by a date).
  // Cite only source text, and include the following paragraph when the
  // matched paragraph is a short label rather than a complete clause.
  const clausePattern = /заказчик|предмет закуп|место выполн|адрес|срок|дата|аванс|оплат|расчет[аы]?|удержан|обеспечен|штраф|пен[яи]|неусто|гарант|материал|командир|проезд|расход.{0,12}предложен|подач[аи]/iu;
  const clauseParagraphs = new Map<number, string>();
  for (let i = 0; i < paragraphs.length; i += 1) {
    const paragraph = paragraphs[i];
    if (!clausePattern.test(paragraph.text)) continue;
    const next = paragraphs[i + 1];
    const labelOnly = /^(?:срок подачи(?: предложения| заявки)?|срок выполнения работ|дата подачи предложения|зона|регион|стоимость|место выполнения работ)\s*:?$/iu.test(paragraph.text.trim());
    const nextIsPlaceholder = Boolean(next && /^(?:нет данных|не указан(?:а|о|ы)?|—|-)\.?$/iu.test(next.text.trim()));
    if (labelOnly && (!next || nextIsPlaceholder)) continue;
    const text = paragraph.text.length < 120 && next && !nextIsPlaceholder
      ? `${paragraph.text} ${next.text}`
      : paragraph.text;
    if (/\b(?:нет данных|не указано в документе|не найдено)\b/iu.test(text)) continue;
    if (isTableOfContentsLine(text)) continue;
    clauseParagraphs.set(paragraph.index, text);
  }
  const conditions = (hints?.category === "contract" || contractFileName(fileName) || contractFileName(hints?.title ?? "")) && numbered?.length
    ? contractConditionLines(numbered)
    : [];
  if (conditions.length) {
    conditions.forEach((item, index) => {
      const plain = paragraphs.find((paragraph) => item.sentence.length >= 12 && paragraph.text.includes(item.sentence.slice(0, 24)));
      citations.push({
        id: `c-docx-term-${index + 1}`,
        text: item.line,
        page: 1,
        sourceFile: fileName,
        ...(plain ? { paragraph: plain.index } : {}),
        sourceVersion,
        confidence: "heuristic",
      });
    });
  }
  for (const [index, text] of conditions.length ? [] : [...clauseParagraphs.entries()].slice(0, 30)) {
    citations.push({
      id: `c-docx-clause-${index}`,
      text: text.slice(0, 1200),
      page: 1,
      sourceFile: fileName,
      paragraph: index,
      sourceVersion,
      confidence: "heuristic",
    });
  }

  const risks = parseContractRisksDetailed(plainText);
  const highlights: Highlight[] = [];
  const estimateDocument = /смет|ведомост.{0,15}объем|ведомость.{0,15}объем/iu.test(fileName);
  if (!zone && estimateDocument) {
    highlights.push({
      id: "h-docx-zone",
      text: "Зона не найдена",
      reason: "В абзацах нет «зона N» — не угадываем.",
      severity: "warning",
      page: 1,
    });
  }
  if (!volume && estimateDocument) {
    highlights.push({
      id: "h-docx-vol",
      text: "Объём не найден",
      reason: "Нет явной величины с единицей измерения.",
      severity: "warning",
      page: 1,
    });
  }
  if (cost == null && estimateDocument) {
    highlights.push({
      id: "h-docx-cost",
      text: "Стоимость не найдена",
      reason: "Нет числа с «руб»/«тыс» — пишем «нет данных».",
      severity: "warning",
      page: 1,
    });
  }
  for (const remark of risks.remarks.slice(0, 5)) {
    const para = paragraphs.find((p) =>
      p.text.includes(remark.sourceExcerpt.slice(0, 40))
    );
    highlights.push({
      id: `h-risk-${remark.text.slice(0, 12)}`,
      text: remark.text,
      reason: `${RISK_HELPER_DISCLAIMER} Источник: ${remark.sourceExcerpt.slice(0, 120)}`,
      severity: conditions.length ? "warning" : remark.severity === "high" ? "critical" : "warning",
      page: 1,
    });
    if (para) {
      citations.push({
        id: `c-risk-${citations.length}`,
        text: remark.sourceExcerpt.slice(0, 240),
        page: 1,
        sourceFile: fileName,
        paragraph: para.index,
        sourceVersion,
        confidence: "heuristic",
      });
    }
  }
  if (paragraphs.length === 0) {
    highlights.push({
      id: "h-docx-empty",
      text: "DOCX без абзацев",
      reason: "word/document.xml не содержит текста.",
      severity: "critical",
      page: 1,
    });
  }

  const noteParts: string[] = [];
  if (conditions.length) {
    noteParts.push(`Договор: ${paragraphs.length} абзацев, найдено ${conditions.length} существенных условий`);
    for (const item of conditions) noteParts.push(item.line);
  } else {
    noteParts.push(`Разбор DOCX: ${paragraphs.length} абз.`);
  }
  if (paragraphs.length === 0) noteParts.push("Нет данных: в DOCX не извлечён текст.");
  if (zone) noteParts.push(`Зона: ${zone}.`);
  if (volume) noteParts.push(`Объём: ${volume}.`);
  if (cost != null) noteParts.push(`Стоимость: ${cost} (из текста).`);
  const keyClauses = [...clauseParagraphs.values()].filter((text) => !isTableOfContentsLine(text)).slice(0, 5);
  if (!conditions.length && keyClauses.length) {
    noteParts.push(`Сроки и условия: ${keyClauses.map((text) => {
      const piece = clipAtSentence(text, 180).text.replace(/[;,\s]+$/u, "");
      return /[.!?]$/u.test(piece) ? piece : `${piece}.`;
    }).join(" ")}`);
  } else if (!conditions.length && termPara && !isTableOfContentsLine(termPara.text)) {
    noteParts.push(`Условия (абз. ${termPara.index}): ${clipAtSentence(termPara.text, 200).text}`);
  }
  if (risks.remarks.length) {
    noteParts.push(`Риски (эвристика, не юрэкспертиза): ${risks.remarks.map((r) => r.text).join("; ")}.`);
  }
  if (estimateDocument && (!zone || !volume || cost == null)) {
    noteParts.push("Для проверки сметы нужны явно распознанные зона, объём и стоимость.");
  }
  noteParts.push(RISK_HELPER_DISCLAIMER);
  const analyticalNote = noteParts.join("\n");

  return {
    title: fileName.replace(/\.[^.]+$/, "") || fileName,
    analyticalNote,
    citations,
    highlights,
    status: conditions.length
      ? "gotovo"
      : highlights.some((h) => h.severity === "critical")
        ? "trebuet_proverki"
        : paragraphs.length > 0 && (zone || volume || cost != null || citations.length > 0 || risks.remarks.length > 0) && (!estimateDocument || (zone && volume && cost != null))
          ? "gotovo"
          : "trebuet_proverki",
    positions: [],
    analysis: {
      vendor: "",
      region: "",
      zone,
      estimateNumber: "",
      workName: volume || "",
      basis: "DOCX paragraphs",
      priceLevel: "",
      costThousand: cost != null && /тыс/i.test(costPara?.text ?? "")
        ? cost
        : cost != null
          ? Math.round((cost / 1000) * 100) / 100
          : null,
      positionCount: 0,
      profileMatch: false,
    },
  };
}

/** Reject citations that claim a paragraph index outside the source. */
export function citationParagraphValid(
  citation: Citation,
  paragraphCount: number
): boolean {
  if (citation.paragraph == null) return true;
  return (
    Number.isInteger(citation.paragraph) &&
    citation.paragraph >= 1 &&
    citation.paragraph <= paragraphCount
  );
}
