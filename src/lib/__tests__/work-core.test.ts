import { describe, expect, it } from "vitest";
import { mergeStageResources } from "@/lib/resource-merge";
import {
  aggregateLaborHours,
  buildWorkQuote,
  customerWorkNormLabor,
  isNormativeSchedule,
  packageLooseWorks,
  planCashEvents,
  purchaseMaterials,
} from "@/lib/work-core";
import type { GprStage } from "@/lib/types";

describe("work core", () => {
  it("states that an empty tender has nothing to price", () => {
    const quote = buildWorkQuote([]);
    expect(quote.lines).toHaveLength(0);
    expect(quote.note).toMatch(/нет распознанных работ/);
  });

  it("prices works from a customer rate, a norm and a subcontract, and drops the price list from materials", () => {
    const quote = buildWorkQuote([
      { id: "w1", code: "ФЕР01-01", name: "Планировка площадки бульдозерами", unit: "м2", quantity: 100, rate: 0, rateMissing: true, isWorkItem: true, customerRate: 450 },
      { id: "h1", code: "ЗТ", name: "Затраты труда рабочих", unit: "чел.-ч", quantity: 80, rate: 0, resourceKind: "labor", laborHours: 80, sourceWorkName: "Планировка площадки бульдозерами" },
      { id: "w2", code: "ФЕР15", name: "Окраска стен", unit: "м2", quantity: 40, rate: 0, rateMissing: true, isWorkItem: true, customerRate: 0 },
      { id: "pl", code: "ПР-5", name: "Прейскурант на продукцию ООО Норильский обеспечивающий комплекс, раздел 5, табл.5.1, п4", unit: "тн", quantity: 342228, rate: 0, customerRate: 12, resourceKind: "material" },
      { id: "back", code: "М-1", name: "Возврат: Щебень", unit: "м3", quantity: 10, rate: 20, resourceKind: "material" },
      { id: "mat", code: "ФССЦ-1", name: "Краска масляная", unit: "кг", quantity: 25, rate: 0, resourceKind: "material", sourceWorkName: "Окраска стен" },
      { id: "crew", code: "БР", name: "Бригада · Окраска", unit: "чел", quantity: 4, rate: 0, resourceKind: "labor" },
    ], { personHourRate: 500 });

    const earth = quote.lines.find((line) => line.name === "Земляные работы");
    expect(earth?.origin).toBe("general_norm");
    expect(earth?.amount).toBe(80 * 500);
    const finish = quote.lines.find((line) => line.name === "Покрытия и отделка");
    expect(finish?.origin).toBe("general_norm");
    expect(finish?.amount).toBe(40 * 0.4 * 500);
    expect(finish?.note).toMatch(/укрупнённая норма/);
    const sub = quote.lines.find((line) => line.name === "Субподряд");
    expect(sub?.origin).toBe("subcontract");
    expect(sub?.amount).toBe(342228 * 12);
    expect(quote.lines.some((line) => /Бригада ·|Возврат/.test(line.name))).toBe(false);

    const bought = purchaseMaterials({
      positions: [
        { id: "pl", code: "ПР", name: "Прейскурант на продукцию", unit: "тн", quantity: 10, rate: 1, resourceKind: "material" },
        { id: "back", code: "М", name: "Возврат: Щебень", unit: "м3", quantity: 3, rate: 1, resourceKind: "material" },
        { id: "mat", code: "ФССЦ", name: "Краска масляная", unit: "кг", quantity: 25, rate: 0, resourceKind: "material" },
      ],
    });
    expect(bought.map((row) => row.name)).toEqual(["Краска масляная"]);
  });

  it("builds a phase schedule with a crew resource and a date from the start", () => {
    const stages = packageLooseWorks({
      anchor: "2026-12-04",
      weekendDays: [],
      shiftsPerDay: 2,
      hoursPerShift: 11,
      positions: [
        { id: "w1", code: "ФЕР", name: "Планировка площадки", unit: "м2", quantity: 100, rate: 0, isWorkItem: true, laborHours: 220 },
        { id: "c1", code: "БР", name: "Машинист бульдозера", unit: "чел", quantity: 2, rate: 0, resourceKind: "labor", sourceWorkName: "Планировка площадки" },
        { id: "e1", code: "МШ", name: "Бульдозер", unit: "маш", quantity: 1, rate: 3000, resourceKind: "equipment", sourceWorkName: "Планировка площадки" },
        { id: "w2", code: "ФЕР", name: "Окраска фасада", unit: "м2", quantity: 10, rate: 0, isWorkItem: true },
        { id: "stub", code: "X", name: "Указать транспорт · Планировка", unit: "ед", quantity: 1, rate: 0, resourceKind: "bus", sourceWorkName: "Планировка площадки" },
      ],
    });
    expect(stages.map((stage) => stage.name)).toEqual(["Земляные работы", "Покрытия и отделка"]);
    expect(stages.some((stage) => /Бригада ·|Указать транспорт/.test(stage.name))).toBe(false);
    const earth = stages[0]!;
    expect(earth.durationDays).toBe(Math.ceil(220 / (2 * 11 * 2)));
    expect(earth.start).toBe("2026-12-04");
    expect(earth.end > earth.start).toBe(true);
    expect(earth.resources?.some((resource) => resource.name === "Машинист бульдозера" && resource.kind === "labor")).toBe(true);
    expect(earth.resources?.some((resource) => resource.name === "Бульдозер")).toBe(true);
    expect(earth.resources?.some((resource) => /Указать/.test(resource.name))).toBe(false);
    expect(stages[1]?.dependsOn).toBe(earth.id);
    expect(stages[1]?.durationDays).toBe(Math.ceil((10 * 0.4) / (4 * 11 * 2)));
    expect(stages[1]?.start > earth.start).toBe(true);
  });

  it("does not treat a roadbed as a floor or demolition as installation", () => {
    expect(aggregateLaborHours("Земляное полотно", "", "м3", 100)).toBe(150);
    expect(aggregateLaborHours("Устройство полосы", "Дороги", "м2", 100)).toBe(0);
    expect(aggregateLaborHours("Устройство полов", "Дебаркадер. Полы", "м2", 80)).toBe(72);
    expect(aggregateLaborHours("Демонтаж металлоконструкций", "", "т", 2)).toBe(16);
    expect(aggregateLaborHours("Разборка металлоконструкций", "", "м2", 10)).toBe(3.5);
    expect(aggregateLaborHours("Монтаж металлоконструкций", "", "т", 2)).toBe(32);
    expect(aggregateLaborHours("Монтаж сборно-разборных металлоконструкций", "Сборно-разборные конструкции", "т", 2)).toBe(32);
    expect(aggregateLaborHours("Планировка поля", "", "м2", 100)).toBe(12);
    expect(aggregateLaborHours("Устройство поля фильтрации", "", "м2", 100)).toBe(0);
    expect(aggregateLaborHours("Стяжка в полах", "", "м2", 10)).toBe(9);
    expect(aggregateLaborHours("Заделка полами", "", "м2", 10)).toBe(9);
    expect(aggregateLaborHours("Основание по полам", "", "м2", 10)).toBe(9);
    expect(aggregateLaborHours("Монтаж колонн одноэтажных и многоэтажных зданий и", "Монтаж колонн", "1т", 3.7, "09-03-002-05")).toBe(59.2);
    expect(aggregateLaborHours("Устройство полов", "Демонтаж покрытий", "100 м2", 1, "11-01-015-01")).toBe(90);
    expect(aggregateLaborHours("Окраска стен", "Разборка кровли", "100 м2", 1, "15-04-007-01")).toBe(40);
    expect(aggregateLaborHours("Устройство кровель", "Демонтаж", "100 м2", 1, "12-01-002-09")).toBe(110);
    expect(aggregateLaborHours("Электродуговая сварка при монтаже зданий. Электродуговая", "Монтаж конструкций покрытия", "10 т", 0.23, "09-05-002-02")).toBe(36.8);
    expect(aggregateLaborHours("Огрунтовка металлических поверхностей за один раз", "АКЗ", "100 м2", 13.5073, "13-03-002-11")).toBe(540.29);
    expect(aggregateLaborHours("Разработка грунта с погрузкой на автомобили-самосвалы", "Разработка грунта", "1000 м3", 0.2284, "01-01-013-02")).toBe(342.6);
    expect(aggregateLaborHours("Монтаж балок, ригелей перекрытия, покрытия и под установку", "Монтаж конструкций покрытия", "1т", 2.3, "09-03-002-12")).toBe(36.8);
    const beam = packageLooseWorks({
      anchor: "2026-12-05",
      weekendDays: [],
      shiftsPerDay: 2,
      hoursPerShift: 11,
      positions: [
        { id: "beam", code: "09-03-002-12", name: "Монтаж балок, ригелей перекрытия, покрытия и под установку", unit: "1т", quantity: 2.3, rate: 0, rateMissing: true, isWorkItem: true, sourceSectionName: "Монтаж конструкций покрытия" },
      ],
    });
    expect(beam.map((stage) => stage.name)).toEqual(["Конструкции"]);
    expect(beam[0]?.durationDays).toBe(Math.ceil(36.8 / (4 * 11 * 2)));
    const quoted = buildWorkQuote([
      { id: "a", code: "09-03-002-05", name: "Монтаж колонн одноэтажных и многоэтажных зданий и", unit: "1т", quantity: 4, rate: 0, rateMissing: true, isWorkItem: true, sourceDocumentId: "doc-a", sourceSectionName: "Конструкции" },
      { id: "b", code: "11-01-011-01", name: "Устройство стяжек: цементных толщиной 20 мм", unit: "100 м2", quantity: 1, rate: 0, rateMissing: true, isWorkItem: true, sourceDocumentId: "doc-a", sourceSectionName: "Полы" },
    ], { personHourRate: 100, documentTotals: [{ documentId: "doc-a", total: 1000 }] });
    const share = quoted.lines.reduce((sum, line) => sum + (line.customerEstimateAmount ?? 0), 0);
    expect(share).toBeGreaterThan(0);
    expect(quoted.lines.every((line) => line.origin === "general_norm" && (line.amount ?? 0) > 0)).toBe(true);
    expect(quoted.customerEstimateNote).toMatch(/итога сметы заказчика/);
    expect(quoted.lines.some((line) => line.note.includes("оценка (итог сметы заказчика)"))).toBe(true);
    const sectionTrap = buildWorkQuote([
      { id: "floor", code: "11-01-015-01", name: "Устройство полов", unit: "100 м2", quantity: 1, rate: 0, rateMissing: false, isWorkItem: true, sourceSectionName: "Демонтаж покрытий" },
      { id: "paint", code: "15-04-007-01", name: "Окраска стен", unit: "100 м2", quantity: 1, rate: 0, rateMissing: false, isWorkItem: true, sourceSectionName: "Разборка кровли" },
      { id: "roof", code: "12-01-002-09", name: "Устройство кровель", unit: "100 м2", quantity: 1, rate: 0, rateMissing: false, isWorkItem: true, sourceSectionName: "Демонтаж" },
    ], { personHourRate: 100 });
    expect(sectionTrap.lines.map((line) => line.phase)).toEqual(["Покрытия и отделка"]);
    expect(sectionTrap.lines[0]?.amount).toBe(90 * 100 + 40 * 100 + 110 * 100);
    expect(sectionTrap.lines[0]?.origin).toBe("general_norm");

    const stages = packageLooseWorks({
      anchor: "2026-12-05",
      weekendDays: [],
      shiftsPerDay: 2,
      hoursPerShift: 11,
      positions: [
        { id: "bed", code: "ФЕР01", name: "Земляное полотно", unit: "м3", quantity: 100, rate: 0, isWorkItem: true },
        { id: "lane", code: "ФЕР01", name: "Устройство полосы", unit: "м2", quantity: 50, rate: 0, isWorkItem: true, sourceSectionName: "Дороги" },
        { id: "floor", code: "ФЕР11", name: "Устройство полов", unit: "м2", quantity: 80, rate: 0, isWorkItem: true, sourceSectionName: "Дебаркадер. Полы" },
        { id: "demo", code: "ФЕР46", name: "Демонтаж металлоконструкций", unit: "т", quantity: 2, rate: 0, isWorkItem: true },
        { id: "steel", code: "ФЕР09", name: "Монтаж металлоконструкций", unit: "т", quantity: 2, rate: 0, isWorkItem: true },
      ],
    });
    expect(stages.map((stage) => stage.name)).toEqual([
      "Подготовка",
      "Земляные работы",
      "Конструкции",
      "Покрытия и отделка",
    ]);
    expect(stages.find((stage) => stage.name === "Подготовка")?.laborHours).toBe(16);
    expect(stages.find((stage) => stage.name === "Земляные работы")?.laborHours).toBe(156);
    expect(stages.find((stage) => stage.name === "Конструкции")?.laborHours).toBe(32);
    expect(stages.find((stage) => stage.name === "Покрытия и отделка")?.laborHours).toBe(72);
    expect(stages.some((stage) => stage.name === "Прочие работы")).toBe(false);

    const panel = packageLooseWorks({
      anchor: "2026-12-05",
      weekendDays: [],
      shiftsPerDay: 2,
      hoursPerShift: 11,
      positions: [
        { id: "panel", code: "ФЕР09", name: "Монтаж сборно-разборных металлоконструкций", unit: "т", quantity: 2, rate: 0, isWorkItem: true, sourceSectionName: "Сборно-разборные конструкции" },
      ],
    });
    expect(panel.map((stage) => stage.name)).toEqual(["Конструкции"]);
    expect(panel[0]?.laborHours).toBe(32);
    const field = packageLooseWorks({
      anchor: "2026-12-05",
      weekendDays: [],
      shiftsPerDay: 2,
      hoursPerShift: 11,
      positions: [
        { id: "field", code: "ФЕР01", name: "Устройство поля фильтрации", unit: "м2", quantity: 100, rate: 0, isWorkItem: true },
      ],
    });
    expect(field.map((stage) => stage.name)).toEqual(["Земляные работы"]);
    expect(field[0]?.laborHours).toBe(12);
  });

  it("keeps a normative schedule unpackaged and builds cash from the graph, the contract and the fact", () => {
    const normative: GprStage[] = [{
      id: "s",
      name: "Бурение скважин",
      start: "2026-12-01",
      end: "2026-12-20",
      sequence: 1,
      durationBasis: "output_shift",
      durationDays: 10,
      benchmarkSource: "Нормативные часы сметы",
    }];
    expect(isNormativeSchedule(normative)).toBe(true);
    expect(isNormativeSchedule([{ durationBasis: "unconfirmed" }])).toBe(false);
    expect(isNormativeSchedule([{ durationBasis: "output_shift", benchmarkSource: "ГЭСН01-01", durationDays: 3 }])).toBe(true);
    expect(isNormativeSchedule([
      { durationBasis: "unconfirmed" },
      { durationBasis: "unconfirmed" },
      { durationBasis: "unconfirmed" },
      { durationBasis: "output_shift", durationDays: 2, benchmarkSource: "ГЭСН01-01" },
    ])).toBe(false);
    expect(isNormativeSchedule([{ benchmarkSource: "шифр 88-127: бурение" }])).toBe(true);
    expect(isNormativeSchedule([
      { durationNote: "Нужна бригада: вид работ не распознан" },
      { durationBasis: "unconfirmed" },
      { durationBasis: "unconfirmed" },
      { durationBasis: "unconfirmed" },
    ])).toBe(false);
    const undatedHours = [
      { benchmarkSource: "Нормативные часы сметы" },
      { benchmarkSource: "Нормативные часы сметы" },
      { benchmarkSource: "Нормативные часы сметы" },
      { durationBasis: "unconfirmed" as const },
    ];
    expect(isNormativeSchedule(undatedHours)).toBe(true);
    expect(isNormativeSchedule(undatedHours, { undatedLaborHours: false })).toBe(false);
    expect(isNormativeSchedule([
      { name: "Монтаж конструкций", benchmarkSource: "Нормативные часы сметы" },
      { name: "Бурение скважин", benchmarkSource: "Нормативные часы сметы", durationDays: 12 },
    ], { undatedLaborHours: false })).toBe(true);
    expect(isNormativeSchedule([
      { durationNote: "Для срока 30/60/90 сут. нужно 35/18/12 машин" },
    ])).toBe(true);

    const payments = planCashEvents({
      stages: [{
        id: "earth",
        name: "Земляные работы",
        start: "2026-12-04",
        planVolume: 100,
        resources: [
          { id: "eq", kind: "equipment", name: "Бульдозер", quantity: 5, unit: "маш.-ч", rate: 3000 },
          { id: "pl", kind: "material", name: "Прейскурант на продукцию", quantity: 10, unit: "тн", rate: 100 },
        ],
      }],
      contractText: "Оплата: аванс 30% от цены договора.",
      quoteTotal: 10000,
      production: [{ workName: "Земляные работы", fact: 2, plan: 5 }],
      manual: [{ id: "hand", type: "spisanie", title: "Корректировка", amount: 100, date: "2026-12-06", week: 1, month: 12, origin: "manual" }],
    });
    expect(payments.find((row) => row.title.startsWith("Расход: Бульдозер"))).toMatchObject({ amount: 9000, date: "2026-12-04", origin: "gpr" });
    expect(payments.some((row) => /Прейскурант/.test(row.title))).toBe(false);
    expect(payments.find((row) => row.origin === "contract")).toMatchObject({ type: "avans", amount: 3000 });
    expect(payments.find((row) => row.origin === "production")).toMatchObject({ title: "Факт: Земляные работы", amount: 6000 });
    expect(payments.find((row) => row.id === "hand")?.amount).toBe(100);

    const withDays = planCashEvents({
      stages: [{ id: "a", name: "Работы", start: "2026-12-04", laborHours: 10, resources: [] }],
      personHourRate: 100,
      contractText: "Подрядчику выплачивается аванс в течение 10 дней в размере 20%.",
      quoteTotal: 1000,
    });
    expect(withDays.find((row) => row.origin === "contract")).toMatchObject({ amount: 200 });
    expect(withDays.find((row) => row.title === "Расход: Труд")).toMatchObject({ amount: 1000, origin: "gpr" });

    const vatAfter = planCashEvents({
      stages: [{ id: "a", name: "Работы", start: "2026-12-04" }],
      contractText: "Аванс выплачивается после акта. НДС 20%. Неустойка 0,1% за день.",
      quoteTotal: 1000,
    });
    expect(vatAfter.some((row) => row.origin === "contract")).toBe(false);
    const advanceBeforeVat = planCashEvents({
      stages: [{ id: "a", name: "Работы", start: "2026-12-04" }],
      contractText: "НДС 20%. Оплата: аванс 30% от цены. Удержание 5%.",
      quoteTotal: 1000,
    });
    expect(advanceBeforeVat.find((row) => row.origin === "contract")).toMatchObject({ amount: 300 });
    const daysThenPercent = planCashEvents({
      stages: [{ id: "a", name: "Работы", start: "2026-12-04" }],
      contractText: "Подрядчику перечисляется аванс в течение 10 дней 30%.",
      quoteTotal: 1000,
    });
    expect(daysThenPercent.find((row) => row.origin === "contract")).toMatchObject({ amount: 300 });
    const unclear = planCashEvents({
      stages: [{ id: "a", name: "Работы", start: "2026-12-04" }],
      contractText: "Аванс по графику, индекс 15%. Пеня 0,1% за день.",
      quoteTotal: 1000,
    });
    expect(unclear.some((row) => row.origin === "contract")).toBe(false);
  });

  it("does not price the same labor hours twice and keeps a second purchase of the same material", () => {
    const quote = buildWorkQuote([
      { id: "w", code: "ФЕР", name: "Планировка площадки", unit: "м2", quantity: 10, rate: 0, isWorkItem: true, laborHours: 80, sourceWorkName: "Планировка площадки" },
      { id: "h", code: "ЗТ", name: "Затраты труда рабочих", unit: "чел.-ч", quantity: 80, rate: 0, laborHours: 80, resourceKind: "labor", sourceWorkName: "Планировка площадки" },
    ], { personHourRate: 10 });
    expect(quote.lines[0]?.amount).toBe(800);

    const bought = purchaseMaterials({
      stages: [{ name: "Земляные работы", start: "2026-12-04", resources: [{ id: "r1", sourceKey: "paint-a", kind: "material", name: "Краска", unit: "кг", quantity: 40 }] }],
      positions: [
        { id: "paint-a", code: "М", name: "Краска", unit: "кг", quantity: 40, rate: 0, resourceKind: "material" },
        { id: "paint-b", code: "М", name: "Краска", unit: "кг", quantity: 15, rate: 0, resourceKind: "material", sourceWorkName: "Отделка" },
      ],
    });
    expect(bought.find((row) => row.name === "Краска")?.quantity).toBe(55);

    const merged = purchaseMaterials({
      stages: [{ name: "Отделка", start: "2026-12-10", resources: [{ id: "r", sourceKey: "paint-a", kind: "material", name: "Краска", unit: "кг", quantity: 55 }] }],
      positions: [
        { id: "paint-a", code: "М", name: "Краска", unit: "кг", quantity: 40, rate: 0, resourceKind: "material" },
        { id: "paint-b", code: "М", name: "Краска", unit: "кг", quantity: 15, rate: 0, resourceKind: "material" },
      ],
    });
    expect(merged.find((row) => row.name === "Краска")?.quantity).toBe(55);

    const copied = purchaseMaterials({
      stages: [{ name: "Отделка", start: "2026-12-10", resources: [{ id: "r", kind: "material", name: "Краска", unit: "кг", quantity: 40 }] }],
      positions: [{ id: "paint-a", code: "М", name: "Краска", unit: "кг", quantity: 40, rate: 0, resourceKind: "material" }],
    });
    expect(copied.find((row) => row.name === "Краска")?.quantity).toBe(40);

    const folded = mergeStageResources([
      { id: "r1", sourceKey: "paint-a", kind: "material", name: "Краска", unit: "кг", quantity: 40 },
      { id: "r2", sourceKey: "paint-b", kind: "material", name: "Краска", unit: "кг", quantity: 15 },
    ]);
    expect(folded[0]?.sourceKeys).toEqual(["paint-a", "paint-b"]);
    const withOtherWork = purchaseMaterials({
      stages: [{ name: "Отделка", start: "2026-12-10", resources: folded }],
      positions: [
        { id: "paint-a", code: "М", name: "Краска", unit: "кг", quantity: 40, rate: 0, resourceKind: "material" },
        { id: "paint-b", code: "М", name: "Краска", unit: "кг", quantity: 15, rate: 0, resourceKind: "material" },
        { id: "paint-c", code: "М", name: "Краска", unit: "кг", quantity: 7, rate: 0, resourceKind: "material", sourceWorkName: "Другая работа" },
      ],
    });
    expect(withOtherWork.find((row) => row.name === "Краска")?.quantity).toBe(62);
  });

  it("prices official labor from stated hours and the row rate before the chapter norm", () => {
    const chapter = aggregateLaborHours("Устройство полов", "Раздел", "100 м2", 2, "11-01-015-01");
    expect(chapter).toBeGreaterThan(10);
    const stated = customerWorkNormLabor([
      { id: "floor", costRole: "customer_source", code: "11-01-015-01", name: "Устройство полов", unit: "100 м2", quantity: 2, rate: 0, rateMissing: false, isWorkItem: true, laborHours: 10, sourceSectionName: "Раздел" },
    ], 100);
    expect(stated).toEqual({ hours: 10, amount: 1000 });
    const nested = customerWorkNormLabor([
      { id: "paint", costRole: "customer_source", code: "15-04-007-01", name: "Окраска стен", unit: "100 м2", quantity: 1, rate: 0, rateMissing: false, isWorkItem: true, sourceWorkName: "Окраска стен", sourceSectionName: "Раздел" },
      { id: "zt", code: "ЗТ", name: "Затраты труда", unit: "чел.-ч", quantity: 40, rate: 0, rateMissing: true, isWorkItem: false, laborHours: 40, sourceWorkName: "Окраска стен" },
    ], 100);
    expect(nested).toEqual({ hours: 40, amount: 4000 });
    const rated = customerWorkNormLabor([
      { id: "door", costRole: "customer_source", code: "10-01-047-01", name: "Установка дверей", unit: "100 м2", quantity: 2, rate: 500, rateMissing: false, rateBasis: "directory", isWorkItem: true, laborHours: 80, sourceSectionName: "Раздел" },
    ], 100);
    expect(rated).toEqual({ hours: 0, amount: 1000 });
    const bare = customerWorkNormLabor([
      { id: "floor", costRole: "customer_source", code: "11-01-015-01", name: "Устройство полов", unit: "100 м2", quantity: 2, rate: 0, rateMissing: false, isWorkItem: true, sourceSectionName: "Раздел" },
    ], 100);
    expect(bare).toEqual({ hours: chapter, amount: chapter * 100 });
    const customerPrice = customerWorkNormLabor([
      { id: "cable", costRole: "customer_source", code: "ФЕР-КАБ", name: "Прокладка кабеля", unit: "м", quantity: 600, rate: 1000, rateMissing: false, isWorkItem: true, sourceSectionName: "Сети" },
    ], 100);
    expect(customerPrice).toEqual({ hours: 0, amount: 0 });

    const sameName = (id: string) => ({
      id,
      costRole: "customer_source" as const,
      code: "15-04-007-01",
      name: "Окраска стен",
      unit: "100 м2",
      quantity: 1,
      rate: 0,
      rateMissing: false,
      isWorkItem: true,
      sourceWorkName: "Окраска стен",
      sourceSectionName: "Раздел",
    });
    const repeated = customerWorkNormLabor([
      sameName("a"),
      sameName("b"),
      { id: "zt1", code: "ЗТ", name: "Затраты труда", unit: "чел.-ч", quantity: 40, rate: 0, rateMissing: true, isWorkItem: false, laborHours: 40, sourceWorkName: "Окраска стен" },
      { id: "zt2", code: "ЗТ", name: "Затраты труда машинистов", unit: "чел.-ч", quantity: 15, rate: 0, rateMissing: true, isWorkItem: false, laborHours: 15, sourceWorkName: "Окраска стен" },
    ], 100);
    expect(repeated).toEqual({ hours: 55, amount: 5500 });

    const directoryWithoutTariff = customerWorkNormLabor([
      { id: "door", costRole: "customer_source", code: "10-01-047-01", name: "Установка дверей", unit: "100 м2", quantity: 2, rate: 500, rateMissing: false, rateBasis: "directory", isWorkItem: true, laborHours: 80, sourceSectionName: "Раздел" },
    ], 0);
    expect(directoryWithoutTariff).toEqual({ hours: 0, amount: 1000 });
    const hoursWithoutTariff = customerWorkNormLabor([
      { id: "floor", costRole: "customer_source", code: "11-01-015-01", name: "Устройство полов", unit: "100 м2", quantity: 2, rate: 0, rateMissing: false, isWorkItem: true, laborHours: 10, sourceSectionName: "Раздел" },
    ], 0);
    expect(hoursWithoutTariff).toEqual({ hours: 0, amount: 0 });
  });
});
