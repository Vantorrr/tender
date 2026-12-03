/** Shown when OpenRouter rejects the key or the balance. Deterministic parsing stays. */
export const AI_UNAVAILABLE_MESSAGE = "ИИ-анализ недоступен: проверьте баланс/ключ OpenRouter";

/** Persisted status when a model call fails. Shown in the UI via aiFailureBannerText. */
export function aiAnalysisFailureStatus(reason: string): string {
  if (reason.includes(AI_UNAVAILABLE_MESSAGE)) return AI_UNAVAILABLE_MESSAGE;
  const clean = reason.replace(/\s+/g, " ").trim().slice(0, 300);
  return `ИИ-анализ не выполнен: ${clean || "неизвестная ошибка"}`;
}

/** Short banner line: «ИИ не выполнен: причина». A billing or key failure keeps its own sentence. */
export function aiFailureBannerText(status: string): string {
  if (status.includes(AI_UNAVAILABLE_MESSAGE)) return AI_UNAVAILABLE_MESSAGE;
  const reason = status.replace(/^ИИ-анализ не выполнен:\s*/u, "").trim();
  return `ИИ не выполнен: ${reason || "неизвестная ошибка"}`;
}
