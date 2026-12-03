import { shouldRetrySync } from "@/lib/wave23";
import { assertOrgAccess } from "@/server/acl";
import { insertJob, listJobs, mutateAppData, readAppData, saveProcurementSyncStatus, updateJob } from "@/server/db";
import { analyzeUpload } from "@/server/grand-smeta";
import { detectArchiveFormat } from "@/server/safe-archive";
import {
  getProcurementSource,
  type KonturSearchFilters,
  type ProcurementNoticeDraft,
} from "@/server/procurement-source";
import { reanalyzeDocument, refreshProcurementAnalytics } from "@/server/repo";
import { readUpload } from "@/server/uploads";

/** Normalized notice number for dedup (strip -DUP/-AUTO suffixes). */
export function normalizeProcurementNumber(number: string): string {
  return number
    .trim()
    .toUpperCase()
    .replace(/-(DUP|AUTO)(\d*)?$/i, "")
    .replace(/[:.]$/, "");
}

function applyDedup(data: ReturnType<typeof readAppData>): number {
  let duplicates = 0;
  const byOrg = new Map<string, typeof data.procurements>();
  for (const p of data.procurements) {
    const list = byOrg.get(p.orgId) ?? [];
    list.push(p);
    byOrg.set(p.orgId, list);
  }
  const canon = new Map<string, string>();
  for (const [orgId, list] of byOrg) {
    const sorted = [...list].sort(
      (a, b) =>
        new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
    );
    for (const p of sorted) {
      const key = `${orgId}|${normalizeProcurementNumber(p.number)}`;
      if (!canon.has(key)) {
        canon.set(key, p.id);
        continue;
      }
      const originalId = canon.get(key)!;
      if (p.id === originalId || p.duplicateOf === originalId) continue;
      duplicates += 1;
      data.procurements = data.procurements.map((x) =>
        x.id === p.id
          ? {
              ...x,
              reviewStatus: "dublirovana" as const,
              duplicateOf: originalId,
              tags: x.tags.includes("дубликат")
                ? x.tags
                : [...x.tags, "дубликат"],
            }
          : x
      );
    }
  }
  return duplicates;
}

function sourceAttachmentId(number: string) {
  const slug = number.replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
  return `a-src-${slug || "notice"}`;
}

function insertNotice(
  data: ReturnType<typeof readAppData>,
  orgId: string,
  notice: ProcurementNoticeDraft,
  now: string
) {
  const sourceAttachment = {
    id: sourceAttachmentId(notice.number),
    name: notice.attachmentName ?? "Документы не приложены",
    type: notice.attachmentType ?? "—",
    size: notice.attachmentSize ?? "—",
    ...(notice.attachmentUrl ? { sourceUrl: notice.attachmentUrl } : {}),
  };
  const imported = data.procurements.find(
    (p) =>
      p.orgId === orgId &&
      p.source === notice.source &&
      normalizeProcurementNumber(p.number) === normalizeProcurementNumber(notice.number)
  );
  if (imported) {
    imported.number = notice.number;
    if (notice.externalId) imported.externalId = notice.externalId;
    imported.title = notice.title;
    imported.customer = notice.customer;
    imported.region = notice.region;
    imported.deadline = notice.deadline;
    if (notice.sourceUrl) imported.sourceUrl = notice.sourceUrl;
    if (imported.nmck == null) imported.nmck = notice.nmck;
    imported.attachments = [
      ...imported.attachments.filter((attachment) =>
        !attachment.id.startsWith("a-auto-") && !attachment.id.startsWith("a-src-")
      ),
      sourceAttachment,
    ];
    imported.tags = [...new Set([...imported.tags, ...(notice.tags ?? [])])];
    return false;
  }
  const exists = data.procurements.some(
    (p) => p.orgId === orgId && p.number === notice.number
  );
  if (exists) return false;
  data.procurements.unshift({
    id: `p-auto-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    orgId,
    number: notice.number,
    ...(notice.externalId ? { externalId: notice.externalId } : {}),
    title: notice.title,
    customer: notice.customer,
    region: notice.region,
    nmck: notice.nmck,
    deadline: notice.deadline,
    source: notice.source,
    ...(notice.sourceUrl ? { sourceUrl: notice.sourceUrl } : {}),
    status: "zagruzheno",
    reviewStatus: "novaya",
    syncStatus: "aktualno",
    syncAt: now,
    attachments: [sourceAttachment],
    documentIds: [],
    tags: notice.tags ?? ["автосинхронизация"],
    createdAt: now,
  });
  return true;
}

export async function runProcurementSync(actorId: string, filters?: KonturSearchFilters) {
  const id = `job-sync-${Date.now()}`;
  const createdAt = new Date().toISOString();
  insertJob({
    id,
    type: "procurement_sync",
    status: "running",
    detail: "Синхронизация источника закупок…",
    createdAt,
  });

  try {
    const snapshot = readAppData();
    const actor = snapshot.users.find((u) => u.id === actorId);
    const isSuper = actor?.role === "superadmin";
    const orgId = actor?.orgId ?? "org-alfa";
    const source = getProcurementSource();
    let feed = await source.fetchNotices(orgId, filters);
    if (feed.status === "error" && shouldRetrySync(feed.detail)) {
      await new Promise((resolve) => setTimeout(resolve, process.env.VITEST ? 0 : 400));
      feed = await source.fetchNotices(orgId, filters);
    }
    saveProcurementSyncStatus(source.id, feed.status, feed.detail);

    const result = mutateAppData((data) => {
      const now = new Date().toISOString();
      let updated = 0;
      let inserted = 0;
      const sourceReady = feed.status === "ok" || feed.status === "demo";

      // Touch existing cards only when the feed is usable; never invent status for not_configured.
      data.procurements = data.procurements.map((p) => {
        if (actor && !isSuper && p.orgId !== actor.orgId) return p;
        updated += 1;
        if (!sourceReady) {
          return { ...p, syncAt: now };
        }
        if (p.syncStatus === "oshibka_sinhronizacii") {
          return {
            ...p,
            syncStatus: "aktualno" as const,
            syncAt: now,
            status: p.status === "oshibka" ? ("zagruzheno" as const) : p.status,
          };
        }
        if (p.syncStatus === "ustarelo") {
          return { ...p, syncStatus: "aktualno" as const, syncAt: now };
        }
        return { ...p, syncAt: now, syncStatus: "aktualno" as const };
      });

      for (const notice of feed.notices) {
        if (insertNotice(data, orgId, notice, now)) inserted += 1;
      }

      const duplicates = applyDedup(data);

      const notifyBody =
        feed.status === "not_configured"
          ? `Источник не подключён (${source.id}): новых заявок нет. ${feed.detail}`
          : duplicates > 0
            ? `Источник «${source.id}»: добавлено ${inserted}, дублей ${duplicates}`
            : `Источник «${source.id}»: добавлено ${inserted}. ${feed.detail}`;

      data.notifications.unshift({
        id: `n-sync-${Date.now()}`,
        userId: actorId,
        title:
          feed.status === "error" ? "Синхронизация: ошибка источника" : feed.status === "not_configured"
            ? "Синхронизация: источник не настроен"
            : "Синхронизация завершена",
        body: notifyBody,
        read: false,
        at: now,
        href: "/cabinet/zakupki",
      });

      data.auditLog.unshift({
        id: `aud-sync-${Date.now()}`,
        at: now,
        actorId,
        action: "sync",
        entity: "procurement",
        entityId: "feed",
        detail: `Синхронизация (${source.id}/${feed.status}): обновлено ${updated}, добавлено ${inserted}, дублей ${duplicates}; ${feed.detail}`,
      });
      return data;
    });

    updateJob(id, {
      status: feed.ok ? "done" : "error",
      detail:
        feed.status === "error" ? `Ошибка источника: ${feed.detail}` : feed.status === "not_configured"
          ? `Источник «${source.id}» не подключён — без выдуманных заявок`
          : feed.status === "demo"
            ? `Демо-синхронизация «${source.id}» завершена`
            : `Синхронизация «${source.id}» завершена`,
      finishedAt: new Date().toISOString(),
    });

    return { jobId: id, jobs: listJobs(), data: result, feed };
  } catch (error) {
    const message =
      error instanceof Error ? error.message.slice(0, 200) : "ошибка sync";
    updateJob(id, {
      status: "error",
      detail: `Ошибка синхронизации: ${message}`,
      finishedAt: new Date().toISOString(),
    });
    throw error;
  }
}

export async function runReanalyzePipeline(
  actorId: string,
  documentId: string,
  options: { useLlm?: boolean } = {}
) {
  const id = `job-reanalyze-${Date.now()}`;
  const useLlm = Boolean(options.useLlm);
  insertJob({
    id,
    type: "document_reanalyze",
    status: "running",
    detail: useLlm
      ? `Разбор документа ${documentId} (локально + модель)`
      : `Разбор документа ${documentId} (локально)`,
    createdAt: new Date().toISOString(),
  });
  try {
    const snapshot = readAppData();
    const actor = snapshot.users.find((u) => u.id === actorId);
    if (!actor || actor.blocked) throw new Error("Пользователь не найден");
    const existing = snapshot.documents.find((item) => item.id === documentId);
    if (!existing) throw new Error("Документ не найден");
    // Org ACL BEFORE readUpload / analyzeUpload / any paid model call.
    assertOrgAccess(actor, existing.orgId, "документа");
    const buf = existing.storedPath ? readUpload(existing.storedPath) : null;
    const archiveFormat = buf ? detectArchiveFormat(existing.fileName ?? "file", buf) : "none";
    if (buf && archiveFormat !== "none") {
      const { reextractStoredArchive } = await import("@/server/archive-ingest");
      await reextractStoredArchive(actorId, documentId);
      if (existing.procurementId) {
        refreshProcurementAnalytics(actorId, existing.procurementId);
      }
      updateJob(id, {
        status: "done",
        detail: `Архив ${documentId} распакован повторно`,
        finishedAt: new Date().toISOString(),
      });
      return { jobId: id, data: readAppData(), jobs: listJobs() };
    }
    const prepared = buf
      ? await analyzeUpload(
          existing.fileName ?? "file",
          existing.fileType ?? "xlsx",
          buf,
          { useLlm, heavyOcr: false, category: existing.category, title: existing.title }
        )
      : null;
    const data = reanalyzeDocument(actorId, documentId, prepared);
    if (existing.procurementId) {
      refreshProcurementAnalytics(actorId, existing.procurementId);
    }
    updateJob(id, {
      status: "done",
      detail: useLlm
        ? `Документ ${documentId} разобран (модель по запросу)`
        : `Документ ${documentId} разобран локально`,
      finishedAt: new Date().toISOString(),
    });
    return { jobId: id, data, jobs: listJobs() };
  } catch (error) {
    const message =
      error instanceof Error ? error.message.slice(0, 200) : "ошибка разбора";
    updateJob(id, {
      status: "error",
      detail: `Ошибка разбора: ${message}`,
      finishedAt: new Date().toISOString(),
    });
    throw error;
  }
}

export function getJobs() {
  return listJobs();
}
