"use client";

import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ErrorState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";
import { StatusBadge } from "@/components/status-badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { api, downloadUrl } from "@/lib/api";
import { GPR_LINKED_ROW_PX, PlanFactGantt } from "@/components/plan-fact-gantt";
import { GprDeadlinePanel } from "@/components/gpr-deadline-panel";
import { assumedMachineEstimate, crewDurationQuote, manualDraftRowsNote } from "@/lib/commercial-packages";
import { createStageEditor } from "@/lib/gpr-stage-editor";
import { GprResourceTree } from "@/components/gpr-resource-tree";
import { collectCalendarWarnings } from "@/lib/calendar-availability";
import { bucketsFromPositions, missingRatesInBucket } from "@/lib/cost-engine";
import { formatDate, formatMoney } from "@/lib/format";
import { linkedWorkRows } from "@/lib/gpr-linked-rows";
import { gprStageLabel } from "@/lib/gpr-stage-label";
import { visibleProcurementNumber } from "@/lib/pipeline";
import { humanizeIssues } from "@/lib/issue-text";
import { isT25uTestId, isT25uTestTitle } from "@/lib/t25u-test-fixture";
import { useStore } from "@/lib/store";
import type { CalcPosition, GprStage, GprStageResource } from "@/lib/types";
import { ProjectAiChat } from "@/components/project-ai-chat";
import { userHasSection } from "@/lib/acl";
import { canOpenCabinetPath } from "@/components/cabinet/nav";
import { inclusiveDays, incompleteTotalText, shownCategoryAmount, stageDateEdit } from "@/lib/wave23";
import { DateInputRu } from "@/components/date-input-ru";
import { purchaseMaterials } from "@/lib/work-core";

type MaterialsPreview = {
  file: File;
  rows: number;
  works: Array<{
    workName: string;
    matches: Array<{ id: string; name: string }>;
    selectedStageId: string;
  }>;
  stages: Array<{ id: string; name: string }>;
};

function PurchaseList({ stages, positions }: { stages: GprStage[]; positions: CalcPosition[] }) {
  const rows = purchaseMaterials({ stages, positions });
  return (
    <div className="mt-4" data-testid="gpr-purchase-materials">
      <h3 className="mb-2 text-sm font-semibold">Материалы к закупке</h3>
      <p className="mb-2 text-xs text-[var(--tk-muted)]">Прейскурант услуг и возвратные материалы сюда не входят.</p>
      {rows.length === 0 ? (
        <p className="text-sm text-[var(--tk-muted)]">Нет материалов к закупке.</p>
      ) : (
        <table className="w-full text-left text-sm">
          <thead className="text-xs text-[var(--tk-muted)]">
            <tr>
              <th className="py-1 pr-2">Наименование</th>
              <th className="py-1 pr-2">Ед.</th>
              <th className="py-1 pr-2 text-right">Количество</th>
              <th className="py-1 pr-2">К дате</th>
              <th className="py-1">Работа</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={`${row.name}|${row.unit}`} className="border-t border-[var(--tk-line)]">
                <td className="py-1 pr-2">{row.name}</td>
                <td className="py-1 pr-2">{row.unit}</td>
                <td className="py-1 pr-2 text-right">{row.quantity}</td>
                <td className="py-1 pr-2">{row.needBy ? formatDate(row.needBy) : "дата не назначена"}</td>
                <td className="py-1">{row.stageName || "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

export default function GprDetailPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const materialsFileRef = useRef<HTMLInputElement>(null);
  const [materialsPreview, setMaterialsPreview] = useState<MaterialsPreview | null>(null);
  const [materialsImportBusy, setMaterialsImportBusy] = useState(false);
  const [pendingStageId, setPendingStageId] = useState<string | null>(null);
  const [visibleIds, setVisibleIds] = useState<string[] | null>(null);
  const [tableScroll, setTableScroll] = useState<HTMLDivElement | null>(null);
  const [ganttScroll, setGanttScroll] = useState<HTMLDivElement | null>(null);
  const addingWork = useRef(false);
  const onVisibleStages = useCallback((stages: GprStage[]) => {
    setVisibleIds((current) => {
      const next = stages.map((stage) => stage.id);
      if (current && current.length === next.length && current.every((id, index) => id === next[index])) return current;
      return next;
    });
  }, []);
  useEffect(() => {
    setVisibleIds(null);
  }, [params.id]);
  useEffect(() => {
    if (!tableScroll || !ganttScroll) return;
    let lock = false;
    const sync = (source: HTMLElement, target: HTMLElement) => () => {
      if (lock) return;
      lock = true;
      target.scrollTop = source.scrollTop;
      lock = false;
    };
    const fromTable = sync(tableScroll, ganttScroll);
    const fromGantt = sync(ganttScroll, tableScroll);
    tableScroll.addEventListener("scroll", fromTable);
    ganttScroll.addEventListener("scroll", fromGantt);
    return () => {
      tableScroll.removeEventListener("scroll", fromTable);
      ganttScroll.removeEventListener("scroll", fromGantt);
    };
  }, [tableScroll, ganttScroll]);
  const stageEditor = useRef(createStageEditor([]));
  const stageEditorId = useRef<string | null>(null);
  const { data, user, updateSchedule, patchScheduleStage, updateCalculation, refresh } = useStore();

  if (!user) return null;
  const schedule = data.schedules.find(
    (s) => s.id === params.id && s.orgId === user.orgId
  );
  if (!schedule) return <ErrorState title="ГПР не найден" />;
  if (stageEditorId.current !== schedule.id) {
    stageEditor.current = createStageEditor(schedule.stages);
    stageEditorId.current = schedule.id;
  } else if (!stageEditor.current.pending()) {
    stageEditor.current.reset(schedule.stages);
  }

  function editStage(stageId: string, edit: (stage: GprStage) => GprStage) {
    void stageEditor.current.change(stageId, edit, (stage) => patchScheduleStage(schedule!.id, stage));
  }

  const cal = schedule.calendar;
  const calc = data.calculations.find((c) => c.id === schedule.calculationId);
  const buckets = calc
    ? bucketsFromPositions(calc.positions, calc.scenarioFactor || 1)
    : null;
  const cost = calc?.costSummary;
  const positions = calc?.positions ?? [];
  const missingRates = positions.filter((position) => position.rateMissing && !position.isWorkItem).length;
  const laborMissing = missingRatesInBucket(positions, "labor");
  const equipmentMissing = missingRatesInBucket(positions, "equipment");
  const costText = (amount: number | null | undefined) => incompleteTotalText(amount, missingRates) ?? (amount == null ? "нет данных" : formatMoney(amount));
  const categoryText = (amount: number | null | undefined, missing: number) => shownCategoryAmount(amount, missing) ?? (amount == null ? "нет данных" : formatMoney(amount));
  const supplies = (data.supplyRequests ?? []).filter(
    (s) => s.procurementId === schedule.procurementId
  );
  const calWarnings = collectCalendarWarnings(schedule.stages, supplies, 40, schedule.calendar);
  const procurement = data.procurements.find((p) => p.id === schedule.procurementId);
  // Prefer explicit planFactId so Gantt daily-fact count matches day screen for the same fixture.
  const planFact =
    data.planFacts.find((p) => p.id === procurement?.planFactId) ??
    data.planFacts.find((p) => p.procurementId === schedule.procurementId);
  const projectPath: Array<{ label: string; href: string; current?: boolean }> = [
    { label: "Заявка", href: `/cabinet/zakupki/${schedule.procurementId}` },
    { label: "Расчёт", href: `/cabinet/raschety/${schedule.calculationId}` },
    { label: "ГПР", href: `/cabinet/gpr/${schedule.id}`, current: true },
    {
      label: "Производство",
      href: procurement?.planFactId
        ? `/cabinet/proizvodstvo?planFactId=${encodeURIComponent(procurement.planFactId)}`
        : "/cabinet/proizvodstvo",
    },
  ];

  async function shiftStage(
    stageId: string,
    deltaDays: number,
    resizeDays?: number | null
  ) {
    try {
      await api("/api/gpr", {
        method: "PATCH",
        body: JSON.stringify({
          id: schedule!.id,
          action: "shiftStage",
          stageId,
          deltaDays,
          cascade: true,
          resizeDays: resizeDays ?? null,
        }),
      });
      await refresh();
      toast.success(
        deltaDays === 0
          ? "Длительность обновлена"
          : `Сдвиг ${deltaDays > 0 ? "+" : ""}${deltaDays} дн.`
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Ошибка сдвига");
    }
  }

  function patchResource(stageId: string, resourceId: string, patch: Partial<GprStageResource>) {
    editStage(stageId, (stage) => ({
      ...stage,
      resources: (stage.resources ?? []).map((resource) =>
        resource.id === resourceId ? { ...resource, ...patch } : resource
      ),
    }));
  }

  function patchPosition(positionId: string, patch: Partial<CalcPosition>) {
    if (!calc) return;
    updateCalculation(calc.id, {
      positions: calc.positions.map((position) =>
        position.id === positionId ? { ...position, ...patch } : position
      ),
    });
  }

  async function previewMaterialsFile(file: File) {
    const form = new FormData();
    form.set("scheduleId", schedule!.id);
    form.set("file", file);
    form.set("preview", "1");
    setMaterialsImportBusy(true);
    try {
      const result = await api<{
        rows: number;
        works: Array<{ workName: string; matches: Array<{ id: string; name: string }> }>;
        stages: Array<{ id: string; name: string }>;
      }>("/api/gpr/materials", { method: "POST", body: form });
      setMaterialsPreview({
        file,
        rows: result.rows,
        stages: result.stages,
        works: result.works.map((work) => ({
          ...work,
          selectedStageId: work.matches.length === 1 ? work.matches[0].id : "",
        })),
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Не удалось прочитать лист «Материалы»");
    } finally {
      setMaterialsImportBusy(false);
    }
  }

  async function importPreviewedMaterials() {
    if (!materialsPreview) return;
    const stageMap = Object.fromEntries(materialsPreview.works.map((work) => [work.workName, work.selectedStageId]));
    const form = new FormData();
    form.set("scheduleId", schedule!.id);
    form.set("file", materialsPreview.file);
    form.set("stageMap", JSON.stringify(stageMap));
    setMaterialsImportBusy(true);
    try {
      const result = await api<{ imported: number; stages: number }>("/api/gpr/materials", { method: "POST", body: form });
      await refresh();
      setMaterialsPreview(null);
      toast.success(`Импортировано материалов: ${result.imported} · работ: ${result.stages}`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Не удалось импортировать материалы");
    } finally {
      setMaterialsImportBusy(false);
    }
  }

  return (
    <div>
      <nav
        aria-label="Путь проекта"
        className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-[var(--tk-line)] bg-white/80 px-3 py-2 text-sm"
        data-testid="project-matryoshka"
      >
        {projectPath.map((step, index) => {
          const open = Boolean(step.current) || canOpenCabinetPath(user, step.href);
          return (
          <span key={step.label} className="inline-flex items-center gap-2">
            {open ? (
            <Link
              href={step.href}
              aria-current={step.current ? "step" : undefined}
              className={
                step.current
                  ? "rounded-md bg-[var(--tk-ink)] px-2 py-1 font-medium text-white"
                  : "text-[var(--tk-ink)] underline decoration-[var(--tk-line)] underline-offset-2 hover:decoration-current"
              }
            >
              {step.label}
            </Link>
            ) : (
              <span className="text-[var(--tk-ink)]">{step.label}</span>
            )}
            {index < projectPath.length - 1 ? (
              <span aria-hidden="true" className="text-[var(--tk-muted)]">›</span>
            ) : null}
          </span>
          );
        })}
        <span className="ml-auto text-xs text-[var(--tk-muted)]">
          {procurement ? visibleProcurementNumber(procurement) : `Заявка ${schedule.procurementId}`}
        </span>
      </nav>
      <PageHeader
        title={schedule.title}
        description={`Расчёт «${
          data.calculations.find((c) => c.id === schedule.calculationId)?.title ??
          "—"
        }» · v${schedule.version} · календарь ${cal?.hoursPerShift ?? 8}ч × ${
          cal?.shiftsPerDay ?? 1
        } смен`}
        actions={
          <>
            <Button variant="outline" onClick={() => router.push("/cabinet/gpr")}>Назад</Button>
            {userHasSection(user, "gpr") ? (
              <ProjectAiChat
                procurementId={schedule.procurementId}
                projectTitle={schedule.title}
                screen="gpr"
              />
            ) : null}
            <StatusBadge status={schedule.status} />
            <input
              ref={materialsFileRef}
              type="file"
              accept=".xlsx,.xls"
              className="hidden"
              aria-label="Загрузить материалы из Excel"
              onChange={async (event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (!file) return;
                await previewMaterialsFile(file);
              }}
            />
            <Button variant="outline" disabled={materialsImportBusy} onClick={() => materialsFileRef.current?.click()}>
              Загрузить материалы XLSX
            </Button>
            {userHasSection(user, "gpr") ? (
              <Button
                variant="outline"
                data-testid="gpr-recalculate"
                onClick={() => {
                  void api("/api/gpr", {
                    method: "PATCH",
                    body: JSON.stringify({ id: schedule.id, action: "recalculateSchedule" }),
                  }).then(() => refresh())
                    .then(() => toast.success("ГПР пересчитан. Себестоимость не менялась, план расходов обновлён по графику"))
                    .catch((error: unknown) => toast.error(error instanceof Error ? error.message : "Не удалось пересчитать ГПР"));
                }}
              >
                Пересчитать ГПР
              </Button>
            ) : null}
            <Button
              variant="outline"
              onClick={() => {
                updateSchedule(schedule.id, {
                  version: schedule.version + 1,
                });
                toast.success("Создана новая версия ГПР");
              }}
            >
              Новая версия
            </Button>
            <Button
              onClick={() => {
                downloadUrl(`/api/export?kind=gpr-xlsx&id=${schedule.id}`);
                toast.success("Скачивание XLSX…");
              }}
            >
              Экспорт таблицы
            </Button>
          </>
        }
      />

      {materialsPreview ? (
        <section className="mb-6 rounded-xl border border-[var(--tk-line)] bg-white p-4" aria-label="Сопоставление материалов с работами ГПР">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="font-semibold">Материалы из {materialsPreview.file.name}</h2>
              <p className="mt-1 text-sm text-[var(--tk-muted)]">Строк: {materialsPreview.rows}. Проверьте, к какой работе ГПР относится каждая группа. Повторный импорт заменит только ранее импортированные строки из клиентского листа.</p>
            </div>
            <div className="flex gap-2">
              <Button variant="outline" disabled={materialsImportBusy} onClick={() => setMaterialsPreview(null)}>Отмена</Button>
              <Button disabled={materialsImportBusy || materialsPreview.works.some((work) => !work.selectedStageId)} onClick={() => void importPreviewedMaterials()}>
                {materialsImportBusy ? "Импорт…" : "Импортировать материалы"}
              </Button>
            </div>
          </div>
          <div className="mt-4 max-h-80 space-y-2 overflow-auto">
            {materialsPreview.works.map((work, index) => (
              <label key={work.workName} className="grid gap-2 text-sm md:grid-cols-[minmax(0,1fr)_minmax(16rem,24rem)] md:items-center">
                <span>{work.workName}{work.matches.length === 1 ? <span className="ml-2 text-xs text-emerald-700">совпадение найдено</span> : <span className="ml-2 text-xs text-amber-700">выберите вручную</span>}</span>
                <select
                  className="h-9 rounded-md border border-[var(--tk-line)] bg-white px-2"
                  aria-label={`Работа ГПР для ${work.workName}`}
                  value={work.selectedStageId}
                  onChange={(event) => setMaterialsPreview((current) => current ? ({ ...current, works: current.works.map((item, i) => i === index ? { ...item, selectedStageId: event.target.value } : item) }) : current)}
                >
                  <option value="">Выберите этап ГПР</option>
                  {materialsPreview.stages.map((stage) => <option key={stage.id} value={stage.id}>{stage.name}</option>)}
                </select>
              </label>
            ))}
          </div>
        </section>
      ) : null}

      {schedule.scheduleLogic !== "sections-fs-crew" ? (
        <div className="mb-4 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950" data-testid="gpr-old-logic-banner">
          График построен старой логикой. «Пересчитать ГПР» заново ставит связи, фазы и бригаду. Введённая численность и выработка сохраняются, деньги расчёта не меняются.
        </div>
      ) : null}

      {isT25uTestId(schedule.id) || isT25uTestTitle(schedule.title) ? (
        <div
          className="mb-4 rounded-xl border border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-950"
          data-testid="t25u-test-banner"
        >
          Изолированный приёмочный ГПР · демонстрационные данные.
        </div>
      ) : null}

      {(schedule.conflicts?.length ?? 0) > 0 ? (
        <div
          className="mb-4 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-950"
          data-testid="gantt-dependency-conflict"
        >
          <p className="font-semibold">Конфликт зависимостей</p>
          <ul className="mt-1 list-disc space-y-1 pl-5">
            {schedule.conflicts!.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {(() => {
        const manualRows = manualDraftRowsNote(calc?.positions ?? []);
        const stored = schedule.assumptions ?? [];
        const assumptions = manualRows && !stored.some((item) => item.includes("LAB-1") || item.includes("LAB-2"))
          ? [...stored, manualRows]
          : stored;
        if (!assumptions.length) return null;
        return (
        <div className="mb-4 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950" data-testid="gpr-assumptions">
          <p className="font-semibold">Черновик требует подтверждения</p>
          <ul className="mt-1 list-disc space-y-1 pl-5">{assumptions.map((assumption) => <li key={assumption}>{assumption}</li>)}</ul>
        </div>
        );
      })()}

      <GprDeadlinePanel
        schedule={schedule}
        onApply={async (lever) => {
          try {
            await api("/api/gpr", {
              method: "PATCH",
              body: JSON.stringify({ id: schedule.id, action: "applyAcceleration", lever }),
            });
            await refresh();
            toast.success(lever === "shift" ? "Смена добавлена, срок и цена пересчитаны" : "Механизм добавлен, срок и цена пересчитаны");
          } catch (error) {
            toast.error(error instanceof Error ? error.message : "Не удалось применить рычаг");
          }
        }}
      />

      <div className="mb-6 xl:overflow-x-hidden" data-testid="gpr-project-screen">
        <div className="grid items-start gap-4 xl:grid-cols-[minmax(34rem,42rem)_minmax(0,1fr)] xl:gap-0 xl:overflow-hidden xl:rounded-xl xl:border xl:border-[var(--tk-line)] xl:bg-white">
        <section className="min-w-0 rounded-xl border border-[var(--tk-line)] bg-white/90 p-3 xl:rounded-none xl:border-0 xl:border-r" data-testid="gpr-work-table">
          <h2 className="mb-2 flex h-8 items-center text-sm font-semibold">Виды работ</h2>
          <div ref={setTableScroll} className="max-h-[70vh] overflow-x-hidden overflow-y-auto" data-testid="gpr-work-scroll">
            <table className="w-full table-fixed text-left text-xs">
              <thead className="sticky top-0 z-10 bg-white">
                <tr className="text-[var(--tk-muted)]" style={{ height: GPR_LINKED_ROW_PX }}>
                  <th className="w-[28%] py-1 pr-2">Название</th>
                  <th className="w-[24%] py-1 pr-2">Начало</th>
                  <th className="w-[24%] py-1 pr-2">Окончание</th>
                  <th className="w-[8%] py-1 pr-2">Дней</th>
                  <th className="w-[16%] py-1">После</th>
                </tr>
              </thead>
              <tbody>
                {linkedWorkRows(schedule.stages, visibleIds).map((stage) => (
                  <tr key={stage.id} className="border-t border-[var(--tk-line)]" style={{ height: GPR_LINKED_ROW_PX }} data-testid={`gpr-work-row-${stage.id}`}>
                    <td className="overflow-hidden py-1 pr-2 align-middle">
                      <div className="truncate" title={gprStageLabel(stage).text}>{gprStageLabel(stage).text}</div>
                    </td>
                    <td className="py-1 pr-2 align-middle">
                      <DateInputRu
                        id={`gpr-start-${stage.id}`}
                        data-testid={`gpr-start-${stage.id}`}
                        className="h-7 w-full min-w-0 px-1 text-[11px]"
                        value={stage.start}
                        onChange={(next) => {
                          const edit = stageDateEdit(stage, "start", next);
                          if (!edit.ok) {
                            toast.error(edit.message);
                            return false;
                          }
                          if (edit.deltaDays === 0) return;
                          void shiftStage(stage.id, edit.deltaDays, edit.resizeDays);
                        }}
                      />
                    </td>
                    <td className="py-1 pr-2 align-middle">
                      <DateInputRu
                        id={`gpr-end-${stage.id}`}
                        data-testid={`gpr-end-${stage.id}`}
                        className="h-7 w-full min-w-0 px-1 text-[11px]"
                        value={stage.end}
                        onChange={(next) => {
                          const edit = stageDateEdit(stage, "end", next);
                          if (!edit.ok) {
                            toast.error(edit.message);
                            return false;
                          }
                          if (edit.end === stage.end) return;
                          void shiftStage(stage.id, edit.deltaDays, edit.resizeDays);
                        }}
                      />
                    </td>
                    <td className="py-1 pr-2 align-middle">{inclusiveDays(stage.start, stage.end)}</td>
                    <td className="py-1 align-middle">
                      <select
                        aria-label={`После какой работы: ${stage.name}`}
                        className="max-w-full rounded border bg-white px-1 py-0.5"
                        value={stage.dependsOn ?? ""}
                        onChange={(event) => {
                          void api("/api/gpr", {
                            method: "PATCH",
                            body: JSON.stringify({ id: schedule.id, action: "setPredecessor", stageId: stage.id, dependsOn: event.target.value || null }),
                          }).then(() => refresh()).catch((error: unknown) => toast.error(error instanceof Error ? error.message : "Не удалось задать зависимость"));
                        }}
                      >
                        <option value="">не задано</option>
                        {schedule.stages.filter((item) => item.id !== stage.id).map((item) => (
                          <option key={item.id} value={item.id}>{gprStageLabel(item).text}</option>
                        ))}
                      </select>
                      <button type="button" className="mt-0.5 block underline" onClick={() => setPendingStageId(stage.id)}>Удалить</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <form className="mt-3 flex flex-wrap gap-2" onSubmit={(event) => {
            event.preventDefault();
            if (addingWork.current) return;
            const form = event.currentTarget;
            const name = new FormData(form).get("work");
            if (typeof name !== "string" || !name.trim()) return;
            addingWork.current = true;
            const today = new Date().toISOString().slice(0, 10);
            const stage = { id: `gs-${crypto.randomUUID()}`, name: name.trim(), start: today, end: today, sequence: schedule.stages.length + 1, crewSize: 0, createdBy: user.id };
            void stageEditor.current.add(stage, (next) => patchScheduleStage(schedule.id, next)).then(() => {
              form.reset();
              toast.success("Вид работ добавлен", {
                duration: 10_000,
                action: {
                  label: "Отменить",
                  onClick: () => {
                    void api("/api/gpr", { method: "PATCH", body: JSON.stringify({ id: schedule.id, action: "deleteStage", stageId: stage.id }) })
                      .then(() => refresh())
                      .catch((error: unknown) => toast.error(error instanceof Error ? error.message : "Не удалось отменить"));
                  },
                },
              });
            }).finally(() => {
              addingWork.current = false;
            });
          }}>
            <Input name="work" aria-label="Новый вид работ" placeholder="Новый вид работ" className="h-8" />
            <Button type="submit" size="sm">Добавить</Button>
          </form>
        </section>
        <div className="min-w-0 p-3" data-testid="gantt-track">
          <PlanFactGantt
            stages={schedule.stages}
            entries={planFact?.entries}
            dailyFacts={planFact?.dailyFacts}
            planFactId={planFact?.id}
            filterScope={schedule.id}
            weekendDays={schedule.calendar?.weekendDays}
            timelineOnly
            scrollElementRef={setGanttScroll}
            onVisibleStages={onVisibleStages}
            onShift={(id, d, resize) => shiftStage(id, d, resize)}
          />
        </div>
        </div>
      </div>

      <div
        className="mb-6 rounded-xl border border-[var(--tk-line)] bg-white/80 p-5"
        data-testid="gpr-cost-summary"
      >
        <h2 className="mb-2 font-[family-name:var(--font-display)] text-base">
          Сводка ГПР / себестоимость (без двойного счёта)
        </h2>
        {cost && buckets ? (
          <>
            {(cost.totalsIncomplete || (cost.incomplete?.length ?? 0) > 0) && (
              <Alert className="mb-3" data-testid="gpr-incomplete-banner">
                <AlertTitle>Итоги неполны</AlertTitle>
                <AlertDescription>
                  Себестоимость и цена не считаются подтверждёнными:{" "}
                  {humanizeIssues(cost.incomplete ?? []).join("; ") ||
                    "есть незаполненные ставки"}
                </AlertDescription>
              </Alert>
            )}
            <dl className="grid gap-2 text-sm sm:grid-cols-3">
              {cost.resourceSlices ? (
                <>
                  <div data-testid="gpr-slice-v">
                    Прямые затраты
                    {cost.totalsIncomplete || cost.resourceSlices.partial
                      ? " · расчёт неполный"
                      : ""}
                    : {categoryText(cost.resourceSlices.direct, missingRates)}
                  </div>
                  <div data-testid="gpr-slice-w">
                    Накладные 43%
                    {cost.totalsIncomplete || cost.resourceSlices.partial
                      ? " · расчёт неполный"
                      : ""}
                    : {categoryText(cost.resourceSlices.overhead, missingRates)}
                  </div>
                  <div data-testid="gpr-slice-x">
                    Себестоимость с накладными
                    {cost.totalsIncomplete || cost.resourceSlices.partial
                      ? " · расчёт неполный"
                      : ""}
                    : {costText(cost.resourceSlices.costWithOh)}
                  </div>
                  <div data-testid="gpr-slice-y">
                    Прибыль
                    {cost.totalsIncomplete || cost.resourceSlices.partial
                      ? " · расчёт неполный"
                      : ""}
                    : {categoryText(cost.resourceSlices.profit, missingRates)}
                  </div>
                  <div data-testid="gpr-slice-z">
                    Итого
                    {cost.totalsIncomplete || cost.resourceSlices.partial
                      ? " · расчёт неполный"
                      : ""}
                    : {costText(cost.resourceSlices.total)}
                  </div>
                  <div data-testid="gpr-materials-cost">
                    Материалы:{" "}
                    {cost.resourceSlices.materials > 0
                      ? formatMoney(cost.resourceSlices.materials)
                      : "нет данных"}
                  </div>
                  <div data-testid="gpr-labor-cost">
                    Люди: {categoryText(cost.resourceSlices.labor, laborMissing)}
                  </div>
                  <div data-testid="gpr-equipment-cost">
                    Техника: {categoryText(cost.resourceSlices.equipment, equipmentMissing)}
                  </div>
                  {buckets && buckets.other > 0 ? (
                    <div data-testid="gpr-other-cost">
                      Прочие: {formatMoney(buckets.other)}
                    </div>
                  ) : null}
                </>
              ) : (
                <>
                  <div>Прямые · труд: {categoryText(buckets.labor, laborMissing)}</div>
                  <div data-testid="gpr-materials-cost">
                    Прямые · материалы:{" "}
                    {buckets.materialsUnpriced
                      ? "нет данных"
                      : formatMoney(buckets.materials)}
                  </div>
                  <div>Прямые · техника: {categoryText(buckets.equipment, equipmentMissing)}</div>
                  {buckets.other > 0 ? (
                    <div data-testid="gpr-other-cost">
                      Прочие: {formatMoney(buckets.other)}
                    </div>
                  ) : null}
                  <div>
                    Себестоимость без резерва: {costText(cost.C0)}
                    {cost.totalsIncomplete ? " · неполно" : ""}
                  </div>
                  <div>Резерв: {costText(cost.reserve)}</div>
                  <div>Себестоимость с резервом: {costText(cost.C)}</div>
                  <div>Прибыль: {categoryText(cost.profit, missingRates)}</div>
                  <div>Цена без НДС: {costText(cost.priceExVat)}</div>
                </>
              )}
              {(cost.reserve > 0 || (cost.manualLines?.length ?? 0) > 0) ? (
                <div className="sm:col-span-3 text-sm" data-testid="gpr-official-economics">
                  Накладные: {formatMoney(cost.overhead ?? cost.resourceSlices?.overhead ?? 0)}
                  {cost.manualLines?.includes("overhead") ? " · ручная правка" : ""}.
                  {" "}Непредвиденные: {formatMoney(cost.reserve)}
                  {cost.manualLines?.includes("reserve") ? " · ручная правка" : ""}.
                  {" "}Прибыль: {formatMoney(cost.profit)}
                  {cost.manualLines?.includes("profit") ? " · ручная правка" : ""}.
                  {" "}Официальная цена без НДС: {formatMoney(cost.priceExVat)}. Непредвиденные не входят в базу наценки.
                </div>
              ) : null}
              <div>
                НДС:{" "}
                {cost.vatAmount == null
                  ? "нет данных"
                  : formatMoney(cost.vatAmount)}
              </div>
            </dl>
          </>
        ) : (
          <p className="text-sm text-[var(--tk-muted)]">
            Сводка появится после пересчёта итогов в связанном черновике
            расчёта. Здесь нет угаданных Excel-формул.
          </p>
        )}
        <p className="mt-2 text-xs text-[var(--tk-muted)]">
          Материалы/труд/техника — из позиций расчёта. Строка ресурсов этапа без
          подтверждённой ставки не становится 0 ₽ в цене. Накладные расходы и сметная прибыль не дублируются в
          прямых. После сдвига дат автобусные дни и сводка пересчитываются.
        </p>
      </div>

      {calWarnings.length > 0 ? (
        <div
          className="mb-6 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm"
          data-testid="gpr-calendar-warnings"
        >
          <h2 className="mb-2 font-medium">Календарь · доступность</h2>
          <ul className="space-y-1 text-amber-950">
            {calWarnings.map((w, i) => (
              <li key={`${w.kind}-${i}`}>{w.message}</li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="mb-6 overflow-x-auto rounded-xl border border-[var(--tk-line)] bg-white/80 p-5">
        <h2 className="mb-2 font-[family-name:var(--font-display)] text-base">
          Ресурсный график · работа и вложенные ресурсы
        </h2>
        <GprResourceTree
          stages={schedule.stages}
          positions={calc?.positions ?? []}
          params={calc?.resourceScheduleParams}
          onPatchResource={patchResource}
          onPatchPosition={patchPosition}
        />
        <PurchaseList stages={schedule.stages} positions={calc?.positions ?? []} />
      </div>

      <div className="space-y-3">
        <h2 className="font-[family-name:var(--font-display)] text-base">
          Этапы · мощность · зависимости
        </h2>
        {schedule.stages
          .slice()
          .sort((a, b) => a.sequence - b.sequence)
          .map((stage) => (
            <div
              key={stage.id}
              className="grid gap-2 rounded-xl border border-[var(--tk-line)] bg-white/80 p-3 sm:grid-cols-2 lg:grid-cols-6"
            >
              <div className="sm:col-span-2 lg:col-span-6 flex justify-end">
                <Button size="sm" variant="ghost" onClick={() => setPendingStageId(stage.id)}>
                  Удалить этап
                </Button>
              </div>
              <div className="sm:col-span-2 lg:col-span-6 text-sm font-medium" title={gprStageLabel(stage).title}>
                {gprStageLabel(stage).text}
              </div>
              <Input
                value={stage.name}
                title={gprStageLabel(stage).title}
                aria-label={`Название этапа ${stage.sequence}`}
                onChange={(e) => {
                  const name = e.target.value;
                  editStage(stage.id, (item) => ({ ...item, name }));
                }}
              />
              <div className="rounded-lg border border-[var(--tk-line)] bg-white px-3 py-2" data-testid={`stage-work-link-${stage.id}`}>
                <div className="mb-2 text-xs font-medium text-[var(--tk-muted)]">Виды работ план-факта</div>
                <div className="max-h-28 space-y-1 overflow-y-auto">
                  {[...new Set([
                    ...(planFact?.entries ?? []).map((entry) => entry.workName.trim()).filter(Boolean),
                    ...(stage.workNames ?? (stage.workName ? [stage.workName] : [])),
                  ])].map((workName) => {
                    const selected = stage.workNames?.length ? stage.workNames : stage.workName ? [stage.workName] : [];
                    return (
                      <label key={workName} className="flex cursor-pointer items-center gap-2 text-xs">
                        <Checkbox
                          checked={selected.includes(workName)}
                          aria-label={`Связать ${stage.name} с работой ${workName}`}
                          onCheckedChange={(checked) => {
                            const nextNames = checked
                              ? [...new Set([...selected, workName])]
                              : selected.filter((name) => name !== workName);
                            editStage(stage.id, (item) => {
                              const next = { ...item, workNames: nextNames };
                              if (nextNames[0]) next.workName = nextNames[0];
                              else delete next.workName;
                              return next;
                            });
                          }}
                        />
                        <span>{workName}</span>
                      </label>
                    );
                  })}
                  {!planFact?.entries.length && !stage.workName && !stage.workNames?.length ? (
                    <div className="text-xs text-[var(--tk-muted)]">Сначала добавьте работы в план-факт</div>
                  ) : null}
                </div>
              </div>
              <Input
                type="number"
                min={0}
                value={stage.crewSize ?? 0}
                title="Численность"
                aria-label={`Численность бригады · ${stage.name}`}
                onChange={(e) => {
                  const crew = Math.max(0, Number(e.target.value) || 0);
                  editStage(stage.id, (s) => {
                      const next = { ...s, crewSize: crew, crewSizeManual: crew > 0 };
                      const hours = next.formulaVolume;
                      const shiftHours = next.outputPerShift11h ?? schedule.calendar?.hoursPerShift ?? 11;
                      const shifts = next.durationShifts ?? schedule.calendar?.shiftsPerDay ?? 2;
                      const machineStage = /маш\.-ч|парк задаёт ПТО|Оценка при \d+ машин/u.test(next.durationNote ?? "");
                      const quoted = next.benchmarkSource?.startsWith("Нормативные часы") && crew > 0 && hours != null && hours > 0
                        ? crewDurationQuote(hours, crew, shiftHours, shifts, machineStage ? "маш.-ч" : "чел.-ч")
                        : null;
                      const cleared = machineStage && crew <= 0 && hours != null && hours > 0
                        ? assumedMachineEstimate(hours, shiftHours, shifts)
                        : null;
                      return {
                        ...next,
                        ...(quoted ? {
                          durationDays: quoted.days,
                          mechanismCount: crew,
                          durationBasis: "output_shift" as const,
                          durationNote: quoted.note + ((next.durationNote ?? "").includes("Производительность не пересчитана") ? " Зима и север длительность не меняют. Производительность не пересчитана." : ""),
                        } : cleared ? {
                          durationDays: null,
                          mechanismCount: null,
                          durationBasis: "unconfirmed" as const,
                          durationNote: cleared,
                        } : {}),
                        resources: (next.resources ?? []).map((r) => {
                          if (r.kind === "labor" && /бригада/i.test(r.name)) {
                            return { ...r, quantity: crew };
                          }
                          return r;
                        }),
                      };
                  });
                }}
              />
              {stage.benchmarkSource?.startsWith("Оценка без источника") ? (
                <Input
                  type="number"
                  min={0}
                  step="any"
                  title="Оценка без источника, можно изменить"
                  aria-label={`Оценка без источника · ${stage.name}`}
                  value={stage.dailyOutput ?? ""}
                  onChange={(e) => {
                    const perDay = Number(e.target.value);
                    if (!(perDay > 0)) return;
                    const volume = stage.formulaVolume ?? stage.planVolume ?? 0;
                    editStage(stage.id, (item) => ({ ...item, dailyOutput: perDay, outputManual: true, ...(volume > 0 ? { durationDays: volume / perDay } : {}) }));
                  }}
                />
              ) : null}
              <Input
                type="number"
                min={0}
                step="any"
                placeholder="объём этапа"
                title="План объёма этапа (физ.)"
                aria-label={`План объёма этапа · ${stage.name}`}
                data-testid={`stage-plan-volume-${stage.id}`}
                value={
                  stage.planVolume == null ? "" : String(stage.planVolume)
                }
                onChange={(e) => {
                  const raw = e.target.value.trim();
                  editStage(stage.id, (item) => ({
                    ...item,
                    planVolume: raw === "" ? null : Number(raw) || 0,
                  }));
                }}
              />
              <Input
                type="number"
                min={1}
                value={stage.hoursPerShift ?? 8}
                title="Часов в смене"
                aria-label={`Часов в смене · ${stage.name}`}
                onChange={(e) => {
                  const hoursPerShift = Number(e.target.value) || 8;
                  editStage(stage.id, (item) => ({ ...item, hoursPerShift }));
                }}
              />
              <div className="flex items-center text-xs text-[var(--tk-muted)]">
                {stage.dependencyType ?? "—"}
                {stage.dependsOn
                  ? ` ← ${
                      schedule.stages.find((s) => s.id === stage.dependsOn)
                        ?.name ?? stage.dependsOn
                    }`
                  : " без предка"}
              </div>
            </div>
          ))}
      </div>
      <Dialog open={pendingStageId != null} onOpenChange={(open) => { if (!open) setPendingStageId(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Удалить этап?</DialogTitle>
            <DialogDescription>
              Этап «{schedule.stages.find((item) => item.id === pendingStageId)?.name ?? ""}» будет удалён из графика.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setPendingStageId(null)}>Отмена</Button>
            <Button onClick={() => {
              const stageId = pendingStageId;
              setPendingStageId(null);
              if (!stageId) return;
              void api("/api/gpr", {
                method: "PATCH",
                body: JSON.stringify({ id: schedule.id, action: "deleteStage", stageId }),
              }).then(() => refresh()).then(() => toast.success("Этап удалён")).catch((error: unknown) => {
                toast.error(error instanceof Error ? error.message : "Не удалось удалить этап");
              });
            }}>Удалить</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
