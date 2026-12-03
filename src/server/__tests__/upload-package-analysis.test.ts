import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  refreshProcurementAnalytics: vi.fn(),
  analyzeProcurementPackageWithAI: vi.fn(),
  recordProcurementAiFailure: vi.fn(),
  packageAnalysisAlreadyCurrent: vi.fn(() => false),
  hasPendingDocumentOcrJobs: vi.fn(() => false),
  config: { openRouterOnUpload: false },
}));

vi.mock("@/server/repo", () => ({
  refreshProcurementAnalytics: mocks.refreshProcurementAnalytics,
  analyzeProcurementPackageWithAI: mocks.analyzeProcurementPackageWithAI,
  recordProcurementAiFailure: mocks.recordProcurementAiFailure,
  packageAnalysisAlreadyCurrent: mocks.packageAnalysisAlreadyCurrent,
}));
vi.mock("@/server/config", () => ({ config: mocks.config }));
vi.mock("@/server/db", () => ({
  hasPendingDocumentOcrJobs: mocks.hasPendingDocumentOcrJobs,
}));

import {
  beginPackageUpload,
  refreshAndMaybeAnalyzePackage,
} from "@/server/upload-package-analysis";

describe("refreshAndMaybeAnalyzePackage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.config.openRouterOnUpload = false;
    mocks.packageAnalysisAlreadyCurrent.mockReturnValue(false);
    mocks.hasPendingDocumentOcrJobs.mockReturnValue(false);
  });

  it("refreshes local analytics without calling the model by default", async () => {
    await refreshAndMaybeAnalyzePackage("user-1", "proc-1");
    expect(mocks.refreshProcurementAnalytics).toHaveBeenCalledWith("user-1", "proc-1");
    expect(mocks.analyzeProcurementPackageWithAI).not.toHaveBeenCalled();
    expect(mocks.recordProcurementAiFailure).not.toHaveBeenCalled();
  });

  it("runs package analysis only when explicitly enabled and the document set changed", async () => {
    mocks.config.openRouterOnUpload = true;

    await refreshAndMaybeAnalyzePackage("user-1", "proc-1");

    expect(mocks.packageAnalysisAlreadyCurrent).toHaveBeenCalledWith("proc-1");
    expect(mocks.analyzeProcurementPackageWithAI).toHaveBeenCalledWith("user-1", "proc-1");
    expect(mocks.recordProcurementAiFailure).not.toHaveBeenCalled();
  });

  it("skips package analysis when the current documents were already analyzed", async () => {
    mocks.config.openRouterOnUpload = true;
    mocks.packageAnalysisAlreadyCurrent.mockReturnValue(true);

    await refreshAndMaybeAnalyzePackage("user-1", "proc-1");

    expect(mocks.analyzeProcurementPackageWithAI).not.toHaveBeenCalled();
  });

  it("waits for queued OCR jobs before calling the package model", async () => {
    mocks.config.openRouterOnUpload = true;
    mocks.hasPendingDocumentOcrJobs.mockReturnValue(true);

    await refreshAndMaybeAnalyzePackage("user-1", "proc-1");

    expect(mocks.refreshProcurementAnalytics).toHaveBeenCalledWith("user-1", "proc-1");
    expect(mocks.hasPendingDocumentOcrJobs).toHaveBeenCalledWith("proc-1");
    expect(mocks.packageAnalysisAlreadyCurrent).not.toHaveBeenCalled();
    expect(mocks.analyzeProcurementPackageWithAI).not.toHaveBeenCalled();
  });

  it("defers package analysis until concurrent uploads for the procurement finish", async () => {
    mocks.config.openRouterOnUpload = true;
    const releaseUpload = beginPackageUpload("user-1", "proc-1");

    await refreshAndMaybeAnalyzePackage("user-1", "proc-1");
    expect(mocks.analyzeProcurementPackageWithAI).not.toHaveBeenCalled();

    releaseUpload();
    await Promise.resolve();
    expect(mocks.analyzeProcurementPackageWithAI).toHaveBeenCalledWith("user-1", "proc-1");
  });

  it("keeps upload processing alive and records unexpected analysis failures", async () => {
    mocks.config.openRouterOnUpload = true;
    mocks.analyzeProcurementPackageWithAI.mockRejectedValueOnce(new Error("analysis unavailable"));

    await expect(refreshAndMaybeAnalyzePackage("user-1", "proc-1")).resolves.toBeUndefined();

    expect(mocks.recordProcurementAiFailure).toHaveBeenCalledWith(
      "user-1",
      "proc-1",
      "analysis unavailable",
    );
  });
});
