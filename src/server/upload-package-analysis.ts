import {
  analyzeProcurementPackageWithAI,
  packageAnalysisAlreadyCurrent,
  recordProcurementAiFailure,
  refreshProcurementAnalytics,
} from "@/server/repo";
import { hasPendingDocumentOcrJobs } from "@/server/db";
import { config } from "@/server/config";

const activeUploads = new Map<string, number>();
const deferredAnalysis = new Map<string, string>();

function packageKey(procurementId: string): string {
  return procurementId;
}

export function beginPackageUpload(userId: string, procurementId: string): () => void {
  const key = packageKey(procurementId);
  activeUploads.set(key, (activeUploads.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (activeUploads.get(key) ?? 1) - 1;
    if (remaining > 0) {
      activeUploads.set(key, remaining);
      return;
    }
    activeUploads.delete(key);
    const actorId = deferredAnalysis.get(key);
    if (!actorId) return;
    deferredAnalysis.delete(key);
    queueMicrotask(() => {
      void refreshAndMaybeAnalyzePackage(actorId, procurementId).catch((error) => {
        console.error(`[истройка] не удалось завершить анализ закупки ${procurementId}`, error);
      });
    });
  };
}

/** Archive extraction is complete only after all supported child files are processed. */
export function archiveResultStatus(
  extractionOk: boolean,
  processingErrors: string[]
): "gotovo" | "trebuet_proverki" {
  return extractionOk && processingErrors.length === 0 ? "gotovo" : "trebuet_proverki";
}

export async function refreshAndMaybeAnalyzePackage(userId: string, procurementId: string): Promise<void> {
  refreshProcurementAnalytics(userId, procurementId);
  if (
    hasPendingDocumentOcrJobs(procurementId) ||
    !config.openRouterOnUpload ||
    packageAnalysisAlreadyCurrent(procurementId)
  ) return;
  if ((activeUploads.get(packageKey(procurementId)) ?? 0) > 0) {
    deferredAnalysis.set(packageKey(procurementId), userId);
    return;
  }

  try {
    await analyzeProcurementPackageWithAI(userId, procurementId);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Неизвестная ошибка AI-анализа";
    recordProcurementAiFailure(userId, procurementId, reason);
  }
}
