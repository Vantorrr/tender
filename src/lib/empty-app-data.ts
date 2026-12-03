import type { AppData } from "@/lib/types";

/** Cabinet state before the server answers. No organisations, users or secrets. */
export function emptyAppData(): AppData {
  return {
    organizations: [],
    users: [],
    roleHistory: [],
    notifications: [],
    procurements: [],
    documents: [],
    calculations: [],
    schedules: [],
    moneyPlans: [],
    risks: [],
    planFacts: [],
    objects: [],
    directories: [],
    auditLog: [],
    smetaExchanges: [],
    supplyRequests: [],
    suppliers: [],
    companyCards: [],
    projectChatMessages: [],
  };
}
