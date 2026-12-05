import { beforeEach, describe, expect, it } from "vitest";
import { PATCH as patchGpr } from "@/app/api/gpr/route";
import { PATCH as patchRaschety } from "@/app/api/raschety/route";
import { POST as postZakupki } from "@/app/api/zakupki/route";
import { aggregateLaborHours } from "@/lib/work-core";
import { createSession } from "@/server/auth";
import { closeDb, ensureReady, mutateAppData, readAppData } from "@/server/db";
import { createManualProcurement } from "@/server/repo";
import "./setup";

/** OCR local-estimate shapes: cipher, multiplier unit, quantity, truncated name. No customer title and no document sum from production. */
const WORKS: Array<[string, string, string, number, string, string]> = [
  ["w1", "09-03-002-05", "1т", 3.7, "Конструкции", "Монтаж колонн одноэтажных и многоэтажных зданий и"],
  ["w2", "09-03-002-12", "1т", 2.3, "Конструкции", "Монтаж балок, ригелей перекрытия, покрытия и под установку"],
  ["w3", "09-05-002-02", "10 т", 0.23, "Конструкции", "Электродуговая сварка при монтаже зданий. Электродуговая"],
  ["w4", "09-03-015-01", "1т", 4.77, "Конструкции", "Монтаж прогонов при шаге ферм до 12 м при высоте здания: до"],
  ["w5", "09-02-002-03", "1т", 8.4, "Конструкции", "Защита листовой сталью: на сварке бункеров металлических -"],
  ["w6", "09-03-014-01", "1т", 0.87, "Конструкции", "Монтаж связей и распорок из одиночных и парных уголков,"],
  ["w7", "09-04-006-01", "1т", 1.94, "Конструкции", "Монтаж ограждающих конструкций стен, монтаж фахверка"],
  ["w8", "09-04-317-01", "100 м2", 1.4984, "Конструкции", "Монтаж ограждающих конструкций галерей по металлическому"],
  ["w9", "09-05-306-01", "1т", 0.42, "Конструкции", "Монтаж на сварке мелких металлоконструкций весом до: 20 кг -"],
  ["w10", "09-04-011-01", "1т", 0.86, "Конструкции", "Монтаж каркасов ворот большепролетных зданий, ангаров и др."],
  ["w11", "09-03-030-01", "1т", 5.72, "Конструкции", "Монтаж площадок с настилом и ограждением из листовой,"],
  ["w12", "09-03-029-01", "1т", 0.62, "Конструкции", "Монтаж лестниц прямолинейных и криволинейных, пожарных с"],
  ["w13", "01-01-013-02", "1000 м3", 0.2284, "Грунт", "Разработка грунта с погрузкой на автомобили-самосвалы"],
  ["w14", "01-02-057-03", "100 м3", 1.352, "Грунт", "Разработка грунта вручную в траншеях глубиной до 2 м без"],
  ["w15", "07-05-030-11", "100 шт", 0.04, "Опоры", "Установка мелких конструкций (подоконников, сливов,"],
  ["w16", "08-01-002-02", "1 м3", 160.7, "Основание", "Устройство основания под фундаменты: щебеночного"],
  ["w17", "06-01-001-01", "100 м3", 0.159, "Плита", "Устройство бетонной подготовки"],
  ["w18", "06-01-001-16", "100 м3", 1.049, "Плита", "Устройство бетонной подготовки и фундаментов общего"],
  ["w19", "06-01-015-03", "1т", 0.174, "Плита", "Установка анкерных болтов: при бетонировании со связями из"],
  ["w20", "06-01-013-01", "100 м2", 0.027, "Плита", "Устройство подливки толщиной 20 мм"],
  ["w21", "13-03-002-11", "100 м2", 13.5073, "Защита", "Огрунтовка металлических поверхностей за один раз:"],
  ["w22", "11-01-011-01", "100 м2", 0.99, "Полы", "Устройство стяжек: цементных толщиной 20 мм"],
  ["w23", "11-01-015-01", "100 м2", 0.99, "Полы", "Устройство покрытий: бетонных толщиной 30 мм"],
  ["w24", "11-01-004-06", "100 м2", 0.99, "Полы", "Устройство гидроизоляции обмазочной"],
  ["w25", "12-01-002-09", "100 м2", 1.2017, "Кровля", "Устройство кровель плоских из наплавляемых материалов: в два"],
  ["w26", "12-01-004-09", "100 м", 0.1296, "Кровля", "Устройство примыканий с применением рулонного кровельного"],
  ["w27", "12-01-017-01", "100 м2", 0.2642, "Кровля", "Устройство выравнивающих стяжек цементно-песчаных:"],
  ["w28", "15-04-007-01", "100 м2", 0.9483, "Стены", "Окраска водно-дисперсионными акриловыми составами"],
  ["w29", "15-02-016-03", "100 м2", 0.9483, "Стены", "Оштукатуривание поверхностей цементно-известковым или"],
  ["w30", "15-06-001-05", "100 м2", 0.2223, "Стены", "Оклейка обоями стен по листовым материалам, гипсобетонным"],
  ["w31", "26-01-301-01", "1 м3", 26.75, "Кровля", "Заполнение каркасов стен минераловатными плитами"],
  ["w32", "26-01-055-02", "100 м2", 7.2674, "Кровля", "Установка пароизоляционного слоя из пленки полиэтиленовой"],
  ["w33", "10-01-047-01", "100 м2", 0.0246, "Двери", "Установка блоков из ПХВ в наружных и внутренних дверных"],
  ["w34", "10-04-020-02", "100 м2", 0.2125, "Стены", "Устройство металлического каркаса под облицовку: стен"],
  ["w35", "20-02-017-07", "1 шт", 1, "Полы", "Установка люков"],
  ["w36", "46-07-122-01", "м", 0.2512, "Кровля", "Гидроизоляция полиуретановым герметиком без уплотнения"],
  ["w37", "53-20-01", "100 м3", 0.1782, "Стены", "Кладка отдельных участков стен из кирпича: наружных простых"],
  ["w38", "61-28-01", "100 м2", 0.0777, "Кровля", "Устройство основания под штукатурку из металлической сетки:"],
  ["w39", "62-42-02", "100 м2", 0.9483, "Стены", "Протравка цементной штукатурки нейтрализующим раствором"],
  ["w40", "08-02-007-01", "1т", 0.14392, "Стены", "Армирование кладки стен и других конструкций"],
];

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

describe("OCR estimate without line rates", () => {
  beforeEach(() => {
    closeDb();
    ensureReady();
  });

  it("prices GESN lines by chapter and unit, phases the schedule and spends from the graph", async () => {
    const withHours = WORKS.filter((row) => aggregateLaborHours(row[5], row[4], row[2], row[3], row[1]) > 0);
    expect(withHours.length).toBe(WORKS.length);
    expect(withHours.length / WORKS.length).toBeGreaterThanOrEqual(0.9);

    const created = createManualProcurement("u-super", { title: "Ремонт здания, смета без ставок строк", region: "Север" });
    const procurement = readAppData().procurements.find((item) => item.id === created.id)!;
    mutateAppData((data) => {
      data.documents.unshift({
        id: "doc-ocr-lsr",
        orgId: procurement.orgId,
        procurementId: created.id,
        title: "Локальная смета",
        fileName: "lsr.pdf",
        fileType: "pdf",
        category: "estimate",
        status: "gotovo",
        versions: [],
        analyticalNote: "Оплата по актам выполненных работ.",
        citations: [],
        highlights: [],
        uploadedBy: "u-super",
        uploadedAt: new Date().toISOString(),
        storedPath: "uploads/lsr.pdf",
        analysis: {
          vendor: "Смета заказчика",
          region: "",
          zone: "",
          estimateNumber: "",
          workName: "Общестроительные работы",
          basis: "OCR",
          priceLevel: "",
          costThousand: 100,
          positionCount: WORKS.length,
          profileMatch: false,
        },
        estimatePositions: [
          ...WORKS.map((row) => ({
            id: row[0],
            code: row[1],
            name: row[5],
            unit: row[2],
            quantity: row[3],
            rate: 0,
            rateMissing: true,
            isWorkItem: true,
            sectionName: row[4],
            workName: row[5],
          })),
          { id: "mat-sheet", code: "01-9910-011", name: "Профнастил оцинкованный", unit: "м2", quantity: 20, rate: 0, rateMissing: true, resourceKind: "material" as const, sectionName: "Конструкции", workName: "Монтаж ограждающих конструкций галерей по металлическому" },
          { id: "mat-paint", code: "ЛКМ-1", name: "Материал лакокрасочный", unit: "кг", quantity: 12, rate: 0, rateMissing: true, resourceKind: "material" as const, sectionName: "Защита", workName: "Огрунтовка металлических поверхностей за один раз:" },
        ],
      });
      return data;
    });

    expect((await postZakupki(asUser("u-super", "/api/zakupki", "POST", { action: "sendToCalculation", id: created.id }))).status).toBe(200);
    expect((await postZakupki(asUser("u-super", "/api/zakupki", "POST", { action: "ensureChain", id: created.id }))).status).toBe(200);

    const draftId = readAppData().procurements.find((item) => item.id === created.id)!.calculationId!;
    const priced = await patchRaschety(asUser("u-super", "/api/raschety", "PATCH", {
      id: draftId,
      recomputeCost: true,
      costPatch: { useResourceScheduleEconomics: true, profitMethod: "markup", profitRate: 0.4 },
    }));
    expect(priced.status).toBe(200);
    const draft = readAppData().calculations.find((item) => item.id === draftId)!;
    const lines = draft.workQuote?.lines ?? [];
    const quoteTotal = lines.reduce((sum, line) => sum + (line.amount ?? 0), 0);
    const worksInDraft = draft.positions.filter((position) => position.isWorkItem);
    const pricedWorks = worksInDraft.filter((position) => aggregateLaborHours(position.name, position.sourceSectionName ?? "", position.unit, position.quantity, position.code) > 0);
    expect(worksInDraft.length).toBe(WORKS.length);
    expect(pricedWorks.length / worksInDraft.length).toBeGreaterThanOrEqual(0.9);
    expect(quoteTotal).toBeGreaterThan(0);
    expect(lines.some((line) => line.origin === "general_norm")).toBe(true);
    expect(lines.some((line) => (line.customerEstimateAmount ?? 0) > 0 && line.note.includes("оценка (итог сметы заказчика)"))).toBe(true);
    expect(draft.workQuote?.customerEstimateNote).toMatch(/итога сметы заказчика/);

    const scheduleId = readAppData().procurements.find((item) => item.id === created.id)!.gprId!;
    expect((await patchGpr(asUser("u-super", "/api/gpr", "PATCH", { id: scheduleId, action: "recalculateSchedule" }))).status).toBe(200);
    const schedule = readAppData().schedules.find((item) => item.id === scheduleId)!;
    expect(schedule.stages.length).toBeLessThan(12);
    expect(schedule.stages.map((stage) => stage.name)).toEqual(expect.arrayContaining(["Земляные работы", "Конструкции", "Покрытия и отделка"]));
    expect(schedule.stages.every((stage) => (stage.durationDays ?? 0) >= 1)).toBe(true);
    const first = [...schedule.stages].sort((left, right) => left.start.localeCompare(right.start))[0]!;
    const last = [...schedule.stages].sort((left, right) => right.end.localeCompare(left.end))[0]!;
    const spanDays = (Date.parse(`${last.end}T00:00:00Z`) - Date.parse(`${first.start}T00:00:00Z`)) / 86400000;
    expect(spanDays).toBeGreaterThan(7);
    expect(new Set(schedule.stages.map((stage) => stage.start)).size).toBeGreaterThan(1);

    const moneyResponse = await postZakupki(asUser("u-super", "/api/zakupki", "POST", { action: "ensureMoney", id: created.id }));
    expect(moneyResponse.status).toBe(200);
    const body = await moneyResponse.json() as { data: { procurements: Array<{ id: string; moneyId?: string }>; moneyPlans: Array<{ id: string; payments: Array<{ origin?: string; amount: number; type: string }> }> } };
    const card = body.data.procurements.find((item) => item.id === created.id)!;
    const plan = body.data.moneyPlans.find((item) => item.id === card.moneyId);
    expect(plan?.payments.some((payment) => payment.origin === "gpr" && payment.amount > 0)).toBe(true);
    expect(plan?.payments.some((payment) => payment.origin === "contract" && payment.type === "avans")).toBe(false);
  });
});
