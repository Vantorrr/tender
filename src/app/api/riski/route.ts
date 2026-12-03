import { getBootstrap, saveContractReview, updateRisk } from "@/server/repo";
import { runReanalyzePipeline } from "@/server/jobs";
import { readAppData } from "@/server/db";
import { parseContractParagraphs, parseContractRisksDetailed } from "@/server/contract-risk";
import { paragraphsFromDocument, selectContractDocuments } from "@/server/contract-source";
import { withSection, json } from "@/server/http";
import type { RiskRegistry } from "@/lib/types";

export async function GET(req: Request) {
  return withSection(req, "riski", (user) =>
    json({ items: getBootstrap(user).data.risks })
  );
}

export async function PATCH(req: Request) {
  return withSection(req, "riski", async (user) => {
    const body = (await req.json()) as {
      id?: string;
      patch?: Partial<RiskRegistry>;
      action?: "parse";
      contractText?: string;
      documentIds?: string[];
    };
    if (!body.id) return json({ error: "Не указан id" }, 400);
    if (body.action === "parse") {
      const data = readAppData();
      const risk = data.risks.find((item) => item.id === body.id);
      if (!risk) return json({ error: "Реестр рисков не найден" }, 404);
      const own = data.documents.filter((document) => document.procurementId === risk.procurementId);
      const chosen = selectContractDocuments(own, body.documentIds);
      try {
        const paragraphs = (await Promise.all(chosen.map((document) => paragraphsFromDocument(document)))).flat();
        const parsed = paragraphs.length
          ? parseContractParagraphs(paragraphs)
          : body.contractText?.trim()
            ? parseContractRisksDetailed(body.contractText)
            : null;
        if (!parsed) {
          return json({ error: "Среди документов закупки нет проекта договора. Загрузите файл как запасной вариант." }, 400);
        }
        for (const document of chosen) {
          if (!document.storedPath) continue;
          await runReanalyzePipeline(user.id, document.id, { useLlm: false });
        }
        const review = {
          label: parsed.remarks.length
            ? "Локальный разбор по тексту договора"
            : "Локальный разбор: в тексте нет фраз из чек-листа",
          remarks: parsed.remarks,
        };
        saveContractReview(user.id, body.id, review);
        return json({ ...getBootstrap(user), reviewLabel: review.label, reviewMode: "local" });
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : "Разбор договора не выполнен" }, 400);
      }
    }
    if (!body.patch) return json({ error: "Нужны id и patch" }, 400);
    updateRisk(user.id, body.id, body.patch);
    return json(getBootstrap(user));
  });
}
