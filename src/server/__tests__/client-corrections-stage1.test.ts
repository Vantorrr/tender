import { beforeEach, describe, expect, it } from "vitest";
import { closeDb, ensureReady, mutateAppData, readAppData } from "@/server/db";
import {
  createDocument,
  createManualProcurement,
  ensureProcurementChain,
  joinOrganizationByCode,
  registerNewOrganization,
  recomputeCalculationCost,
  reanalyzeDocument,
  createProcurementSchedule,
  sendProcurementToCalculation,
  updateCalculation,
  recalcCalculation,
  addCalcPositionFromDirectory,
  refreshProcurementAnalytics,
} from "@/server/repo";
import { createSession } from "@/server/auth";
import { overheadsFromWorks, worksSubtotal } from "@/lib/calc-math";
import { compareCalculations } from "@/lib/calc-compare";
import { buildProjectAnalytics } from "@/lib/project-analytics";
import { analysisFromScan } from "@/server/grand-smeta";
import {
  archiveExtractDir,
  extractArchiveSafely,
} from "@/server/safe-archive";
import {
  NAV_ITEMS,
  NESTED_SECTIONS,
  sectionForPath,
} from "@/components/cabinet/nav";
import zlib from "node:zlib";
import fs from "node:fs";
import "./setup";

function zipStore(name: string, data: Buffer): Buffer {
  // minimal stored (method 0) zip with one file
  const nameBuf = Buffer.from(name, "utf8");
  const local = Buffer.alloc(30 + nameBuf.length + data.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(0, 8); // store
  local.writeUInt16LE(0, 10);
  local.writeUInt16LE(0, 12);
  local.writeUInt32LE(0, 14); // crc ignored for our parser
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  local.writeUInt16LE(0, 28);
  nameBuf.copy(local, 30);
  data.copy(local, 30 + nameBuf.length);
  return local;
}

function zipDeflateTraversal(): Buffer {
  const payload = Buffer.from("hack");
  const compressed = zlib.deflateRawSync(payload);
  const name = Buffer.from("../evil.txt", "utf8");
  const local = Buffer.alloc(30 + name.length + compressed.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(payload.length, 22);
  local.writeUInt16LE(name.length, 26);
  local.writeUInt16LE(0, 28);
  name.copy(local, 30);
  compressed.copy(local, 30 + name.length);
  return local;
}

describe("client corrections stage 1", () => {
  it("creates a manual procurement inside the actor organization for later document upload", () => {
    const result = createManualProcurement("u-tender", {
      title: "Переустройство участка трубопровода",
      customer: "АО Заказчик",
      region: "ЯНАО",
      nmck: 2450000,
      deadline: "2026-12-15",
    });
    const created = readAppData().procurements.find((item) => item.id === result.id)!;

    expect(created).toMatchObject({
      orgId: "org-alfa",
      title: "Переустройство участка трубопровода",
      customer: "АО Заказчик",
      region: "ЯНАО",
      nmck: 2450000,
      source: "manual",
      reviewStatus: "novaya",
      lifecycle: "procurement",
      attachments: [],
      documentIds: [],
    });
  });

  beforeEach(() => {
    closeDb();
    ensureReady();
  });

  it("schema migrates to 8 with additive northern cards and join codes", () => {
    const data = readAppData();
    expect(data.organizations.every((o) => o.joinCode)).toBe(true);
    expect(data.procurements.some((p) => /норильск/i.test(p.region))).toBe(
      true
    );
    expect(data.procurements.some((p) => /ямал/i.test(p.region))).toBe(true);
    expect(data.procurements.filter((p) => p.source !== "manual").every((p) => p.workType)).toBe(true);
  });

  it("sidebar hides nested Documents/GPR/Money/Risks/Obmen", () => {
    const sections = NAV_ITEMS.map((n) => n.section);
    expect(sections).not.toContain("dokumenty");
    expect(sections).not.toContain("gpr");
    expect(sections).not.toContain("dengi");
    expect(sections).not.toContain("riski");
    expect(sections).not.toContain("obmen");
    expect(sections).toContain("zakupki");
    expect(sections).toContain("raschety");
    expect(sections).toContain("spravochniki");
    for (const s of NESTED_SECTIONS) {
      expect(sections).not.toContain(s);
    }
  });

  it("deep-link ACL still maps nested routes (dengi/gpr/dokumenty/riski/obmen)", () => {
    expect(sectionForPath("/cabinet/dengi")).toBe("dengi");
    expect(sectionForPath("/cabinet/gpr/g-1")).toBe("gpr");
    expect(sectionForPath("/cabinet/dokumenty")).toBe("dokumenty");
    expect(sectionForPath("/cabinet/riski")).toBe("riski");
    expect(sectionForPath("/cabinet/obmen")).toBe("obmen");
    expect(sectionForPath("/cabinet/zakupki/p-1")).toBe("zakupki");
  });

  it("sendToCalculation creates editable draft + GPR and keeps docs", () => {
    const before = readAppData();
    const p = before.procurements.find((x) => x.id === "p-norilsk-1")!;
    const docCount = before.documents.filter(
      (d) => d.procurementId === p.id
    ).length;
    sendProcurementToCalculation("u-smet", p.id);
    const after = readAppData();
    const proc = after.procurements.find((x) => x.id === p.id)!;
    expect(proc.calculationId).toBeTruthy();
    expect(proc.gprId).toBeUndefined();
    createProcurementSchedule("u-smet", p.id);
    const scheduled = readAppData().procurements.find((x) => x.id === p.id)!;
    expect(scheduled.gprId).toBeTruthy();
    const draft = after.calculations.find((c) => c.id === proc.calculationId)!;
    expect(draft.kind).toBe("resource_draft");
    expect(draft.immutable).toBe(false);
    expect(draft.dataFlags?.includes("no_accuracy_promise")).toBe(true);
    expect(draft.positions).toEqual([]);
    expect(draft.assumptions).toContain(
      "Ресурсный черновик создан пустым: в документах нет распознанных строк сметы"
    );
    const schedule = readAppData().schedules.find((item) => item.id === scheduled.gprId)!;
    expect(schedule.assumptions?.length).toBeGreaterThan(0);
    expect(schedule.stages.every((stage) => stage.crewSize === 0)).toBe(true);
    expect(schedule.stages.flatMap((stage) => stage.resources ?? []).every((resource) =>
      resource.quantity === 0 && resource.rate == null && resource.quantityBasis === "uncertain"
    )).toBe(true);
    expect(
      after.documents.filter((d) => d.procurementId === p.id).length
    ).toBe(docCount);
    expect(proc.reviewStatus).toBe("na_rassmotrenii");
  });

  it("builds a reviewable draft from parsed estimate rows without copying customer prices", async () => {
    const procurement = readAppData().procurements.find((item) => item.id === "p-norilsk-1")!;
    const sourceRows = [
      { code: "TEST-ROCK", name: "Щебень фракции 20–40", unit: "м³", quantity: 12, rate: 900, sectionName: "Раздел 1. Земляные работы" },
      { code: "NO-OWN-RATE", name: "Арматура", unit: "т", quantity: 80, rate: 75, sectionName: "Раздел 2. Монтаж конструкций" },
    ];
    mutateAppData((data) => {
      const laborDirectory = data.directories.find((item) => item.type === "rascenki" && item.current)!;
      laborDirectory.rows.push({ code: "TEST-ROCK", work: "Щебень фракции 20–40", unit: "м³", rate: 125 });
      return data;
    });
    // Reproduce the real sequence: user creates an empty draft, then uploads the estimate.
    sendProcurementToCalculation("u-smet", procurement.id);
    const doc = createDocument("u-smet", {
      orgId: procurement.orgId,
      procurementId: procurement.id,
      title: "Смета для проверки",
      fileName: "workscope.xlsx",
      fileType: "xlsx",
      // Parsed positions must be recognized even when a manual upload was left in the default category.
      category: "general",
      storedPath: "uploads/test-estimate.xlsx",
      prepared: {
        title: "Смета для проверки",
        analyticalNote: "Тестовая смета с двумя строками",
        citations: [],
        highlights: [],
        status: "v_rabote",
        analysis: {
          vendor: "",
          region: "",
          zone: "",
          estimateNumber: "QA-1",
          workName: "Поставка материалов",
          basis: "Тест",
          priceLevel: "",
          costThousand: 16.8,
          positionCount: sourceRows.length,
          profileMatch: false,
        },
        positions: sourceRows,
      },
    });
    const { POST } = await import("@/app/api/zakupki/route");
    const response = await POST(new Request("http://local/api/zakupki", {
      method: "POST",
      headers: { authorization: `Bearer ${createSession("u-tender")}` },
      body: JSON.stringify({ action: "sendToCalculation", id: procurement.id }),
    }));
    expect(response.status).toBe(200);
    createProcurementSchedule("u-smet", procurement.id);
    const payload = await response.json() as {
      calculationSummary?: { sourceFile: string | null; sourceRows: number; matchedRates: number; missingRates: number };
    };
    expect(payload.calculationSummary).toEqual({
      sourceFile: "workscope.xlsx",
      sourceRows: 2,
      matchedRates: 1,
      missingRates: 1,
      note: "matchedRates — сколько строк ведомости получило ставку справочника для справочной переоценки. Это не готовая себестоимость.",
    });
    const after = readAppData();
    const updatedProcurement = after.procurements.find((item) => item.id === procurement.id)!;
    const original = after.calculations.find((item) => item.id === updatedProcurement.originalCalculationId)!;
    const draft = after.calculations.find((item) => item.id === updatedProcurement.calculationId)!;
    const schedule = after.schedules.find((item) => item.id === updatedProcurement.gprId)!;
    const rockDraftPosition = draft.positions.find((position) => position.name === "Щебень фракции 20–40")!;
    const rebarDraftPosition = draft.positions.find((position) => position.name === "Арматура")!;

    expect(original.kind).toBe("customer_original");
    expect(original.immutable).toBe(true);
    expect(original.positions.map((position) => position.rate)).toEqual([900, 75]);
    expect(draft.kind).toBe("resource_draft");
    expect(draft.positions).toHaveLength(2);
    expect(rockDraftPosition).toMatchObject({
      code: "TEST-ROCK",
      quantity: 12,
      rate: 125,
      rateMissing: false,
      sourceDocumentId: doc.documentId,
    });
    expect(rockDraftPosition.rateSourceDirectoryId).toBeTruthy();
    expect(rebarDraftPosition).toMatchObject({
      code: "NO-OWN-RATE",
      quantity: 80,
      rate: 0,
      rateMissing: true,
      sourceDocumentId: doc.documentId,
    });
    expect(draft.assumptions.join(" ")).toMatch(/цена заказчика не копировалась/i);
    expect(draft.assumptions.join(" ")).not.toMatch(/черновик заполнен/i);
    expect(draft.dataFlags).toContain("estimate_rows_as_source_sheet");
    expect(draft.positions.every((position) => position.costRole === "customer_source")).toBe(true);
    expect(rockDraftPosition.rate).not.toBe(900);
    expect(draft.resourceScheduleParams?.overheadRate).toBe(0.43);
    expect(draft.resourceScheduleParams?.profitMarkupOnCostWithOh).toBe(0.4);
    expect(draft.referenceReprice?.priceExVat).toBeGreaterThan(0);
    expect(draft.referenceReprice?.totalsIncomplete).toBe(true);
    expect(draft.referenceReprice?.incomplete).toContain("rate:Арматура");
    expect(draft.costSummary?.C0 ?? 0).not.toBe(draft.referenceReprice?.C0);
    expect(schedule.stages.map((stage) => stage.name)).toEqual([
      "Раздел 1. Земляные работы",
      "Раздел 2. Монтаж конструкций",
    ]);
    expect(schedule.stages[0].resources).toMatchObject([
      { name: "Щебень фракции 20–40", quantity: 12, rate: 125, kind: "material", sourceKey: rockDraftPosition.id },
    ]);
    expect(schedule.stages[1].resources).toMatchObject([
      { name: "Арматура", quantity: 80, rate: null, kind: "material", sourceKey: rebarDraftPosition.id },
    ]);

    recomputeCalculationCost("u-smet", draft.id, { vatPercent: 20, useResourceScheduleEconomics: true });
    const recalculated = readAppData().calculations.find((item) => item.id === draft.id)!;
    expect(recalculated.vatPercent).toBe(20);
    expect(recalculated.referenceReprice?.priceIncVat).toBeCloseTo((recalculated.referenceReprice?.priceExVat ?? 0) * 1.2, 2);
    expect(recalculated.costSummary?.C0 ?? 0).not.toBeCloseTo(recalculated.referenceReprice?.C0 ?? -1, 2);
  });

  it("turns a text-layer estimate PDF into resource draft rows and GPR stages", () => {
    const created = createManualProcurement("u-smet", {
      title: "PDF estimate parser QA",
      customer: "ООО QA",
      region: "Норильск",
    });
    const procurement = readAppData().procurements.find((item) => item.id === created.id)!;
    sendProcurementToCalculation("u-smet", procurement.id);
    const text = [
      "Смета №2131190",
      "На Капитальный ремонт столовой",
      "Всего по смете 7 595 709",
      "Индекс=1 01. Земляные работы. Зимние условия.",
      "  5 ФирЕР         Разработка грунта с погрузкой               1000 м3 0,2284 120 572,00",
      "     01-01-013-02 экскаваторами",
      "  8 ФирСЦт        Перевозка грунта автомобилями                 1т   690,84 484,13",
      "     310-3013-1",
      "  9 ФирСЦ4        Бетон тяжелый, класс В 12,5                  м3 16,218 16 694,39",
      "     01-0005",
    ].join("\n");
    const prepared = analysisFromScan("2131190.pdf", {
      status: "ok", text, pages: [text], pageCount: 1, provider: "pdftotext",
    });
    const document = createDocument("u-smet", {
      orgId: procurement.orgId,
      procurementId: procurement.id,
      title: prepared.title,
      fileName: "2131190.pdf",
      fileType: "pdf",
      category: "general",
      storedPath: "uploads/test-2131190.pdf",
    });
    reanalyzeDocument("u-smet", document.documentId, prepared);
    const metalText = [
      "Смета №2131196",
      "На Капитальный ремонт столовой. Конструкции металлические.",
      "Всего по смете 19 779 660",
      "Индекс=1 01. Металлоконструкции.",
      "  1 ФирЕР         Монтаж металлоконструкций                 1т 2,5 459 446,57",
      "     09-05-306-04 монтаж",
      "  2 ФирСЦт        Работа автокрана                           маш.-ч 12 3 500",
      "     310-001 crane",
      "  3 SAP           Болты высокопрочные                        кг 40 250,00",
      "     SAP-METAL-1",
    ].join("\n");
    const metalPrepared = analysisFromScan("2131196.pdf", {
      status: "ok", text: metalText, pages: [metalText], pageCount: 1, provider: "pdftotext",
    });
    const metalDocument = createDocument("u-smet", {
      orgId: procurement.orgId,
      procurementId: procurement.id,
      title: metalPrepared.title,
      fileName: "2131196.pdf",
      fileType: "pdf",
      category: "general",
      storedPath: "uploads/test-2131196.pdf",
    });
    reanalyzeDocument("u-smet", metalDocument.documentId, metalPrepared);
    sendProcurementToCalculation("u-smet", procurement.id);
    createProcurementSchedule("u-smet", procurement.id);
    const after = readAppData();
    const updated = after.procurements.find((item) => item.id === procurement.id)!;
    const draft = after.calculations.find((item) => item.id === updated.calculationId)!;
    const original = after.calculations.find((item) => item.id === updated.originalCalculationId)!;
    const schedule = after.schedules.find((item) => item.id === updated.gprId)!;
    const importedRows = draft.positions.filter((position) =>
      position.sourceDocumentId === document.documentId || position.sourceDocumentId === metalDocument.documentId
    );

    expect(document.documentId).toBeTruthy();
    expect(importedRows).toHaveLength(6);
    expect(importedRows.find((position) => position.name.startsWith("Бетон"))).toMatchObject({
      resourceKind: "material",
      sourceWorkName: "Разработка грунта с погрузкой",
    });
    expect(original.positions).toHaveLength(2);
    expect(original.positions.map((position) => position.rate)).toEqual([19779660, 7595709]);
    expect(schedule.stages.some((stage) => stage.name === "Разработка грунта с погрузкой")).toBe(true);
    expect(schedule.stages.some((stage) => stage.name === "Монтаж металлоконструкций")).toBe(true);
    expect(schedule.stages.flatMap((stage) => stage.resources ?? []).some((resource) => resource.kind === "material")).toBe(true);
  });

  it("new money plan does not invent an advance from NMCK", () => {
    const base = readAppData().procurements.find((x) => x.id === "p-norilsk-1")!;
    const testId = "p-test-no-default-cashflow";
    mutateAppData((data) => {
      data.procurements.push({
        ...structuredClone(base),
        id: testId,
        number: "QA-NO-DEFAULT-CASHFLOW",
        title: "QA payment terms must be sourced",
        calculationId: undefined,
        originalCalculationId: undefined,
        gprId: undefined,
        moneyId: undefined,
        planFactId: undefined,
        supplyRequestIds: [],
      });
      return data;
    });
    ensureProcurementChain("u-super", testId);
    const project = readAppData().procurements.find((item) => item.id === testId)!;
    const money = readAppData().moneyPlans.find((item) => item.id === project.moneyId)!;
    expect(money.payments).toEqual([]);
  });

  it("immutable original rejects edits; draft accepts directory adds", () => {
    sendProcurementToCalculation("u-smet", "p-1");
    const data = readAppData();
    const p = data.procurements.find((x) => x.id === "p-1")!;
    // Force an immutable original
    const origId = `c-orig-test`;
    // mutate via send already; create original by update path through mutateAppData is internal —
    // use createDocument estimate analysis path: mark existing draft paired and create immutable via send on p-2 empty
    sendProcurementToCalculation("u-smet", "p-2");
    const mid = readAppData();
    const draft = mid.calculations.find(
      (c) => c.procurementId === "p-2" && c.kind === "resource_draft"
    )!;
    // Manually mark a clone as original through updateCalculation should fail if immutable —
    // insert via send already; create by cloning in DB:
    mutateAppData((d) => {
      d.calculations.unshift({
        ...draft,
        id: origId,
        title: "Смета заказчика (оригинал) тест",
        kind: "customer_original",
        immutable: true,
        changeLog: [],
      });
      const pr = d.procurements.find((x) => x.id === "p-2")!;
      pr.originalCalculationId = origId;
      return d;
    });
    expect(() =>
      updateCalculation("u-smet", origId, { title: "hack" })
    ).toThrow(/неизменяема/i);
    expect(() => recalcCalculation("u-smet", origId, "bazovyy")).toThrow(
      /неизменяема/i
    );
    expect(() =>
      addCalcPositionFromDirectory("u-smet", origId, {
        type: "rascenki",
        code: "dummy",
      })
    ).toThrow(/неизменяема/i);

    const editable = readAppData().procurements.find((x) => x.id === "p-2")!
      .calculationId!;
    // may fail if code missing — just ensure no immutable error when positions exist in dir
    const dir = readAppData().directories.find(
      (d) => d.type === "rascenki" && d.current
    )!;
    const code = String(dir.rows[0]?.code ?? dir.rows[0]?.sku ?? "");
    if (code) {
      addCalcPositionFromDirectory("u-smet", editable, {
        type: "rascenki",
        code,
        quantity: 2,
      });
      const after = readAppData().calculations.find((c) => c.id === editable)!;
      expect(after.positions.some((pos) => pos.code === code)).toBe(true);
      expect(after.changeLog?.length).toBeGreaterThan(0);
    }
    void p;
  });

  it("deterministic overheads without double-counting margin", () => {
    const works = worksSubtotal(
      [
        { id: "1", code: "A", name: "a", unit: "шт", quantity: 10, rate: 100 },
        { id: "2", code: "НР", name: "nr", unit: "руб", quantity: 1, rate: 999 },
      ],
      1
    );
    expect(works).toBe(1000);
    const { nr, sp, total } = overheadsFromWorks(works);
    expect(nr).toBe(150);
    expect(sp).toBe(80);
    expect(total).toBe(1230);
  });

  it("compareCalculations explains diffs without invented causes", () => {
    const original = {
      id: "o",
      orgId: "org-alfa",
      procurementId: "p-1",
      title: "o",
      status: "gotovo" as const,
      positions: [
        {
          id: "1",
          code: "A",
          name: "Work",
          unit: "м2",
          quantity: 10,
          rate: 100,
        },
      ],
      assumptions: [],
      scenario: "bazovyy" as const,
      scenarioFactor: 1,
      participateDecision: null,
      directoryVersionId: "d",
      version: 1,
      authorId: "u",
      updatedAt: "",
      kind: "customer_original" as const,
      immutable: true,
    };
    const draft = {
      ...original,
      id: "d",
      kind: "resource_draft" as const,
      immutable: false,
      positions: [
        {
          id: "1",
          code: "A",
          name: "Work",
          unit: "м2",
          quantity: 12,
          rate: 110,
        },
        {
          id: "2",
          code: "B",
          name: "Own",
          unit: "шт",
          quantity: 1,
          rate: 50,
        },
      ],
    };
    const cmp = compareCalculations(original, draft);
    expect(cmp.rows.some((r) => r.status === "diff")).toBe(true);
    expect(cmp.rows.some((r) => r.status === "only_draft")).toBe(true);
    expect(cmp.rows.every((r) => r.reason.length > 0)).toBe(true);
    expect(JSON.stringify(cmp)).not.toMatch(/97%/);
  });

  it("matches resource-draft positions to customer lines by exact normalized name and unit when codes differ", () => {
    const original = {
      id: "original",
      orgId: "org-alfa",
      procurementId: "p-1",
      title: "Исходная смета",
      status: "gotovo" as const,
      positions: [{ id: "o1", code: "CUST-17", name: "Доставка автобуса", unit: "рейс", quantity: 10, rate: 100 }],
      assumptions: [],
      scenario: "bazovyy" as const,
      scenarioFactor: 1,
      participateDecision: null,
      directoryVersionId: "d",
      version: 1,
      authorId: "u",
      updatedAt: "",
      kind: "customer_original" as const,
      immutable: true,
    };
    const draft = {
      ...original,
      id: "draft",
      kind: "resource_draft" as const,
      immutable: false,
      positions: [{ id: "d1", code: "BUS-1", name: "  Доставка автобуса ", unit: "рейс", quantity: 12, rate: 110 }],
    };

    const comparison = compareCalculations(original, draft);
    expect(comparison.rows).toHaveLength(1);
    expect(comparison.rows[0]).toMatchObject({ status: "diff", originalQty: 10, draftQty: 12, originalRate: 100, draftRate: 110 });
    expect(comparison.rows[0].reason).toContain("Объём");
    expect(comparison.rows[0].reason).toContain("Ставка");
  });

  it("does not pair ambiguous repeated names by array order", () => {
    const base = {
      orgId: "org-alfa",
      procurementId: "p-1",
      title: "Смета",
      status: "gotovo" as const,
      assumptions: [],
      scenario: "bazovyy" as const,
      scenarioFactor: 1,
      participateDecision: null,
      directoryVersionId: "d",
      version: 1,
      authorId: "u",
      updatedAt: "",
    };
    const original = {
      ...base,
      id: "o",
      kind: "customer_original" as const,
      immutable: true,
      positions: [
        { id: "o1", code: "O-1", name: "Монтаж", unit: "шт", quantity: 1, rate: 10 },
        { id: "o2", code: "O-2", name: "Монтаж", unit: "шт", quantity: 2, rate: 20 },
      ],
    };
    const draft = {
      ...base,
      id: "d",
      kind: "resource_draft" as const,
      immutable: false,
      positions: [
        { id: "d1", code: "D-1", name: "Монтаж", unit: "шт", quantity: 1, rate: 10 },
        { id: "d2", code: "D-2", name: "Монтаж", unit: "шт", quantity: 2, rate: 20 },
      ],
    };

    const comparison = compareCalculations(original, draft);
    expect(comparison.rows.filter((row) => row.status === "only_original")).toHaveLength(2);
    expect(comparison.rows.filter((row) => row.status === "only_draft")).toHaveLength(2);
  });

  it("marks unconfirmed rates as incomplete and withholds misleading totals", () => {
    const base = {
      orgId: "org-alfa",
      procurementId: "p-1",
      title: "Смета",
      status: "gotovo" as const,
      assumptions: [],
      scenario: "bazovyy" as const,
      scenarioFactor: 1,
      participateDecision: null,
      directoryVersionId: "d",
      version: 1,
      authorId: "u",
      updatedAt: "",
    };
    const original = {
      ...base,
      id: "o",
      kind: "customer_original" as const,
      immutable: true,
      positions: [{ id: "o1", code: "A-1", name: "Работа", unit: "шт", quantity: 2, rate: 100 }],
    };
    const draft = {
      ...base,
      id: "d",
      kind: "resource_draft" as const,
      immutable: false,
      positions: [{ id: "d1", code: "A-1", name: "Работа", unit: "шт", quantity: 2, rate: 0, rateMissing: true }],
    };

    const comparison = compareCalculations(original, draft);
    expect(comparison.rows[0]).toMatchObject({ status: "incomplete", draftRate: null, draftSum: null, deltaSum: null });
    expect(comparison.totals).toMatchObject({ draftWorks: null, draftTotal: null, deltaTotal: null });
    expect(comparison.notes.join(" ")).toContain("неподтверждённые ставки");
  });

  it("project analytics recommends insufficient_data without accuracy claims", () => {
    const data = readAppData();
    const p = data.procurements.find((x) => x.id === "p-norilsk-1")!;
    const note = buildProjectAnalytics(p, []);
    expect(note.recommendation).toBe("insufficient_data");
    expect(note.summary.toLowerCase()).not.toContain("97%");
    expect(note.disclaimer.toLowerCase()).toMatch(/не обеща|не ии-эксперт/i);
    refreshProcurementAnalytics("u-tender", "p-1");
    const after = readAppData().procurements.find((x) => x.id === "p-1")!;
    expect(after.analytics?.method).toBe("deterministic_aggregate_v1");
    expect(after.analytics?.citations).toEqual([]);
    expect(after.analytics?.missingInputs.join(" ")).toMatch(/файл.*не приложен|доступных исходных файлов/i);
  });

  it("does not treat metadata-only document records as uploaded evidence", () => {
    const data = readAppData();
    const p = data.procurements.find((x) => x.id === "p-1")!;
    const documents = data.documents.filter((document) => document.procurementId === p.id);
    const note = buildProjectAnalytics(p, documents);
    expect(note.citations).toEqual([]);
    expect(note.quality?.sourceDocuments).toBe(0);
    expect(note.missingInputs.join(" ")).toMatch(/smeta_zakazchika\.xlsx.*не приложен/i);
    const onlyUploaded = buildProjectAnalytics(p, documents.map((document) => ({
      ...document,
      storedPath: document.id === "d-1" ? "uploads/test-izveshchenie.pdf" : undefined,
    })));
    expect(onlyUploaded.citations.length).toBeGreaterThan(0);
    expect(onlyUploaded.quality?.sourceDocuments).toBe(1);
  });

  it("recognizes a technical specification named in full", () => {
    const data = readAppData();
    const p = data.procurements.find((x) => x.id === "p-norilsk-1")!;
    const note = buildProjectAnalytics(p, [{
      id: "doc-technical-spec",
      orgId: p.orgId,
      procurementId: p.id,
      title: "Техническое задание",
      fileName: "техническое_задание.docx",
      fileType: "docx",
      category: "general",
      status: "v_rabote",
      versions: [],
      analyticalNote: "Извлечено содержание технического задания для проверки проекта.",
      citations: [],
      highlights: [],
      uploadedBy: "u-tender",
      uploadedAt: new Date().toISOString(),
      storedPath: "uploads/technical-spec.docx",
    }]);
    expect(note.missingInputs).not.toContain("нет ТЗ / извещения");
  });

  it("recognizes Cyrillic ТЗ abbreviation in a document title or file name", () => {
    const p = readAppData().procurements.find((x) => x.id === "p-norilsk-1")!;
    const note = buildProjectAnalytics(p, [{
      id: "doc-tz-abbreviation",
      orgId: p.orgId,
      procurementId: p.id,
      title: "ТЗ заказчика",
      fileName: "ТЗ.pdf",
      fileType: "pdf",
      category: "general",
      status: "v_rabote",
      versions: [],
      analyticalNote: "Документ загружен и обработан.",
      citations: [],
      highlights: [],
      uploadedBy: "u-tender",
      uploadedAt: new Date().toISOString(),
      storedPath: "uploads/tz.pdf",
    }]);
    expect(note.missingInputs).not.toContain("нет ТЗ / извещения");
  });

  it("detects estimate, contract, and specification evidence in manually categorized package files", () => {
    const data = readAppData();
    const p = data.procurements.find((item) => item.id === "p-norilsk-1")!;
    const seedDoc = data.documents.find((item) => item.orgId === p.orgId)!;
    const packageFile = {
      ...seedDoc,
      id: "doc-manual-package",
      procurementId: p.id,
      title: "Пакет работ",
      fileName: "пакет-работ.bin",
      category: "general" as const,
      storedPath: "uploads/package.bin",
      analyticalNote: "Распознаны условия проекта и ведомость работ.",
      citations: [
        { id: "c-contract", text: "Проект договора предусматривает порядок оплаты." , page: 1, sourceFile: "пакет-работ.bin" },
        { id: "c-tz", text: "Техническое задание содержит перечень работ." , page: 2, sourceFile: "пакет-работ.bin" },
      ],
      estimatePositions: [{ id: "estimate-row", code: "W-1", name: "Монтаж", unit: "м²", quantity: 10, rate: 0 }],
      analysis: {
        vendor: "", region: "", zone: "", estimateNumber: "", workName: "Монтаж",
        basis: "", priceLevel: "", costThousand: null, positionCount: 1, profileMatch: false,
      },
    };
    const note = buildProjectAnalytics(p, [packageFile]);

    expect(note.missingInputs).not.toContain("нет сметы заказчика");
    expect(note.missingInputs).not.toContain("нет проекта договора");
    expect(note.missingInputs).not.toContain("нет ТЗ / извещения");
  });

  it("safe archive rejects path traversal and surfaces errors", () => {
    const dir = archiveExtractDir("test-zip");
    fs.rmSync(dir, { recursive: true, force: true });
    const good = extractArchiveSafely(
      "pack.zip",
      zipStore("smeta.txt", Buffer.from("ok")),
      dir
    );
    expect(good.ok).toBe(true);
    expect(good.files[0]?.name).toBe("smeta.txt");

    const bad = extractArchiveSafely("bad.zip", zipDeflateTraversal(), dir);
    expect(bad.errors.some((e) => /выходом из каталога|отклон/i.test(e))).toBe(true);

    const unsupported = extractArchiveSafely(
      "x.rar",
      Buffer.from("Rar!"),
      dir
    );
    expect(unsupported.ok).toBe(false);
    expect(unsupported.errors[0]).toMatch(/не поддерживается/i);
  });

  it("self-registration creates org admin; join is tender-only ACL", () => {
    const created = registerNewOrganization({
      orgName: "ООО ТестРег",
      inn: "9900990099",
      name: "Анна Админ",
      email: "anna-reg@example.com",
      password: "Password1!",
    });
    expect(created.joinCode).toMatch(/^JOIN-/);
    expect(created.token).toBeTruthy();
    const data = readAppData();
    const user = data.users.find((u) => u.id === created.userId)!;
    expect(user.role).toBe("admin");
    expect(user.role).not.toBe("superadmin");
    expect(user.orgId).toBe(created.orgId);

    const joined = joinOrganizationByCode({
      joinCode: created.joinCode,
      name: "Игорь Тендер",
      email: "igor-join@example.com",
      password: "Password1!",
    });
    const joiner = readAppData().users.find((u) => u.id === joined.userId)!;
    expect(joiner.role).toBe("tender");
    expect(joiner.orgId).toBe(created.orgId);

    // isolation: joiner org cannot see alfa procurements via bootstrap filter
    const alfa = data.procurements.filter((p) => p.orgId === "org-alfa");
    expect(alfa.length).toBeGreaterThan(0);
    expect(
      readAppData().procurements.filter((p) => p.orgId === created.orgId)
        .length
    ).toBe(0);

    // cannot escalate via register to superadmin
    expect(user.sections.includes("admin")).toBe(true);
    expect(joiner.sections.includes("admin")).toBe(false);

    // session issued
    expect(createSession(joined.userId)).toBeTruthy();
  });

  it("manual document attach lands on procurement", () => {
    createDocument("u-tender", {
      orgId: "org-alfa",
      procurementId: "p-norilsk-1",
      title: "Ручная смета",
      fileName: "smeta-manual.xlsx",
      fileType: "xlsx",
      category: "estimate",
    });
    const data = readAppData();
    const p = data.procurements.find((x) => x.id === "p-norilsk-1")!;
    expect(
      data.documents.some(
        (d) => d.procurementId === p.id && d.category === "estimate"
      )
    ).toBe(true);
    expect(p.attachments.some((a) => a.name === "smeta-manual.xlsx")).toBe(
      true
    );
  });
});
