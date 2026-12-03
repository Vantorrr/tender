"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { deadlineView, gprUncrewedSummary, gprUnparkedMachinesSummary, shiftsForDeadline, type AccelerationLever } from "@/lib/commercial-packages";
import type { GprSchedule } from "@/lib/types";

/** Stages that have no counted duration. The heading count and the list are this same array. */
export function stagesWithoutDuration<T extends { durationDays?: number | null; durationNote?: string | null; durationBasis?: string | null }>(
  stages: T[],
): T[] {
  return stages.filter((stage) => !((stage.durationDays ?? 0) > 0) && Boolean(stage.durationNote || stage.durationBasis));
}

export function GprDeadlinePanel({
  schedule,
  onApply,
}: {
  schedule: GprSchedule;
  onApply: (lever: AccelerationLever) => Promise<void> | void;
}) {
  const [busy, setBusy] = useState<AccelerationLever | null>(null);
  const view = deadlineView({
    stages: schedule.stages,
    deadline: schedule.deadline ?? null,
    shiftsPerDay: shiftsForDeadline(schedule.stages, schedule.calendar?.shiftsPerDay),
  });
  const uncrewed = gprUncrewedSummary(schedule.stages);
  const unparked = gprUnparkedMachinesSummary(schedule.stages);
  if (!view.applicable && !uncrewed && !unparked) return null;
  const withDuration = schedule.stages.filter((stage) => (stage.durationDays ?? 0) > 0);
  const withoutDuration = stagesWithoutDuration(schedule.stages);
  return (
    <section className="mb-4 rounded-xl border border-[var(--tk-line)] bg-white/90 p-4" data-testid="gpr-deadline">
      <h2 className="text-sm font-semibold">Срок ТЗ и выработка</h2>
      {view.applicable ? <p className="mt-1 text-sm" data-testid="gpr-deadline-message">{view.message}</p> : null}
      <p className="mt-1 text-sm" data-testid="gpr-duration-count">Этапов с длительностью: {withDuration.length} из {schedule.stages.length}</p>
      {uncrewed ? <p className="mt-1 text-sm" data-testid="gpr-uncrewed">{uncrewed}</p> : null}
      {unparked ? <p className="mt-1 text-sm" data-testid="gpr-unparked">{unparked}</p> : null}
      {withoutDuration.length ? (
        <details className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2" data-testid="gpr-no-norm">
          <summary className="cursor-pointer text-sm text-amber-900">Этапы без нормы ({withoutDuration.length})</summary>
          <ul className="mt-2 space-y-1 text-xs text-amber-950">
            {withoutDuration.map((stage) => (
              <li key={stage.id}>{stage.workName ?? stage.name}. {stage.durationNote}</li>
            ))}
          </ul>
        </details>
      ) : null}
      <div className="mt-3 flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!view.shiftAvailable || busy != null}
          title={view.shiftAvailable ? "Добавить смену до двух и пересчитать" : "Уже 2 смены в сутки"}
          data-testid="gpr-lever-shift"
          onClick={() => { void run("shift"); }}
        >
          {busy === "shift" ? "Считаю…" : "Ещё смена"}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={!view.mechanismAvailable || busy != null}
          title="Добавить механизм или звено и пересчитать"
          data-testid="gpr-lever-mechanism"
          onClick={() => { void run("mechanism"); }}
        >
          {busy === "mechanism" ? "Считаю…" : "Ещё механизм"}
        </Button>
      </div>
      <div className="mt-3 overflow-x-auto">
        <table className="w-full text-left text-xs" data-testid="gpr-output-hint">
          <thead>
            <tr className="text-[var(--tk-muted)]">
              <th className="py-1 pr-2 font-medium">Работа</th>
              <th className="py-1 pr-2 font-medium">Длительность</th>
              <th className="py-1 pr-2 font-medium">Подсказка ГЭСН, ч</th>
              <th className="py-1 font-medium">Источник</th>
            </tr>
          </thead>
          <tbody>
            {withDuration.map((stage) => (
              <tr key={stage.id} className="border-t border-[var(--tk-line)]" data-testid={`gpr-output-row-${stage.id}`}>
                <td className="py-1 pr-2 align-top">{stage.workName ?? stage.name}</td>
                <td className="py-1 pr-2 align-top">{stage.durationDays != null && stage.durationDays > 0 ? `${trimDays(stage.durationDays)} сут.` : "не по выработке"}</td>
                <td className="py-1 pr-2 align-top">{stage.gesnHoursHint != null ? trimDays(stage.gesnHoursHint) : "—"}</td>
                <td className="py-1 align-top">
                  {stage.benchmarkSource ?? (stage.durationNote ? null : "—")}
                  {stage.durationNote ? (
                    <div className={stage.durationDays ? "text-[var(--tk-muted)]" : "text-amber-700"}>{stage.durationNote}</div>
                  ) : null}
                  {stage.phaseNote ? <div className="text-amber-700">{stage.phaseNote}</div> : null}
                  {stage.benchmarkCrew?.length ? (
                    <div className="text-[var(--tk-muted)]">
                      {stage.benchmarkCrew.map((line) => `${line.role.trim()} ${line.count}`).join(", ")}
                    </div>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );

  async function run(lever: AccelerationLever) {
    setBusy(lever);
    try {
      await onApply(lever);
    } finally {
      setBusy(null);
    }
  }
}

function trimDays(value: number): string {
  return new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(Math.round(value * 100) / 100);
}
