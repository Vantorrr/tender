import JSZip from "jszip";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runUploadQueue, uploadBatchLabel } from "@/lib/upload-queue";
import { createSession } from "@/server/auth";
import { config } from "@/server/config";
import { closeDb, ensureReady, listJobs, readAppData } from "@/server/db";
import { analyzeUpload } from "@/server/grand-smeta";
import { createManualProcurement } from "@/server/repo";
import { detectArchiveFormat } from "@/server/safe-archive";
import { processNextDocumentOcrJob } from "@/server/document-ocr-worker";
import { resetOcrProvider, setOcrProvider, type OcrProvider } from "@/server/ocr";
import "./setup";

async function zipBytes(entries: Array<{ name: string; data: Buffer | string }>): Promise<Buffer> {
  const zip = new JSZip();
  for (const entry of entries) zip.file(entry.name, entry.data);
  return Buffer.from(await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
}

async function postFile(procurementId: string, name: string, bytes: Buffer, fields?: Record<string, string>) {
  const form = new FormData();
  form.set("procurementId", procurementId);
  form.set("file", new File([new Uint8Array(bytes)], name));
  for (const [key, value] of Object.entries(fields ?? {})) form.set(key, value);
  const { POST } = await import("@/app/api/dokumenty/route");
  return POST(new Request("http://local/api/dokumenty", {
    method: "POST",
    headers: { authorization: `Bearer ${createSession("u-ruk")}` },
    body: form,
  }));
}

describe("upload AI stays off unless configured, and .gsfx stays one document", () => {
  beforeEach(() => {
    closeDb();
    ensureReady();
  });

  it("does not call the network when upload AI is disabled, regardless of the multipart field", async () => {
    const previousKey = config.openRouterKey;
    const previousFlag = config.openRouterOnUpload;
    config.openRouterKey = "sk-test";
    config.openRouterOnUpload = false;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
    try {
      const created = createManualProcurement("u-ruk", { title: "Без модели", region: "Ямал" });
      const response = await postFile(created.id, "пояснение.txt", Buffer.from("Срок выполнения работ 10 дней."), { useLlm: "1" });
      expect(response.status).toBe(200);
      expect(fetchSpy).not.toHaveBeenCalled();
      const packed = await zipBytes([{ name: "note.txt", data: "договор" }]);
      const archive = await postFile(created.id, "пакет.zip", packed, { useLlm: "true" });
      expect(archive.status).toBe(200);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      config.openRouterKey = previousKey;
      config.openRouterOnUpload = previousFlag;
    }
  });

  it("queues scan OCR after upload and runs it off the request path", async () => {
    const previousOcrOnUpload = config.ocrOnUpload;
    const previousOpenRouterOnUpload = config.openRouterOnUpload;
    config.ocrOnUpload = true;
    config.openRouterOnUpload = false;
    const provider: OcrProvider = {
      id: "test",
      async extractText(input) {
        return input.heavyOcr
          ? {
              status: "ok",
              text: "Смета на ремонт. Строка работы, количество 12, единица м2.",
              pages: ["Смета на ремонт. Строка работы, количество 12, единица м2."],
              pageCount: 1,
              provider: "test",
              reason: "Тестовый OCR",
            }
          : {
              status: "empty",
              text: null,
              pageCount: 1,
              provider: "test",
              reason: "Текстовый слой пуст.",
            };
      },
    };
    setOcrProvider(provider);
    try {
      const created = createManualProcurement("u-ruk", { title: "Скан", region: "Ямал" });
      const response = await postFile(created.id, "scan.pdf", Buffer.from("%PDF-test"));
      expect(response.status).toBe(200);
      const queuedDocument = readAppData().documents.find(
        (document) => document.procurementId === created.id,
      );
      expect(queuedDocument?.status).toBe("v_rabote");
      expect(listJobs(20).some((job) => job.type === "document_ocr" && job.status === "pending")).toBe(true);

      await expect(processNextDocumentOcrJob()).resolves.toBe(true);

      const processedDocument = readAppData().documents.find(
        (document) => document.id === queuedDocument?.id,
      );
      expect(processedDocument?.citations.length).toBeGreaterThan(0);
      expect(listJobs(20).some((job) => job.type === "document_ocr" && job.status === "done")).toBe(true);

      const archiveProcurement = createManualProcurement("u-ruk", { title: "Архив со сканом", region: "Ямал" });
      const packed = await zipBytes([{ name: "scan.pdf", data: "%PDF-test" }]);
      const archiveResponse = await postFile(archiveProcurement.id, "пакет.zip", packed);
      expect(archiveResponse.status).toBe(200);
      const archiveScan = readAppData().documents.find(
        (document) => document.procurementId === archiveProcurement.id && document.fileName === "scan.pdf",
      );
      expect(archiveScan?.status).toBe("v_rabote");
      await expect(processNextDocumentOcrJob()).resolves.toBe(true);
      expect(readAppData().documents.find((document) => document.id === archiveScan?.id)?.citations.length).toBeGreaterThan(0);
    } finally {
      config.ocrOnUpload = previousOcrOnUpload;
      config.openRouterOnUpload = previousOpenRouterOnUpload;
      resetOcrProvider();
    }
  });

  it("marks the scan and queue job as failed when background OCR returns no text", async () => {
    const previousOcrOnUpload = config.ocrOnUpload;
    const previousOpenRouterOnUpload = config.openRouterOnUpload;
    config.ocrOnUpload = true;
    config.openRouterOnUpload = false;
    setOcrProvider({
      id: "test",
      async extractText(input) {
        return {
          status: "empty",
          text: null,
          pageCount: 1,
          provider: "test",
          reason: input.heavyOcr ? "Скан не читается" : "Фоновый OCR ожидает обработки",
        };
      },
    });
    try {
      const created = createManualProcurement("u-ruk", { title: "Пустой скан", region: "Ямал" });
      const response = await postFile(created.id, "empty-scan.pdf", Buffer.from("%PDF-test"));
      expect(response.status).toBe(200);
      const document = readAppData().documents.find((item) => item.procurementId === created.id);

      await expect(processNextDocumentOcrJob()).resolves.toBe(true);

      const failedDocument = readAppData().documents.find((item) => item.id === document?.id);
      expect(failedDocument?.extractionErrors?.join(" ")).toMatch(/OCR: Скан не читается/);
      expect(listJobs(20).some((job) => job.type === "document_ocr" && job.status === "error")).toBe(true);
    } finally {
      config.ocrOnUpload = previousOcrOnUpload;
      config.openRouterOnUpload = previousOpenRouterOnUpload;
      resetOcrProvider();
    }
  });

  it("keeps a .gsfx container as one estimate and does not paint service files red", async () => {
    const gsfx = await zipBytes([
      { name: "Properties.txt", data: "Format=GrandSmeta" },
      { name: "Data.xml", data: "<Document><Item name=\"Бурение\"/></Document>" },
      { name: "Data.sign", data: "signed" },
    ]);
    expect(detectArchiveFormat("ЛС-02.gsfx", gsfx)).toBe("none");
    const direct = await analyzeUpload("ЛС-02.gsfx", "other", gsfx, { useLlm: false, heavyOcr: false });
    expect(direct.status).not.toBe("oshibka");
    expect(direct.analyticalNote).toMatch(/файл не разобран, нужен экспорт в xlsx/i);
    expect(direct.analyticalNote).not.toMatch(/Ошибки извлечения|формат пока нельзя/i);
    expect(direct.highlights.every((item) => item.severity !== "critical")).toBe(true);

    const created = createManualProcurement("u-ruk", { title: "Контейнер ГРАНД", region: "Ямал" });
    const response = await postFile(created.id, "ЛС-02.gsfx", gsfx);
    expect(response.status).toBe(200);
    const own = readAppData().documents.filter((document) => document.procurementId === created.id);
    expect(own.map((document) => document.fileName)).toEqual(["ЛС-02.gsfx"]);
    expect(own[0]?.status).not.toBe("oshibka");
    expect(own[0]?.extractionErrors ?? []).toEqual([]);
    expect(own[0]?.category).toBe("other");
    expect(own[0]?.analyticalNote ?? "").toMatch(/файл не разобран, нужен экспорт в xlsx/i);
    expect(own[0]?.analyticalNote ?? "").not.toMatch(/Ошибки извлечения|формат пока нельзя/);

    const wrapped = await zipBytes([
      { name: "ЛС-02.gsfx", data: gsfx },
      { name: "Thumbs.db", data: "junk" },
      { name: "Data.sign", data: "signed" },
      { name: "__MACOSX/._ЛС-02.gsfx", data: "apple" },
    ]);
    const packed = createManualProcurement("u-ruk", { title: "Архив с контейнером", region: "Ямал" });
    const archived = await postFile(packed.id, "комплект.zip", wrapped);
    expect(archived.status).toBe(200);
    const docs = readAppData().documents.filter((document) => document.procurementId === packed.id);
    const names = docs.map((document) => document.fileName);
    expect(names).toContain("ЛС-02.gsfx");
    expect(names).toContain("Data.sign");
    expect(names.join(" ")).not.toMatch(/Thumbs|_ЛС-02/);
    const container = docs.find((document) => document.fileName === "ЛС-02.gsfx")!;
    const signature = docs.find((document) => document.fileName === "Data.sign")!;
    expect(container.status).not.toBe("oshibka");
    expect(container.extractionErrors ?? []).toEqual([]);
    expect(container.analyticalNote ?? "").toMatch(/файл не разобран, нужен экспорт в xlsx/i);
    expect(signature.status).not.toBe("oshibka");
    expect(signature.extractionErrors ?? []).toEqual([]);
    expect(signature.analyticalNote ?? "").not.toMatch(/формат пока нельзя|Ошибки извлечения/i);
    const parent = docs.find((document) => document.fileName === "комплект.zip")!;
    expect((parent.extractionErrors ?? []).join(" ")).not.toMatch(/Thumbs|Data\.sign|gsfx|формат пока нельзя/i);
  });

  it("does not treat a .gsfx named like an estimate as a parsed estimate", async () => {
    const gsfx = await zipBytes([
      { name: "Properties.txt", data: "Format=GrandSmeta" },
      { name: "Data.xml", data: "<Document/>" },
      { name: "Data.sign", data: "signed" },
    ]);
    const created = createManualProcurement("u-ruk", { title: "Смета контейнером", region: "Ямал" });
    const response = await postFile(created.id, "Локальная смета.gsfx", gsfx, { category: "estimate" });
    expect(response.status).toBe(200);
    const document = readAppData().documents.find((item) => item.procurementId === created.id && item.fileName === "Локальная смета.gsfx");
    expect(document?.category).toBe("other");
    expect(document?.analyticalNote ?? "").toMatch(/файл не разобран, нужен экспорт в xlsx/i);
  });

  it("isolates a hung file so the rest of the queue finishes", async () => {
    const started = Date.now();
    const result = await runUploadQueue(
      [
        new File(["a"], "a.pdf"),
        new File(["hang"], "slow.pdf"),
        new File([""], "empty.pdf"),
        new File(["b"], "b.docx"),
      ],
      (file) => file.name === "slow.pdf"
        ? new Promise(() => undefined)
        : Promise.resolve(),
      { concurrency: 2, timeoutMs: 40 },
    );
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result.uploaded).toBe(2);
    expect(result.errors.map((item) => item.name)).toEqual(["slow.pdf"]);
    expect(result.errors[0]?.message).toMatch(/Таймаут/);
    expect(result.skipped.map((item) => item.name)).toContain("empty.pdf");
    expect(result.warnings).toEqual([]);
    expect(uploadBatchLabel(result).text).toBe("Загружено 2 из 4. Ошибок: 1. Пропущено пустых и служебных: 1.");
  });

  it("keeps a zip member stored as ./file when the dot is only the current directory", async () => {
    const packed = await zipBytes([{ name: "./пояснение.txt", data: "договор поставки" }]);
    const created = createManualProcurement("u-ruk", { title: "Точка в пути", region: "Ямал" });
    const response = await postFile(created.id, "папка.zip", packed);
    expect(response.status).toBe(200);
    const docs = readAppData().documents.filter((document) => document.procurementId === created.id);
    expect(docs.some((document) => /пояснение\.txt$/u.test(document.fileName))).toBe(true);
  });

  it("tells the user that .gge is not supported", async () => {
    const parsed = await analyzeUpload("смета.gge", "other", Buffer.from("gge"), { useLlm: false, heavyOcr: false });
    expect(parsed.analyticalNote).toBe("Формат .gge пока не поддерживается, загрузите xlsx/xml из ГРАНД-Сметы");
  });
});
