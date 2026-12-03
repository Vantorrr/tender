"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { SUMMARY_UNCHANGED, summaryRefreshNotice } from "@/lib/summary-notice";
import type { ShiftProfile } from "@/lib/tender-logic-settings";
import { emptyAppData } from "./empty-app-data";
import { api, setClientToken } from "./api";
import type {
  AppData,
  Calculation,
  DocumentItem,
  GprSchedule,
  GprStage,
  GprStageResource,
  MoneyPlan,
  NotificationItem,
  PlanFact,
  Procurement,
  ReviewStatus,
  RiskRegistry,
  Role,
  SectionKey,
  User,
  ResourceQuantityBasis,
} from "./types";

type PublicUser = Omit<User, "password" | "secretKey" | "secretKeyHash"> & {
  hasSecretKey?: boolean;
};

interface BootstrapResponse {
  user: PublicUser;
  data: AppData;
  jobs?: unknown[];
  feed?: { status: string; detail: string };
}

type CalculationSummary = {
  sourceFile: string | null;
  sourceRows: number;
  matchedRates: number;
  missingRates: number;
  /** Directory matches on the customer statement. Not a finished cost. */
  note?: string;
};

interface StoreContextValue {
  ready: boolean;
  data: AppData;
  user: PublicUser | null;
  login: (
    email: string,
    password: string
  ) => Promise<{ ok: boolean; error?: string }>;
  loginWithSecret: (
    secretKey: string
  ) => Promise<{ ok: boolean; error?: string }>;
  issueSecretKey: (userId: string) => Promise<string>;
  logout: () => Promise<void>;
  requestRecovery: (email: string) => Promise<{ ok: boolean; message: string }>;
  resetPasswordWithCode: (
    email: string,
    code: string,
    newPassword: string
  ) => Promise<{ ok: boolean; message: string }>;
  resetData: () => Promise<void>;
  refresh: () => Promise<void>;
  markNotificationRead: (id: string) => Promise<void>;
  updateUser: (id: string, patch: Partial<User>) => Promise<void>;
  createUser: (input: Omit<User, "id" | "createdAt">) => Promise<void>;
  setUserRole: (userId: string, role: Role, comment: string) => Promise<void>;
  setUserSections: (userId: string, sections: SectionKey[]) => Promise<void>;
  setProcurementReview: (id: string, status: ReviewStatus) => Promise<void>;
  updateCalculation: (id: string, patch: Partial<Calculation>) => Promise<void>;
  recalcCalculation: (
    id: string,
    scenario: Calculation["scenario"]
  ) => Promise<void>;
  addCalcFromDirectory: (
    id: string,
    input: {
      type: "rascenki" | "ceny" | "park";
      code: string;
      quantity?: number;
      rateKey?: string;
    }
  ) => Promise<void>;
  updateDocument: (id: string, patch: Partial<DocumentItem>) => Promise<void>;
  reanalyzeDocument: (id: string, opts?: { useLlm?: boolean }) => Promise<string>;
  createDocumentUpload: (input: {
    procurementId: string;
    title?: string;
    file: File;
    category?: string;
    silent?: boolean;
  }) => Promise<string | undefined>;
  makeOfficialPackage: (procurementId: string) => Promise<{ outcome: string; upgraded: boolean }>;
  upgradeOfficialLogic: (calculationId: string) => Promise<void>;
  updateSchedule: (id: string, patch: Partial<GprSchedule>) => Promise<void>;
  patchScheduleStage: (id: string, stage: GprStage) => Promise<void>;
  saveCalculationResources: (calculationId: string, stages: GprStage[]) => Promise<void>;
  patchScheduleResource: (
    scheduleId: string,
    input: {
      resourceId: string;
      stageId?: string;
      name?: string;
      unit?: string;
      kind?: GprStageResource["kind"];
      quantity?: number;
      rate?: number | null;
      hoursPerShift?: number | null;
      shiftsPerDay?: number | null;
      days?: number | null;
      quantityBasis?: ResourceQuantityBasis | null;
    }
  ) => Promise<void>;
  updateMoney: (id: string, patch: Partial<MoneyPlan>) => Promise<void>;
  updateRisk: (id: string, patch: Partial<RiskRegistry>) => Promise<void>;
  parseRiskContract: (id: string) => Promise<string>;
  updatePlanFact: (id: string, patch: Partial<PlanFact>) => Promise<void>;
  setDirectoryCurrent: (id: string) => Promise<void>;
  importDirectoryRows: (
    type: AppData["directories"][0]["type"],
    rows: Record<string, string | number>[]
  ) => Promise<void>;
  importDirectoryFile: (
    type: AppData["directories"][0]["type"],
    file: File
  ) => Promise<void>;
  confirmSmetaExchange: (id: string) => Promise<void>;
  importSmetaFile: (file: File, calcId?: string) => Promise<void>;
  runSyncJob: () => Promise<void>;
  ensureChain: (procurementId: string) => Promise<BootstrapResponse>;
  sendToCalculation: (procurementId: string) => Promise<CalculationSummary>;
  refreshAnalytics: (procurementId: string) => Promise<string>;
  analyzeProjectWithAI: (procurementId: string) => Promise<string | undefined>;
  markAllNotificationsRead: () => Promise<void>;
  setOrganizationActive: (orgId: string, active: boolean) => Promise<void>;
  setOrganizationShiftProfile: (orgId: string, shiftProfile: ShiftProfile) => Promise<void>;
  importClientXlsx: () => Promise<{
    equipment: number;
    labor: number;
    fleet: number;
    files?: string[];
    source?: string;
  }>;
  addAudit: (
    action: string,
    entity: string,
    entityId: string,
    detail: string
  ) => void;
  orgProcurements: Procurement[];
  orgDocuments: DocumentItem[];
  unreadCount: number;
}

const StoreContext = createContext<StoreContextValue | null>(null);

function applyBootstrap(
  payload: BootstrapResponse,
  setUser: (u: PublicUser | null) => void,
  setData: (d: AppData) => void
) {
  setUser(payload.user);
  setData(payload.data);
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [data, setData] = useState<AppData>(emptyAppData);
  const dataRef = useRef(data);
  dataRef.current = data;
  const [user, setUser] = useState<PublicUser | null>(null);

  const refresh = useCallback(async () => {
    try {
      const me = await api<{ user: PublicUser | null }>("/api/auth/me");
      if (!me.user) {
        setClientToken(null);
        setUser(null);
        setData(emptyAppData());
        return;
      }
      const boot = await api<BootstrapResponse>("/api/bootstrap");
      applyBootstrap(boot, setUser, setData);
    } catch {
      setClientToken(null);
      setUser(null);
    }
  }, []);

  useEffect(() => {
    // ready is set after the initial auth/bootstrap request settles.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    refresh().finally(() => setReady(true));
  }, [refresh]);

  const applyBoot = useCallback((boot: BootstrapResponse & { token?: string }) => {
    if (boot.token) setClientToken(boot.token);
    applyBootstrap(boot, setUser, setData);
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    try {
      const res = await api<{ user: PublicUser; token: string }>(
        "/api/auth/login",
        {
          method: "POST",
          body: JSON.stringify({ email, password }),
        }
      );
      setClientToken(res.token);
      const boot = await api<BootstrapResponse>("/api/bootstrap");
      applyBootstrap(boot, setUser, setData);
      return { ok: true };
    } catch (e) {
      setClientToken(null);
      return {
        ok: false,
        error: e instanceof Error ? e.message : "Ошибка входа",
      };
    }
  }, []);

  const loginWithSecret = useCallback(async (secretKey: string) => {
    try {
      const res = await api<{ user: PublicUser; token: string }>(
        "/api/auth/login",
        {
          method: "POST",
          body: JSON.stringify({ secretKey }),
        }
      );
      setClientToken(res.token);
      const boot = await api<BootstrapResponse>("/api/bootstrap");
      applyBootstrap(boot, setUser, setData);
      return { ok: true };
    } catch (e) {
      setClientToken(null);
      return {
        ok: false,
        error: e instanceof Error ? e.message : "Ошибка входа",
      };
    }
  }, []);

  const logout = useCallback(async () => {
    try {
      await api("/api/auth/logout", { method: "POST" });
    } catch {
      /* ignore */
    }
    setClientToken(null);
    setUser(null);
    setData(emptyAppData());
  }, []);

  const requestRecovery = useCallback(async (email: string) => {
    const res = await api<{ message: string }>("/api/auth/recover", {
      method: "POST",
      body: JSON.stringify({ email, action: "request" }),
    });
    return { ok: true, message: res.message };
  }, []);

  const resetPasswordWithCode = useCallback(
    async (email: string, code: string, newPassword: string) => {
      const res = await api<{ message: string }>("/api/auth/recover", {
        method: "POST",
        body: JSON.stringify({ email, code, newPassword, action: "reset" }),
      });
      return { ok: true, message: res.message };
    },
    []
  );

  const resetData = useCallback(async () => {
    const boot = await api<BootstrapResponse>("/api/admin", {
      method: "POST",
      body: JSON.stringify({ action: "reset" }),
    });
    applyBoot(boot);
  }, [applyBoot]);

  const markNotificationRead = useCallback(
    async (id: string) => {
      const boot = await api<BootstrapResponse>("/api/notifications", {
        method: "PATCH",
        body: JSON.stringify({ id }),
      });
      applyBoot(boot);
    },
    [applyBoot]
  );

  const markAllNotificationsRead = useCallback(async () => {
    const boot = await api<BootstrapResponse>("/api/notifications", {
      method: "PATCH",
      body: JSON.stringify({ markAll: true }),
    });
    applyBoot(boot);
  }, [applyBoot]);

  const setOrganizationActive = useCallback(
    async (orgId: string, active: boolean) => {
      const boot = await api<BootstrapResponse & { token?: string }>(
        "/api/admin",
        {
          method: "POST",
          body: JSON.stringify({ action: "setOrgActive", orgId, active }),
        }
      );
      applyBoot(boot);
    },
    [applyBoot]
  );

  const setOrganizationShiftProfile = useCallback(
    async (orgId: string, shiftProfile: ShiftProfile) => {
      const boot = await api<BootstrapResponse & { token?: string }>(
        "/api/admin",
        {
          method: "POST",
          body: JSON.stringify({ action: "setShiftProfile", orgId, shiftProfile }),
        }
      );
      applyBoot(boot);
    },
    [applyBoot]
  );

  const importClientXlsx = useCallback(async () => {
    const boot = await api<
      BootstrapResponse & {
        importResult?: {
          equipment: number;
          labor: number;
          fleet: number;
          files?: string[];
          source?: string;
        };
      }
    >("/api/admin", {
      method: "POST",
      body: JSON.stringify({ action: "importClientXlsx" }),
    });
    applyBoot(boot);
    return (
      boot.importResult ?? { equipment: 0, labor: 0, fleet: 0 }
    );
  }, [applyBoot]);

  const updateUser = useCallback(
    async (id: string, patch: Partial<User>) => {
      const boot = await api<BootstrapResponse>("/api/users", {
        method: "PATCH",
        body: JSON.stringify({ id, patch }),
      });
      applyBoot(boot);
    },
    [applyBoot]
  );

  const createUser = useCallback(
    async (input: Omit<User, "id" | "createdAt">) => {
      const boot = await api<BootstrapResponse>("/api/users", {
        method: "POST",
        body: JSON.stringify(input),
      });
      applyBoot(boot);
    },
    [applyBoot]
  );

  const setUserRole = useCallback(
    async (userId: string, role: Role, comment: string) => {
      const boot = await api<BootstrapResponse>("/api/users", {
        method: "PATCH",
        body: JSON.stringify({ id: userId, role, comment }),
      });
      applyBoot(boot);
    },
    [applyBoot]
  );

  const setUserSections = useCallback(
    async (userId: string, sections: SectionKey[]) => {
      const boot = await api<BootstrapResponse>("/api/users", {
        method: "PATCH",
        body: JSON.stringify({ id: userId, sections }),
      });
      applyBoot(boot);
    },
    [applyBoot]
  );

  const issueSecretKey = useCallback(
    async (userId: string) => {
      const boot = await api<BootstrapResponse & { issuedSecretKey?: string }>(
        "/api/users",
        {
          method: "PATCH",
          body: JSON.stringify({ id: userId, action: "issueSecretKey" }),
        }
      );
      applyBoot(boot);
      if (!boot.issuedSecretKey) {
        throw new Error("Ключ не выдан");
      }
      return boot.issuedSecretKey;
    },
    [applyBoot]
  );

  const setProcurementReview = useCallback(
    async (id: string, status: ReviewStatus) => {
      const boot = await api<BootstrapResponse>("/api/zakupki", {
        method: "PATCH",
        body: JSON.stringify({ id, reviewStatus: status }),
      });
      applyBoot(boot);
    },
    [applyBoot]
  );

  const updateCalculation = useCallback(
    async (id: string, patch: Partial<Calculation>) => {
      const boot = await api<BootstrapResponse>("/api/raschety", {
        method: "PATCH",
        body: JSON.stringify({ id, patch }),
      });
      applyBoot(boot);
    },
    [applyBoot]
  );

  const recalcCalculation = useCallback(
    async (id: string, scenario: Calculation["scenario"]) => {
      const boot = await api<BootstrapResponse>("/api/raschety", {
        method: "PATCH",
        body: JSON.stringify({ id, recalcScenario: scenario }),
      });
      applyBoot(boot);
    },
    [applyBoot]
  );

  const addCalcFromDirectory = useCallback(
    async (
      id: string,
      input: {
        type: "rascenki" | "ceny" | "park";
        code: string;
        quantity?: number;
        rateKey?: string;
      }
    ) => {
      const boot = await api<BootstrapResponse>("/api/raschety", {
        method: "PATCH",
        body: JSON.stringify({ id, addFromDirectory: input }),
      });
      applyBoot(boot);
    },
    [applyBoot]
  );

  const updateDocument = useCallback(
    async (id: string, patch: Partial<DocumentItem>) => {
      const boot = await api<BootstrapResponse>("/api/dokumenty", {
        method: "PATCH",
        body: JSON.stringify({ id, patch }),
      });
      applyBoot(boot);
    },
    [applyBoot]
  );

  const reanalyzeDocument = useCallback(
    async (id: string, opts?: { useLlm?: boolean }) => {
      const boot = await api<BootstrapResponse>("/api/jobs", {
        method: "POST",
        body: JSON.stringify({
          type: "document_reanalyze",
          documentId: id,
          useLlm: Boolean(opts?.useLlm),
        }),
      });
      applyBoot(boot);
      return boot.data.documents.find((document) => document.id === id)?.analyticalNote ?? "";
    },
    [applyBoot]
  );

  const createDocumentUpload = useCallback(
    async (input: {
      procurementId: string;
      title?: string;
      file: File;
      category?: string;
      silent?: boolean;
    }) => {
      const form = new FormData();
      form.append("file", input.file);
      form.append("procurementId", input.procurementId);
      if (input.title) form.append("title", input.title);
      if (input.category) form.append("category", input.category);
      const boot = await api<BootstrapResponse & { uploadWarning?: string }>("/api/dokumenty", {
        method: "POST",
        body: form,
      });
      if (!input.silent) applyBoot(boot);
      return boot.uploadWarning;
    },
    [applyBoot]
  );

  const updateSchedule = useCallback(
    async (id: string, patch: Partial<GprSchedule>) => {
      const boot = await api<BootstrapResponse>("/api/gpr", {
        method: "PATCH",
        body: JSON.stringify({ id, patch }),
      });
      applyBoot(boot);
    },
    [applyBoot]
  );

  const patchScheduleStage = useCallback(
    async (id: string, stage: GprStage) => {
      const boot = await api<BootstrapResponse>("/api/gpr", {
        method: "PATCH",
        body: JSON.stringify({ id, action: "patchStage", stage }),
      });
      applyBoot(boot);
    },
    [applyBoot]
  );

  const saveCalculationResources = useCallback(
    async (calculationId: string, stages: GprStage[]) => {
      const boot = await api<BootstrapResponse>("/api/raschety", {
        method: "PATCH",
        body: JSON.stringify({ id: calculationId, linkedResources: { stages } }),
      });
      applyBoot(boot);
    },
    [applyBoot]
  );

  const patchScheduleResource = useCallback(
    async (
      scheduleId: string,
      input: {
        resourceId: string;
        stageId?: string;
        name?: string;
        unit?: string;
        kind?: GprStageResource["kind"];
        quantity?: number;
        rate?: number | null;
        hoursPerShift?: number | null;
        shiftsPerDay?: number | null;
        days?: number | null;
        quantityBasis?: ResourceQuantityBasis | null;
      }
    ) => {
      const boot = await api<BootstrapResponse>("/api/gpr", {
        method: "PATCH",
        body: JSON.stringify({
          id: scheduleId,
          action: "patchResource",
          resourceId: input.resourceId,
          stageId: input.stageId,
          name: input.name,
          unit: input.unit,
          kind: input.kind,
          quantity: input.quantity,
          rate: input.rate,
          hoursPerShift: input.hoursPerShift,
          shiftsPerDay: input.shiftsPerDay,
          days: input.days,
          quantityBasis: input.quantityBasis,
        }),
      });
      applyBoot(boot);
    },
    [applyBoot]
  );

  const updateMoney = useCallback(
    async (id: string, patch: Partial<MoneyPlan>) => {
      const boot = await api<BootstrapResponse>("/api/dengi", {
        method: "PATCH",
        body: JSON.stringify({ id, patch }),
      });
      applyBoot(boot);
    },
    [applyBoot]
  );

  const updateRisk = useCallback(
    async (id: string, patch: Partial<RiskRegistry>) => {
      const boot = await api<BootstrapResponse>("/api/riski", {
        method: "PATCH",
        body: JSON.stringify({ id, patch }),
      });
      applyBoot(boot);
    },
    [applyBoot]
  );

  const parseRiskContract = useCallback(
    async (id: string) => {
      const boot = await api<BootstrapResponse & { reviewLabel?: string }>("/api/riski", {
        method: "PATCH",
        body: JSON.stringify({ id, action: "parse" }),
      });
      applyBoot(boot);
      return boot.reviewLabel ?? "Разбор договора выполнен";
    },
    [applyBoot]
  );

  const updatePlanFact = useCallback(
    async (id: string, patch: Partial<PlanFact>) => {
      const boot = await api<BootstrapResponse>("/api/proizvodstvo", {
        method: "PATCH",
        body: JSON.stringify({ id, patch }),
      });
      applyBoot(boot);
    },
    [applyBoot]
  );

  const setDirectoryCurrent = useCallback(
    async (id: string) => {
      const boot = await api<BootstrapResponse>("/api/spravochniki", {
        method: "POST",
        body: JSON.stringify({ action: "setCurrent", id }),
      });
      applyBoot(boot);
    },
    [applyBoot]
  );

  const importDirectoryRows = useCallback(
    async (
      type: AppData["directories"][0]["type"],
      rows: Record<string, string | number>[]
    ) => {
      const boot = await api<BootstrapResponse>("/api/spravochniki", {
        method: "POST",
        body: JSON.stringify({ action: "import", type, rows }),
      });
      applyBoot(boot);
    },
    [applyBoot]
  );

  const importDirectoryFile = useCallback(
    async (type: AppData["directories"][0]["type"], file: File) => {
      const form = new FormData();
      form.append("file", file);
      form.append("type", type);
      const boot = await api<BootstrapResponse>("/api/spravochniki", {
        method: "POST",
        body: form,
      });
      applyBoot(boot);
    },
    [applyBoot]
  );

  const confirmSmetaExchange = useCallback(
    async (id: string) => {
      const boot = await api<BootstrapResponse>("/api/smeta", {
        method: "POST",
        body: JSON.stringify({ action: "confirm", id }),
      });
      applyBoot(boot);
    },
    [applyBoot]
  );

  const importSmetaFile = useCallback(
    async (file: File, calcId = "c-1") => {
      const form = new FormData();
      form.append("file", file);
      form.append("calcId", calcId);
      const boot = await api<BootstrapResponse>("/api/smeta", {
        method: "POST",
        body: form,
      });
      applyBoot(boot);
    },
    [applyBoot]
  );

  const runSyncJob = useCallback(async () => {
    const boot = await api<BootstrapResponse>("/api/jobs", {
      method: "POST",
      body: JSON.stringify({ type: "procurement_sync" }),
    });
    applyBoot(boot);
    if (boot.feed && !["ok", "demo"].includes(boot.feed.status)) {
      throw new Error(boot.feed.detail || "Источник не выполнил синхронизацию");
    }
  }, [applyBoot]);

  const ensureChain = useCallback(
    async (procurementId: string) => {
      const boot = await api<BootstrapResponse>("/api/zakupki", {
        method: "POST",
        body: JSON.stringify({ action: "ensureChain", id: procurementId }),
      });
      applyBoot(boot);
      return boot;
    },
    [applyBoot]
  );

  const makeOfficialPackage = useCallback(
    async (procurementId: string) => {
      const boot = await api<BootstrapResponse & { scheduleOutcome?: string; officialModel?: { upgraded?: boolean; outcome?: string } }>("/api/zakupki", {
        method: "POST",
        body: JSON.stringify({ action: "makeOfficialPackage", id: procurementId }),
      });
      applyBoot(boot);
      return {
        outcome: boot.officialModel?.outcome ?? boot.scheduleOutcome ?? "unchanged",
        upgraded: Boolean(boot.officialModel?.upgraded),
      };
    },
    [applyBoot],
  );

  const upgradeOfficialLogic = useCallback(
    async (calculationId: string) => {
      const boot = await api<BootstrapResponse>("/api/raschety", {
        method: "POST",
        body: JSON.stringify({ action: "upgradeOfficialLogic", calculationId }),
      });
      applyBoot(boot);
    },
    [applyBoot],
  );

  const sendToCalculation = useCallback(
    async (procurementId: string) => {
      const boot = await api<BootstrapResponse & { calculationSummary: CalculationSummary }>("/api/zakupki", {
        method: "POST",
        body: JSON.stringify({
          action: "sendToCalculation",
          id: procurementId,
        }),
      });
      applyBoot(boot);
      return boot.calculationSummary;
    },
    [applyBoot]
  );

  const refreshAnalytics = useCallback(
    async (procurementId: string) => {
      const before = dataRef.current.procurements.find((item) => item.id === procurementId)?.analytics?.summary ?? "";
      const boot = await api<BootstrapResponse & { analyticsNotice?: string }>("/api/zakupki", {
        method: "POST",
        body: JSON.stringify({
          action: "refreshAnalytics",
          id: procurementId,
        }),
      });
      applyBoot(boot);
      const after = boot.data.procurements.find((item) => item.id === procurementId)?.analytics?.summary ?? "";
      return summaryRefreshNotice(before, after);
    },
    [applyBoot]
  );

  const analyzeProjectWithAI = useCallback(
    async (procurementId: string) => {
      const before = dataRef.current.procurements.find((item) => item.id === procurementId)?.analytics?.summary ?? "";
      const boot = await api<BootstrapResponse & { analysisWarning?: string }>("/api/zakupki", {
        method: "POST",
        body: JSON.stringify({ action: "analyzeProject", id: procurementId }),
      });
      applyBoot(boot);
      const after = boot.data.procurements.find((item) => item.id === procurementId)?.analytics?.summary ?? "";
      if (boot.analysisWarning && boot.analysisWarning !== SUMMARY_UNCHANGED) return boot.analysisWarning;
      if (summaryRefreshNotice(before, after) === SUMMARY_UNCHANGED) return SUMMARY_UNCHANGED;
      return undefined;
    },
    [applyBoot]
  );

  const addAudit = useCallback(() => {
    /* audit is server-side now */
  }, []);

  const orgProcurements = useMemo(
    () => data.procurements,
    [data.procurements]
  );
  const orgDocuments = useMemo(() => data.documents, [data.documents]);
  const unreadCount = useMemo(() => {
    if (!user) return 0;
    return data.notifications.filter((n) => !n.read).length;
  }, [data.notifications, user]);

  const value: StoreContextValue = {
    ready,
    data,
    user,
    login,
    loginWithSecret,
    issueSecretKey,
    logout,
    requestRecovery,
    resetPasswordWithCode,
    resetData,
    refresh,
    markNotificationRead,
    markAllNotificationsRead,
    setOrganizationActive,
    setOrganizationShiftProfile,
    importClientXlsx,
    updateUser,
    createUser,
    setUserRole,
    setUserSections,
    setProcurementReview,
    updateCalculation,
    recalcCalculation,
    addCalcFromDirectory,
    updateDocument,
    reanalyzeDocument,
    createDocumentUpload,
    makeOfficialPackage,
    upgradeOfficialLogic,
    updateSchedule,
    patchScheduleStage,
    saveCalculationResources,
    patchScheduleResource,
    updateMoney,
    updateRisk,
    parseRiskContract,
    updatePlanFact,
    setDirectoryCurrent,
    importDirectoryRows,
    importDirectoryFile,
    confirmSmetaExchange,
    importSmetaFile,
    runSyncJob,
    ensureChain,
    sendToCalculation,
    refreshAnalytics,
    analyzeProjectWithAI,
    addAudit,
    orgProcurements,
    orgDocuments,
    unreadCount,
  };

  return (
    <StoreContext.Provider value={value}>{children}</StoreContext.Provider>
  );
}

export function useStore() {
  const ctx = useContext(StoreContext);
  if (!ctx) throw new Error("useStore must be used within StoreProvider");
  return ctx;
}

export function userNotifications(
  notifications: NotificationItem[],
  userId: string
) {
  return notifications.filter((n) => n.userId === userId);
}
