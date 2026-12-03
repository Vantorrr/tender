import { beforeEach, describe, expect, it } from "vitest";
import { closeDb, ensureReady, readAppData } from "@/server/db";
import { createManualProcurement, createProcurementSchedule, patchGprStage, sendProcurementToCalculation } from "@/server/repo";
import "./setup";

describe("patch one GPR stage", () => {
  beforeEach(() => {
    closeDb();
    ensureReady();
  });

  it("saves the second stage without restoring the first from a stale list", () => {
    const created = createManualProcurement("u-ruk", { title: "Два этапа", region: "Ямал" });
    sendProcurementToCalculation("u-ruk", created.id);
    createProcurementSchedule("u-ruk", created.id);
    const schedule = readAppData().schedules.find((item) => item.procurementId === created.id)!;
    const [first, second] = schedule.stages;
    expect(second).toBeTruthy();
    patchGprStage("u-ruk", schedule.id, { ...first!, name: "Первый этап" });
    patchGprStage("u-ruk", schedule.id, { ...second!, name: "Второй этап" });
    const stored = readAppData().schedules.find((item) => item.id === schedule.id)!;
    expect(stored.stages.find((stage) => stage.id === first!.id)?.name).toBe("Первый этап");
    expect(stored.stages.find((stage) => stage.id === second!.id)?.name).toBe("Второй этап");
  });

  it("drops a cleared work link and a cleared duration instead of keeping the stored values", () => {
    const created = createManualProcurement("u-ruk", { title: "Сброс полей", region: "Ямал" });
    sendProcurementToCalculation("u-ruk", created.id);
    createProcurementSchedule("u-ruk", created.id);
    const schedule = readAppData().schedules.find((item) => item.procurementId === created.id)!;
    const stage = schedule.stages[0]!;
    patchGprStage("u-ruk", schedule.id, { ...stage, workName: "Связь", workNames: ["Связь"], durationDays: 12 });
    const withValues = readAppData().schedules.find((item) => item.id === schedule.id)!.stages[0]!;
    const cleared = JSON.parse(JSON.stringify({ ...withValues, workNames: [], workName: undefined, durationDays: undefined })) as typeof withValues;
    patchGprStage("u-ruk", schedule.id, cleared);
    const stored = readAppData().schedules.find((item) => item.id === schedule.id)!.stages[0]!;
    expect(stored.workNames).toEqual([]);
    expect(stored.workName).toBeUndefined();
    expect(stored.durationDays).toBeUndefined();
  });
});
