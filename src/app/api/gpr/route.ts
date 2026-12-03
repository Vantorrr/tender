import {
  applyScheduleAcceleration,
  getBootstrap,
  deleteGprStage,
  patchScheduleResourceAndSync,
  setStagePredecessor,
  shiftGprStage,
  recalculateGprSchedule,
  updateSchedule,
  patchGprStage,
} from "@/server/repo";
import { assertGprWrite } from "@/server/acl";
import { withAnySection, withUser, json } from "@/server/http";
import type { GprSchedule, GprStage } from "@/lib/types";
import type { GprStageResource, ResourceQuantityBasis } from "@/lib/types";

const SECTIONS = ["gpr", "zakupki", "raschety"] as const;

export async function GET(req: Request) {
  return withAnySection(req, [...SECTIONS], (user) =>
    json({ items: getBootstrap(user).data.schedules })
  );
}

export async function PATCH(req: Request) {
  return withUser(req, async (user) => {
    const body = (await req.json()) as {
      id?: string;
      patch?: Partial<GprSchedule>;
      action?: "shiftStage" | "patchResource" | "patchStage" | "deleteStage" | "setPredecessor" | "applyAcceleration" | "recalculateSchedule";
      stage?: GprStage;
      lever?: "shift" | "mechanism";
      dependsOn?: string | null;
      stageId?: string;
      deltaDays?: number;
      cascade?: boolean;
      resizeDays?: number | null;
      resourceId?: string;
      name?: string;
      unit?: string;
      kind?: GprStageResource["kind"];
      quantity?: number;
      rate?: number | null;
      hoursPerShift?: number | null;
      shiftsPerDay?: number | null;
      days?: number | null;
      quantityBasis?: ResourceQuantityBasis | null;
    };
    if (!body.id) return json({ error: "Нужен id" }, 400);
    try {
      if (body.action === "recalculateSchedule") {
        assertGprWrite(user);
        recalculateGprSchedule(user.id, body.id);
        return json(getBootstrap(user));
      }
      if (body.action === "applyAcceleration") {
        if (body.lever !== "shift" && body.lever !== "mechanism") {
          return json({ error: "Нужен рычаг: смена или механизм" }, 400);
        }
        assertGprWrite(user);
        applyScheduleAcceleration(user.id, body.id, body.lever);
        return json(getBootstrap(user));
      }
      if (body.action === "deleteStage") {
        if (!body.stageId) return json({ error: "Нужен stageId" }, 400);
        deleteGprStage(user.id, body.id, body.stageId);
        return json(getBootstrap(user));
      }
      assertGprWrite(user);
      if (body.action === "setPredecessor") {
        if (!body.stageId) return json({ error: "Нужен stageId" }, 400);
        setStagePredecessor(user.id, body.id, body.stageId, body.dependsOn ?? null);
        return json(getBootstrap(user));
      }
      if (body.action === "shiftStage") {
        if (!body.stageId || body.deltaDays == null) {
          return json({ error: "Нужны stageId и deltaDays" }, 400);
        }
        shiftGprStage(user.id, body.id, body.stageId, body.deltaDays, {
          cascade: body.cascade,
          resizeDays: body.resizeDays,
        });
        return json(getBootstrap(user));
      }
      if (body.action === "patchStage") {
        if (!body.stage?.id) return json({ error: "Нужен stage" }, 400);
        patchGprStage(user.id, body.id, body.stage);
        return json(getBootstrap(user));
      }
      if (body.action === "patchResource") {
        if (!body.resourceId) {
          return json({ error: "Нужен resourceId" }, 400);
        }
        patchScheduleResourceAndSync(user.id, body.id, {
          resourceId: body.resourceId,
          stageId: body.stageId,
          name: body.name,
          unit: body.unit,
          kind: body.kind,
          quantity: body.quantity,
          rate: body.rate,
          hoursPerShift: body.hoursPerShift,
          shiftsPerDay: body.shiftsPerDay,
          days: body.days,
          quantityBasis: body.quantityBasis,
        });
        return json(getBootstrap(user));
      }
      if (!body.patch) return json({ error: "Нужны id и patch" }, 400);
      updateSchedule(user.id, body.id, body.patch);
      return json(getBootstrap(user));
    } catch (e) {
      const message = e instanceof Error ? e.message : "Ошибка ГПР";
      if (message.includes("Недостаточно прав") || message.startsWith("Нет доступа") || message.startsWith("Удалять")) throw e;
      return json({ error: message }, 400);
    }
  });
}
