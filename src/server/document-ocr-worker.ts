import { assertOrgAccess } from "@/server/acl";
import {
  claimNextDocumentOcrJob,
  enqueueDocumentOcrJob,
  finishDocumentOcrJob,
  hasPendingDocumentOcrJobs,
  readAppData,
  renewDocumentOcrJobLease,
} from "@/server/db";
import { config } from "@/server/config";
import { analyzeUpload } from "@/server/grand-smeta";
import { refreshAndMaybeAnalyzePackage } from "@/server/upload-package-analysis";
import { reanalyzeDocument, updateDocument } from "@/server/repo";
import { ocrConfigured } from "@/server/ocr";
import { readUploadAsync } from "@/server/uploads";
import type { UploadAnalysis } from "@/server/grand-smeta";

const WORKER_INTERVAL_MS = 5_000;

let workerStarted = false;
let drainInFlight = false;

function isUnsuccessfulOcr(result: UploadAnalysis): boolean {
  return result.analysis.basis.startsWith("OCR ") && result.citations.length === 0;
}

function shortReason(error: unknown): string {
  return (error instanceof Error ? error.message : "Неизвестная ошибка OCR").slice(0, 400);
}

function markDocumentOcrFailed(actorId: string, documentId: string, reason: string): void {
  try {
    const document = readAppData().documents.find((item) => item.id === documentId);
    if (!document) return;
    const message = `OCR: ${reason}`;
    updateDocument(actorId, documentId, {
      status: "trebuet_proverki",
      extractionErrors: [...new Set([...(document.extractionErrors ?? []), message])],
    });
  } catch (error) {
    console.error(`[истройка] не удалось сохранить ошибку OCR документа ${documentId}`, error);
  }
}

export function queueDocumentOcrIfNeeded(input: {
  actorId: string;
  procurementId: string;
  documentId: string;
  prepared: UploadAnalysis;
}): boolean {
  if (
    !config.ocrOnUpload ||
    !ocrConfigured() ||
    !input.prepared.analysis.basis.startsWith("OCR ") ||
    input.prepared.citations.length > 0
  ) {
    return false;
  }

  const jobId = enqueueDocumentOcrJob({
    documentId: input.documentId,
    procurementId: input.procurementId,
    actorId: input.actorId,
  });
  if (!jobId) return false;

  try {
    updateDocument(input.actorId, input.documentId, {
      status: "v_rabote",
      highlights: [
        ...input.prepared.highlights.filter((highlight) => highlight.id !== "h-ocr-queued"),
        {
          id: "h-ocr-queued",
          text: "Скан поставлен в очередь OCR",
          reason: "Фоновое локальное распознавание начнётся автоматически.",
          severity: "info",
          page: 1,
        },
      ],
    });
  } catch (error) {
    const reason = shortReason(error);
    finishDocumentOcrJob(input.documentId, {
      status: "error",
      detail: `Не удалось поставить документ в обработку: ${reason}`,
      error: reason,
    });
    throw error;
  }
  wakeDocumentOcrWorker();
  return true;
}

export async function processNextDocumentOcrJob(): Promise<boolean> {
  const job = claimNextDocumentOcrJob();
  if (!job) return false;

  const leaseInterval = setInterval(
    () => renewDocumentOcrJobLease(job.documentId),
    60_000
  );
  leaseInterval.unref();

  let procurementId = job.procurementId;
  try {
    const snapshot = readAppData();
    const actor = snapshot.users.find((user) => user.id === job.actorId);
    const document = snapshot.documents.find((item) => item.id === job.documentId);
    if (!actor || actor.blocked) throw new Error("Пользователь обработки недоступен");
    if (!document) throw new Error("Документ удалён до завершения OCR");
    assertOrgAccess(actor, document.orgId, "документа");
    if (!document.storedPath) throw new Error("Оригинальный файл документа отсутствует");

    procurementId = document.procurementId;
    const buffer = await readUploadAsync(document.storedPath);
    if (!buffer) throw new Error("Оригинальный файл не найден в хранилище");

    const result = await analyzeUpload(
      document.fileName,
      document.fileType,
      buffer,
      { useLlm: false, heavyOcr: true }
    );
    reanalyzeDocument(job.actorId, document.id, result);

    if (isUnsuccessfulOcr(result)) {
      const reason = result.highlights[0]?.reason || result.analysis.basis;
      markDocumentOcrFailed(job.actorId, document.id, reason);
      finishDocumentOcrJob(document.id, {
        status: "error",
        detail: `Текст не извлечён: ${reason}`.slice(0, 400),
        error: reason.slice(0, 400),
      });
    } else {
      finishDocumentOcrJob(document.id, {
        status: "done",
        detail: `OCR завершён: ${result.citations.length} фрагментов текста`,
      });
    }
  } catch (error) {
    const reason = shortReason(error);
    markDocumentOcrFailed(job.actorId, job.documentId, reason);
    finishDocumentOcrJob(job.documentId, {
      status: "error",
      detail: `Ошибка OCR: ${reason}`,
      error: reason,
    });
    console.error(`[истройка] OCR job ${job.jobId} failed`, error);
  } finally {
    clearInterval(leaseInterval);
  }

  if (!hasPendingDocumentOcrJobs(procurementId)) {
    try {
      await refreshAndMaybeAnalyzePackage(job.actorId, procurementId);
    } catch (error) {
      console.error(`[истройка] не удалось обновить аналитику закупки ${procurementId}`, error);
    }
  }
  return true;
}

async function drainDocumentOcrQueue(): Promise<void> {
  while (await processNextDocumentOcrJob()) {
    // Process sequentially so OCR does not compete heavily with web requests.
  }
}

function wakeDocumentOcrWorker(): void {
  if (workerStarted) startDrain();
}

function startDrain(): void {
  if (drainInFlight) return;
  drainInFlight = true;
  void drainDocumentOcrQueue()
    .catch((error) => console.error("[истройка] OCR worker failed", error))
    .finally(() => {
      drainInFlight = false;
    });
}

export function startDocumentOcrWorker(): void {
  if (workerStarted) return;
  workerStarted = true;
  const interval = setInterval(startDrain, WORKER_INTERVAL_MS);
  interval.unref();
  startDrain();
}
