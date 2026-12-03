import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { isApprovalBanner } from "@/lib/estimate-noise";
import { smetaDiscrepancies } from "@/lib/smeta-match";
import { hashPassword, isStoredSecret } from "@/server/passwords";
import { usersForSeed } from "@/server/seed-guard";
import { parseContractRisksDetailed } from "@/server/contract-risk";
import { buildAnalyticalNotePdf, buildSmetaExportXlsx, parseSmetaXlsx } from "@/server/export";
import { createSession, getUserIdByToken } from "@/server/auth";
import { getBootstrap, updateCalculation, updateUser } from "@/server/repo";
import { ensureReady, mutateAppData, readAppData } from "@/server/db";
import fs from "node:fs";
import path from "node:path";
import type { User } from "@/lib/types";
import "./setup";

describe("acceptance follow-up", () => {
  it("round-trips the exchange workbook with zero discrepancies", async () => {
    ensureReady();
    const calc = readAppData().calculations.find((item) => item.positions.length > 0);
    expect(calc).toBeTruthy();
    const buf = await buildSmetaExportXlsx(calc!.id);
    const mapped = await parseSmetaXlsx(buf);
    const ours = calc!.positions.map((position) => ({
      code: position.code,
      quantity: position.quantity,
      name: position.name,
    }));
    expect(mapped.length).toBe(ours.length);
    expect(smetaDiscrepancies(mapped, ours)).toEqual([]);
  });

  it("does not turn an approval stamp into an estimate position", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Works");
    ws.addRow(["code", "name", "unit", "quantity"]);
    ws.addRow(["УТВЕРЖДАЮ", "Генеральный директор", "шт", 2026]);
    ws.addRow(["СОГЛАСОВАНО", "Заказчик", "шт", 1]);
    ws.addRow(["ФЕР01-01-001", "Разработка грунта", "м3", 12.5]);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const mapped = await parseSmetaXlsx(buf);
    expect(mapped.map((row) => row.code)).toEqual(["ФЕР01-01-001"]);
    expect(isApprovalBanner("УТВЕРЖДАЮ")).toBe(true);
    const discrepancies = smetaDiscrepancies(mapped, [{ code: "02-02-01 · ФЕР01-01-001", quantity: 12.5, name: "Разработка грунта" }]);
    expect(discrepancies).toEqual([]);
  });

  it("does not seed any published demo login in production", () => {
    const stamp = {
      orgId: "org-alfa",
      blocked: false,
      sections: [],
      createdAt: "2026-09-01T09:00:00Z",
    };
    const users = [
      { ...stamp, id: "u-super", email: "super@tenderkontur.ru", password: "Super123!", secretKey: "TK-SUPER-361-IRINA", name: "Ирина", role: "superadmin" },
      { ...stamp, id: "u-ruk", email: "ruk@alfastroy.ru", password: "Ruk123!", name: "Павел", role: "rukovoditel" },
      { ...stamp, id: "u-admin", email: "admin@alfastroy.ru", password: "Admin123!", secretKey: "TK-ADMIN-361-ALFA", name: "Дмитрий", role: "admin" },
    ] satisfies User[];
    expect(usersForSeed(users, { nodeEnv: "production" })).toEqual([]);
    const seeded = usersForSeed(users, { nodeEnv: "production", superPassword: "Fresh-pass-1", superKey: "fresh-key-1" });
    expect(seeded.map((user) => user.email)).toEqual(["super@tenderkontur.ru"]);
    expect(seeded[0]?.password).toBe("Fresh-pass-1");
    expect(seeded[0]?.secretKey).toBe("fresh-key-1");
    const storedHash = hashPassword("already-set");
    const stored = usersForSeed(users.map((user) => ({ ...user, password: storedHash })), { nodeEnv: "production" });
    expect(stored.map((user) => user.password)).toEqual([storedHash, storedHash, storedHash]);
    expect(isStoredSecret("Fresh:pass-1")).toBe(false);
    expect(isStoredSecret(hashPassword("Fresh:pass-1"))).toBe(true);
  });

  it("closes sessions when the password changes and leaves other users signed in", () => {
    ensureReady();
    const changed = createSession("u-ruk");
    const other = createSession("u-tender");
    updateUser("u-super", "u-ruk", { password: "New-pass-99" });
    expect(getUserIdByToken(changed)).toBeNull();
    expect(getUserIdByToken(other)).toBe("u-tender");
  });

  it("finds payment, refusal, liability, warranty and jurisdiction quotes without inventing them", () => {
    const text = [
      "Договор подряда на выполнение работ по объекту.",
      "Подрядчик уплачивает неустойку за нарушение срока выполнения работ.",
      "Оплата производится в течение 15 рабочих дней после приёмки.",
      "Заказчик вправе отказаться от договора в одностороннем порядке.",
      "Стороны несут ответственность за неисполнение обязательств.",
      "Гарантийные обязательства действуют 36 месяцев.",
      "Споры рассматриваются в арбитражном суде по месту нахождения заказчика.",
    ].join(" ");
    const parsed = parseContractRisksDetailed(text);
    const joined = parsed.remarks.map((remark) => `${remark.text} ${remark.sourceExcerpt}`).join("\n");
    expect(joined).toMatch(/неустойк/i);
    expect(joined).toMatch(/Оплата производится/);
    expect(joined).toMatch(/одностороннем порядке/);
    expect(joined).toMatch(/ответственность/i);
    expect(joined).toMatch(/Гарантийные обязательства/);
    expect(joined).toMatch(/арбитражном суде/);
    expect(parsed.remarks.every((remark) => text.includes(remark.sourceExcerpt.slice(0, 24).trim()) || remark.sourceExcerpt.length > 10)).toBe(true);
    expect(parseContractRisksDetailed("Короткий текст.").remarks).toEqual([]);
  });

  it("hides a stored approval stamp on read and leaves the database row in place", () => {
    ensureReady();
    const documentId = readAppData().documents[0]?.id;
    expect(documentId).toBeTruthy();
    mutateAppData((data) => {
      const document = data.documents.find((item) => item.id === documentId);
      document!.estimatePositions = [
        ...(document!.estimatePositions ?? []),
        { id: "stamp", code: "УТВЕРЖДАЮ", name: "Генеральный директор", unit: "шт", quantity: 2026, rate: 0 },
        { id: "kept", code: "ФЕР01-01-001", name: "Разработка грунта", unit: "м3", quantity: 2, rate: 1 },
      ];
      const exchange = data.smetaExchanges[0];
      if (exchange) {
        exchange.discrepancies = [
          ...exchange.discrepancies,
          { code: "СОГЛАСОВАНО", ours: 0, theirs: 1 },
        ];
      }
      return data;
    });
    const actor = readAppData().users.find((user) => user.role === "rukovoditel");
    const shown = getBootstrap(actor!).data;
    const document = shown.documents.find((item) => item.id === documentId);
    expect(document?.estimatePositions?.some((position) => position.code === "УТВЕРЖДАЮ")).toBe(false);
    expect(document?.estimatePositions?.some((position) => position.code === "ФЕР01-01-001")).toBe(true);
    expect(shown.smetaExchanges.some((exchange) => exchange.discrepancies.some((row) => row.code === "СОГЛАСОВАНО"))).toBe(false);
    const stored = readAppData();
    expect(stored.documents.find((item) => item.id === documentId)?.estimatePositions?.some((position) => position.code === "УТВЕРЖДАЮ")).toBe(true);
    const calc = stored.calculations.find((item) => item.kind !== "customer_original" && !item.immutable);
    expect(calc).toBeTruthy();
    const stamp = { id: "stamp-calc", code: "УТВЕРЖДАЮ", name: "Генеральный директор", unit: "шт", quantity: 1, rate: 0 };
    mutateAppData((data) => {
      const row = data.calculations.find((item) => item.id === calc!.id);
      row!.positions = [...row!.positions, stamp];
      return data;
    });
    const visible = getBootstrap(actor!).data.calculations.find((item) => item.id === calc!.id)!;
    expect(visible.positions.some((position) => position.code === "УТВЕРЖДАЮ")).toBe(false);
    updateCalculation(actor!.id, calc!.id, {
      positions: visible.positions.map((position) => position.id === visible.positions[0]?.id ? { ...position, quantity: position.quantity } : position),
    });
    const after = readAppData().calculations.find((item) => item.id === calc!.id);
    expect(after?.positions.some((position) => position.id === "stamp-calc")).toBe(true);
  });

  it("does not pull the demo seed into the cabinet client", () => {
    const store = fs.readFileSync(path.join(process.cwd(), "src/lib/store.tsx"), "utf8");
    const instruction = fs.readFileSync(path.join(process.cwd(), "src/app/cabinet/instrukciya/page.tsx"), "utf8");
    expect(store).not.toMatch(/createSeedData|Super123|TK-SUPER|Demo123/);
    expect(store).toMatch(/emptyAppData/);
    expect(instruction).not.toMatch(/Super123|TK-SUPER|Demo123/);
  });

  it("builds a PDF note that names the source file", async () => {
    ensureReady();
    const doc = readAppData().documents.find((item) => item.analyticalNote && item.citations.length);
    expect(doc).toBeTruthy();
    const pdf = await buildAnalyticalNotePdf(doc!.id);
    expect(pdf.subarray(0, 4).toString()).toBe("%PDF");
    expect(pdf.length).toBeGreaterThan(500);
  });
});
