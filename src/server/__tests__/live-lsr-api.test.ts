import { beforeEach, describe, expect, it } from "vitest";
import { createSession } from "@/server/auth";
import { closeDb, ensureReady, mutateAppData, readAppData } from "@/server/db";
import { createManualProcurement } from "@/server/repo";
import { PATCH as patchGpr } from "@/app/api/gpr/route";
import { PATCH as patchRaschety } from "@/app/api/raschety/route";
import { POST as postZakupki } from "@/app/api/zakupki/route";
import "./setup";

function asUser(userId: string, path: string, method: string, body: unknown) {
  return new Request(`http://local${path}`, {
    method,
    headers: {
      authorization: `Bearer ${createSession(userId)}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

describe("live LSR through the same buttons as the cabinet", () => {
  beforeEach(() => {
    closeDb();
    ensureReady();
  });

  it("prices a pier repair without labor hours, builds phase dates and opens a money plan", async () => {
    const created = createManualProcurement("u-super", { title: "173621 Комплексный ремонт дебаркадера", region: "Таймыр" });
    const procurement = readAppData().procurements.find((item) => item.id === created.id)!;
    mutateAppData((data) => {
      data.documents.unshift({
        id: "doc-debarkader-lsr",
        orgId: procurement.orgId,
        procurementId: created.id,
        title: "ЛСР ремонт дебаркадера",
        fileName: "lsr-debarkader.xlsx",
        fileType: "xlsx",
        category: "estimate",
        status: "gotovo",
        versions: [],
        analyticalNote: "Оплата: аванс в течение 10 дней 30% от цены договора.",
        citations: [],
        highlights: [],
        uploadedBy: "u-super",
        uploadedAt: new Date().toISOString(),
        storedPath: "uploads/lsr-debarkader.xlsx",
        estimatePositions: [
          { id: "roof", code: "ФЕР12-01", name: "Устройство кровли", unit: "м2", quantity: 200, rate: 1500, isWorkItem: true, sectionName: "Кровля", workName: "Устройство кровли" },
          { id: "floor", code: "ФЕР11-01", name: "Устройство полов", unit: "м2", quantity: 80, rate: 900, isWorkItem: true, sectionName: "Дебаркадер. Полы", workName: "Устройство полов" },
          { id: "akz", code: "ФЕР13-01", name: "Антикоррозионная защита металлоконструкций", unit: "м2", quantity: 40, rate: 0, rateMissing: true, isWorkItem: true, sectionName: "АКЗ", workName: "Антикоррозионная защита металлоконструкций" },
          { id: "steel", code: "ФЕР09-01", name: "Монтаж металлоконструкций", unit: "т", quantity: 12, rate: 80000, isWorkItem: true, sectionName: "Конструкции", workName: "Монтаж металлоконструкций" },
        ],
      });
      return data;
    });

    const sent = await postZakupki(asUser("u-super", "/api/zakupki", "POST", { action: "sendToCalculation", id: created.id }));
    expect(sent.status).toBe(200);
    const chained = await postZakupki(asUser("u-super", "/api/zakupki", "POST", { action: "ensureChain", id: created.id }));
    expect(chained.status).toBe(200);

    const draftId = readAppData().procurements.find((item) => item.id === created.id)!.calculationId!;
    const priced = await patchRaschety(asUser("u-super", "/api/raschety", "PATCH", {
      id: draftId,
      recomputeCost: true,
      costPatch: { useResourceScheduleEconomics: true, profitMethod: "markup", profitRate: 0.4 },
    }));
    expect(priced.status).toBe(200);
    const draft = readAppData().calculations.find((item) => item.id === draftId)!;
    const lines = draft.workQuote?.lines ?? [];
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((line) => line.origin !== "unpriced" && (line.amount ?? 0) > 0)).toBe(true);
    expect(lines.some((line) => line.origin === "estimate" || line.origin === "general_norm")).toBe(true);
    expect(lines.reduce((sum, line) => sum + (line.amount ?? 0), 0)).toBeGreaterThan(0);
    expect(lines.some((line) => /Прейскурант|Возврат|Бригада ·/.test(line.name))).toBe(false);

    const scheduleId = readAppData().procurements.find((item) => item.id === created.id)!.gprId!;
    const rebuilt = await patchGpr(asUser("u-super", "/api/gpr", "PATCH", { id: scheduleId, action: "recalculateSchedule" }));
    expect(rebuilt.status).toBe(200);
    const schedule = readAppData().schedules.find((item) => item.id === scheduleId)!;
    expect(schedule.stages.map((stage) => stage.name)).toEqual(expect.arrayContaining(["Конструкции", "Покрытия и отделка"]));
    expect(schedule.stages.every((stage) => (stage.durationDays ?? 0) >= 1)).toBe(true);
    const starts = schedule.stages.map((stage) => stage.start);
    expect(new Set(starts).size).toBeGreaterThan(1);
    expect(schedule.stages.some((stage) => stage.end > stage.start || schedule.stages.some((other) => other.start > stage.start))).toBe(true);
    expect(schedule.stages.some((stage) => /Бригада ·|Указать технику|Указать транспорт/.test(stage.name))).toBe(false);

    const moneyResponse = await postZakupki(asUser("u-super", "/api/zakupki", "POST", { action: "ensureMoney", id: created.id }));
    expect(moneyResponse.status).toBe(200);
    const body = await moneyResponse.json() as { data: { procurements: Array<{ id: string; moneyId?: string }>; moneyPlans: Array<{ id: string; payments: Array<{ origin?: string; amount: number; type: string }> }> } };
    const card = body.data.procurements.find((item) => item.id === created.id)!;
    const plan = body.data.moneyPlans.find((item) => item.id === card.moneyId);
    expect(plan).toBeTruthy();
    expect(plan!.payments.some((payment) => payment.origin === "gpr" && payment.amount > 0)).toBe(true);
    expect(plan!.payments.some((payment) => payment.origin === "contract" && payment.type === "avans" && payment.amount > 0)).toBe(true);
  });

  it("shows the empty-tender note after the recalculate button", async () => {
    const created = createManualProcurement("u-super", { title: "133 Ремонт контейнеров в г. Дудинка", region: "Таймыр" });
    expect((await postZakupki(asUser("u-super", "/api/zakupki", "POST", { action: "sendToCalculation", id: created.id }))).status).toBe(200);
    const draftId = readAppData().procurements.find((item) => item.id === created.id)!.calculationId!;
    const priced = await patchRaschety(asUser("u-super", "/api/raschety", "PATCH", {
      id: draftId,
      recomputeCost: true,
      costPatch: { useResourceScheduleEconomics: true },
    }));
    expect(priced.status).toBe(200);
    const draft = readAppData().calculations.find((item) => item.id === draftId)!;
    expect(draft.positions).toHaveLength(0);
    expect(draft.workQuote?.lines).toEqual([]);
    expect(draft.workQuote?.note).toMatch(/нет распознанных работ/);
  });
});
