import { beforeEach, describe, expect, it } from "vitest";
import { closeDb, ensureReady, mutateAppData, readAppData } from "@/server/db";
import {
  createManualProcurement,
  createProcurementSchedule,
  ensureProcurementChain,
  recalculateGprSchedule,
  sendProcurementToCalculation,
  updateCalculation,
} from "@/server/repo";
import "./setup";

describe("work core on a procurement", () => {
  beforeEach(() => {
    closeDb();
    ensureReady();
  });

  it("leaves a tender without an estimate explicitly empty", () => {
    const created = createManualProcurement("u-ruk", { title: "133 Ремонт контейнеров в г. Дудинка", region: "Таймыр" });
    sendProcurementToCalculation("u-ruk", created.id);
    const draft = readAppData().calculations.find((item) => item.procurementId === created.id && item.kind === "resource_draft");
    expect(draft?.workQuote?.lines).toEqual([]);
    expect(draft?.workQuote?.note).toMatch(/нет распознанных работ/);
    expect(draft?.positions ?? []).toHaveLength(0);
  });

  it("prices the works, packages the schedule and fills the cash plan", () => {
    const created = createManualProcurement("u-ruk", { title: "173621 Комплексный ремонт дебаркадера", region: "Таймыр" });
    const procurement = readAppData().procurements.find((item) => item.id === created.id)!;
    mutateAppData((data) => {
      data.documents.unshift({
        id: "doc-debarkader",
        orgId: procurement.orgId,
        procurementId: created.id,
        title: "Смета",
        fileName: "smeta.xlsx",
        fileType: "xlsx",
        category: "estimate",
        status: "gotovo",
        versions: [],
        analyticalNote: "Оплата работ: аванс 20% в течение 10 дней.",
        citations: [],
        highlights: [],
        uploadedBy: "u-ruk",
        uploadedAt: new Date().toISOString(),
        storedPath: "uploads/test-debarkader.xlsx",
        estimatePositions: [
          { id: "paint", code: "ФЕР15-04", name: "Окраска стен дебаркадера", unit: "м2", quantity: 80, rate: 900, isWorkItem: true, sectionName: "Отделка", workName: "Окраска стен дебаркадера" },
          { id: "crew", code: "БР", name: "Маляр", unit: "чел", quantity: 3, rate: 0, rateMissing: true, resourceKind: "labor", sectionName: "Отделка", workName: "Окраска стен дебаркадера" },
          { id: "hours", code: "ЗТ", name: "Затраты труда рабочих", unit: "чел.-ч", quantity: 132, rate: 0, rateMissing: true, resourceKind: "labor", laborHours: 132, sectionName: "Отделка", workName: "Окраска стен дебаркадера" },
          { id: "paint-can", code: "ФССЦ", name: "Краска", unit: "кг", quantity: 40, rate: 500, resourceKind: "material", sectionName: "Отделка", workName: "Окраска стен дебаркадера" },
          { id: "price", code: "ПР", name: "Прейскурант на продукцию ООО Норильский обеспечивающий комплекс раздел 5", unit: "тн", quantity: 342228, rate: 4, resourceKind: "material" },
          { id: "back", code: "М", name: "Возврат: Доска", unit: "м3", quantity: 2, rate: 1000, resourceKind: "material" },
        ],
      });
      return data;
    });
    sendProcurementToCalculation("u-ruk", created.id);
    ensureProcurementChain("u-ruk", created.id);
    const draft = readAppData().calculations.find((item) => item.procurementId === created.id && item.kind === "resource_draft")!;
    const finish = draft.workQuote?.lines.find((line) => line.name === "Покрытия и отделка");
    const hourRate = draft.resourceScheduleParams?.personHourRate ?? 0;
    const district = draft.northern?.applicable === false ? 1 : (draft.resourceScheduleParams?.districtCoefficient ?? 1);
    expect(finish?.origin).toBe("general_norm");
    expect(finish?.amount).toBe(132 * hourRate * (district > 0 ? district : 1));
    expect(draft.workQuote?.lines.some((line) => line.name === "Субподряд")).toBe(true);
    expect(draft.workQuote?.lines.some((line) => /Прейскурант|Возврат|Бригада ·/.test(line.name))).toBe(false);
    expect(draft.costSummary?.C0 ?? 0).not.toBe(finish?.amount);

    createProcurementSchedule("u-ruk", created.id);
    const saved = readAppData();
    const schedule = saved.schedules.find((item) => item.procurementId === created.id)!;
    expect(schedule.stages.some((stage) => /Бригада ·|Указать технику|Указать транспорт|Прейскурант/.test(stage.name))).toBe(false);
    const paint = schedule.stages.find((stage) => /окраска|покрытия/iu.test(stage.name));
    expect(paint?.durationDays).toBe(Math.ceil(132 / (3 * 11 * 2)));
    expect(paint?.resources?.some((resource) => /Прейскурант|Возврат/.test(resource.name))).toBe(false);
    const money = saved.moneyPlans.find((item) => item.procurementId === created.id)!;
    expect(money.payments.some((payment) => payment.origin === "contract" && payment.type === "avans")).toBe(true);
    expect(money.payments.some((payment) => payment.origin === "gpr" && payment.amount === finish?.amount)).toBe(true);
    expect(money.payments.some((payment) => /Прейскурант|Возврат/.test(payment.title))).toBe(false);

    updateCalculation("u-ruk", draft.id, {
      positions: draft.positions.map((position) => position.laborHours === 132 ? { ...position, laborHours: 10, quantity: 10 } : position),
    });
    const quoted = readAppData().calculations.find((item) => item.id === draft.id)!;
    const quotedDistrict = quoted.northern?.applicable === false ? 1 : (quoted.resourceScheduleParams?.districtCoefficient ?? 1);
    const quotedRate = (quoted.resourceScheduleParams?.personHourRate ?? 0) * (quotedDistrict > 0 ? quotedDistrict : 1);
    expect(quoted.workQuote?.lines.find((line) => line.name === "Покрытия и отделка")?.amount).toBe(10 * quotedRate);

    mutateAppData((data) => {
      const plan = data.moneyPlans.find((item) => item.procurementId === created.id)!;
      plan.payments = [{ id: "stale", type: "spisanie", title: "Старый расход", amount: 1, date: "2026-12-04", week: 49, month: 12, origin: "gpr" }];
      return data;
    });
    recalculateGprSchedule("u-ruk", schedule.id);
    const rebuilt = readAppData().moneyPlans.find((item) => item.procurementId === created.id)!.payments;
    expect(rebuilt.some((payment) => payment.id === "stale")).toBe(false);
    expect(rebuilt.some((payment) => payment.origin === "contract" && payment.type === "avans")).toBe(true);
    expect(rebuilt.some((payment) => payment.origin === "gpr" && payment.amount === 10 * quotedRate)).toBe(true);

    mutateAppData((data) => {
      const plan = data.moneyPlans.find((item) => item.procurementId === created.id)!;
      plan.payments = [{ id: "keep", type: "spisanie", title: "Корректировка", amount: 7, date: "2026-12-06", week: 49, month: 12, origin: "manual" }];
      return data;
    });
    recalculateGprSchedule("u-obj", schedule.id);
    expect(readAppData().moneyPlans.find((item) => item.procurementId === created.id)!.payments.map((payment) => payment.id)).toEqual(["keep"]);
  });

  it("does not rewrite the money plan for a role without the money section", () => {
    const created = createManualProcurement("u-ruk", { title: "График без права на деньги", region: "Ямал" });
    sendProcurementToCalculation("u-ruk", created.id);
    ensureProcurementChain("u-ruk", created.id);
    createProcurementSchedule("u-ruk", created.id);
    const sentinel = {
      id: "pay-hand",
      type: "spisanie" as const,
      title: "Корректировка кассы",
      amount: 50,
      date: "2026-12-06",
      week: 49,
      month: 12,
      origin: "manual" as const,
    };
    mutateAppData((data) => {
      const plan = data.moneyPlans.find((item) => item.procurementId === created.id)!;
      plan.payments = [sentinel];
      const schedule = data.schedules.find((item) => item.procurementId === created.id)!;
      schedule.stages = [{
        id: "gs-paint",
        name: "Окраска",
        start: "2026-12-05",
        end: "2026-12-06",
        sequence: 1,
        resources: [{ id: "mat", kind: "material", name: "Краска", unit: "кг", quantity: 40, rate: 500, quantityBasis: "material_qty" }],
      }];
      return data;
    });
    createProcurementSchedule("u-obj", created.id);
    const payments = readAppData().moneyPlans.find((item) => item.procurementId === created.id)!.payments;
    expect(payments).toEqual([sentinel]);
  });
});
