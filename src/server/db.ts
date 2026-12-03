import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import {
  CLIENT_BUNDLE,
  clientSchoolPositions,
  mergeClientDirectoriesInto,
} from "@/lib/client-dirs";
import { DEMO_SECRET_KEYS } from "@/lib/demo-accounts";
import { ensureStageResources } from "@/lib/gpr-resources";
import { recomputeEntriesFromDaily } from "@/lib/plan-fact-agg";
import { linkEstimateWorksToStages, productionEntriesFromGpr } from "@/lib/plan-from-gpr";
import { createSeedData } from "@/lib/seed";
import { usersForSeed } from "@/server/seed-guard";
import { ensureT25uTestFixture } from "@/lib/t25u-test-fixture";
import type { AppData } from "@/lib/types";
import { config, dbPath } from "@/server/config";
import { installGrandReference } from "@/server/grand-package";
import { mailStatus } from "@/server/mail";
import {
  detectLocalOcrTools,
  getOcrProvider,
  ocrConfigured,
} from "@/server/ocr";
import { modelConfigured, setLlmTelemetrySink, type LlmCallTelemetry } from "@/server/openrouter";
import { hashPassword } from "@/server/passwords";
import { procurementSourceStatus } from "@/server/procurement-source";
import { sanitizeSyncDetail } from "@/lib/wave23";
import { ensureClientNormCatalogs } from "@/server/client-norms";

/**
 * 21: legacy resource drafts that priced the customer estimate keep their saved
 * totals. The migration only adds legacy_estimate_seeded_cost. It does not
 * recompute, rewrite positions, or touch customer_original.
 * 22: client reference catalogs live in their own tables. Moving 21 → 22 does
 * not rewrite the blob, so saved calculations, directories and GPR stay.
 * 23: durable queue for background OCR. The app blob is not rewritten.
 */
const SCHEMA_VERSION = "23";

declare global {
  var __tkDb: DatabaseSync | undefined;
  var __tkWriteLock: boolean | undefined;
}

function ensureDir() {
  if (!fs.existsSync(config.dataDir)) {
    fs.mkdirSync(config.dataDir, { recursive: true });
  }
}

export function getDb(): DatabaseSync {
  if (globalThis.__tkDb) {
    ensureDocumentOcrQueueTable(globalThis.__tkDb);
    const version = metaGet(globalThis.__tkDb, "schema_version") ?? "1";
    if (version !== SCHEMA_VERSION) migrate(globalThis.__tkDb);
    return globalThis.__tkDb;
  }
  ensureDir();
  const db = new DatabaseSync(dbPath());
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_exp ON sessions(expires_at);

    CREATE TABLE IF NOT EXISTS recovery_tokens (
      email TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      detail TEXT NOT NULL,
      created_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at DESC);
    CREATE TABLE IF NOT EXISTS app_blob (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  ensureDocumentOcrQueueTable(db);
  globalThis.__tkDb = db;
  migrate(db);
  return db;
}

function ensureDocumentOcrQueueTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS document_ocr_queue (
      document_id TEXT PRIMARY KEY,
      procurement_id TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      job_id TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      lease_expires_at TEXT,
      last_error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_document_ocr_queue_status
      ON document_ocr_queue(status, created_at);
    CREATE INDEX IF NOT EXISTS idx_document_ocr_queue_procurement
      ON document_ocr_queue(procurement_id, status);
  `);
}

function metaGet(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

function metaSet(db: DatabaseSync, key: string, value: string) {
  db.prepare(
    "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)"
  ).run(key, value);
}

type PersistedProcurementSync = {
  sourceId: string;
  status: "ok" | "not_configured" | "error" | "demo";
  detail: string;
  at: string;
  lastSuccessAt?: string;
};

export function saveProcurementSyncStatus(
  sourceId: string,
  status: PersistedProcurementSync["status"],
  detail: string
) {
  const previous = readProcurementSyncStatus();
  const at = new Date().toISOString();
  const lastSuccessAt = status === "ok" || status === "demo" ? at : previous?.lastSuccessAt;
  metaSet(
    getDb(),
    "procurement_sync_status",
    JSON.stringify({ sourceId, status, detail, at, ...(lastSuccessAt ? { lastSuccessAt } : {}) } satisfies PersistedProcurementSync)
  );
}

function readProcurementSyncStatus(): PersistedProcurementSync | null {
  const value = metaGet(getDb(), "procurement_sync_status");
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<PersistedProcurementSync>;
    if (
      typeof parsed.sourceId !== "string" ||
      !["ok", "not_configured", "error", "demo"].includes(parsed.status ?? "") ||
      typeof parsed.detail !== "string" ||
      typeof parsed.at !== "string"
    ) return null;
    return parsed as PersistedProcurementSync;
  } catch {
    return null;
  }
}

function randomSeedPassword(): string {
  return randomBytes(18).toString("base64url");
}

function hashSeedUsers(data: AppData): AppData {
  return {
    ...data,
    users: usersForSeed(data.users).map((u) => {
      const password =
        u.password && u.password.includes(":")
          ? u.password
          : hashPassword(u.password || randomSeedPassword());
      const next: AppData["users"][number] = { ...u, password };
      delete next.secretKey;
      delete next.hasSecretKey;
      if (u.secretKey) {
        next.secretKeyHash = hashPassword(u.secretKey);
      } else if (!next.secretKeyHash && process.env.NODE_ENV !== "production") {
        if (u.id === "u-super") {
          next.secretKeyHash = hashPassword(DEMO_SECRET_KEYS.super);
        } else if (u.id === "u-admin") {
          next.secretKeyHash = hashPassword(DEMO_SECRET_KEYS.admin);
        }
      }
      if (next.role !== "superadmin" && next.role !== "admin") {
        delete next.secretKeyHash;
      }
      return next;
    }),
  };
}

/** Additive schema-8 fields — safe on fresh seed and upgrades. */
function applySchema8Extras(data: AppData): AppData {
  const now = new Date().toISOString();
  data.organizations = (data.organizations ?? []).map((org) => ({
    ...org,
    joinCode:
      org.joinCode ??
      `JOIN-${org.id.replace(/^org-/, "").toUpperCase()}-361`,
  }));
  data.procurements = (data.procurements ?? []).map((p) => {
    let workType = p.workType;
    if (!workType) {
      const hay = `${p.title} ${p.tags?.join(" ") ?? ""}`.toLowerCase();
      if (/дорог|асфальт|бурен/.test(hay)) workType = "дорожные";
      else if (/благ|двор/.test(hay)) workType = "благоустройство";
      else if (/мост|склад|школ|капремонт|реконстр|перевооруж/.test(hay))
        workType = "общестрой";
      else if (/водоканал|сет|очистн|конденсат/.test(hay))
        workType = "инженерные сети";
      else workType = "прочее";
    }
    return { ...p, workType };
  });
  const hasNorilsk = data.procurements.some((p) =>
    /норильск/i.test(p.region)
  );
  const hasYamal = data.procurements.some((p) => /ямал/i.test(p.region));
  if (!hasNorilsk) {
    data.procurements.push({
      id: "p-norilsk-1",
      orgId: "org-alfa",
      number: "NOR-2026-001",
      title: "Ремонт автодороги — Норильск, участок восток",
      customer: "МУП «НорДор»",
      region: "Норильск",
      nmck: 67800000,
      deadline: "2026-12-15T12:00:00Z",
      source: "Ручной ввод (источник площадки не согласован)",
      status: "zagruzheno",
      reviewStatus: "novaya",
      syncStatus: "aktualno",
      syncAt: now,
      attachments: [],
      documentIds: [],
      tags: ["дорожные", "север"],
      workType: "дорожные",
      createdAt: now,
    });
  }
  if (!hasYamal) {
    data.procurements.push({
      id: "p-yamal-1",
      orgId: "org-alfa",
      number: "YAM-2026-014",
      title: "Инженерные сети вахтового городка — Ямал",
      customer: "ООО «ЯмалСтройСервис»",
      region: "Ямал",
      nmck: 92100000,
      deadline: "2027-01-20T12:00:00Z",
      source: "Ручной ввод (источник площадки не согласован)",
      status: "v_rabote",
      reviewStatus: "na_rassmotrenii",
      syncStatus: "aktualno",
      syncAt: now,
      attachments: [],
      documentIds: [],
      tags: ["инженерные сети", "север"],
      workType: "инженерные сети",
      createdAt: now,
    });
  }
  data.calculations = (data.calculations ?? []).map((c) => {
    if (c.kind) return c;
    const isOriginalTitle = /заказчик|оригинал|смет[аы] заказ/i.test(c.title);
    return {
      ...c,
      kind: isOriginalTitle ? "customer_original" : "resource_draft",
      immutable: Boolean(isOriginalTitle),
      changeLog: c.changeLog ?? [],
      dataFlags: c.dataFlags ?? ["migrated_schema_8"],
    };
  });
  for (const p of data.procurements) {
    if (p.calculationId && !p.originalCalculationId) {
      const calc = data.calculations.find((c) => c.id === p.calculationId);
      if (calc?.kind === "customer_original") {
        p.originalCalculationId = calc.id;
      }
    }
  }
  return data;
}

/** Additive schema-9: gantt calendar, production baseline/daily/PnL hooks. */
function applySchema9Extras(data: AppData): AppData {
  data.procurements = (data.procurements ?? []).map((p) => ({
    ...p,
    // Never infer "production" from planFactId alone — won→production is explicit.
    lifecycle:
      p.lifecycle ??
      (p.wonAt
        ? "production"
        : p.calculationId
          ? "calculation"
          : "procurement"),
  }));
  data.schedules = (data.schedules ?? []).map((s) => ({
    ...s,
    calendar: s.calendar ?? {
      weekendDays: [0, 6],
      hoursPerShift: 8,
      shiftsPerDay: 1,
      timezone: "Asia/Krasnoyarsk",
    },
    stages: (s.stages ?? []).map((st) => {
      const base = {
        ...st,
        dependencyType: st.dependencyType ?? (st.dependsOn ? "FS" : undefined),
        lagDays: st.lagDays ?? 0,
        crewSize: st.crewSize ?? 4,
        hoursPerShift: st.hoursPerShift ?? s.calendar?.hoursPerShift ?? 8,
        shiftsPerDay: st.shiftsPerDay ?? s.calendar?.shiftsPerDay ?? 1,
      };
      return ensureStageResources(base);
    }),
    conflicts: s.conflicts ?? [],
  }));
  data.planFacts = (data.planFacts ?? []).map((pf) => {
    const next = {
      ...pf,
      dailyFacts: pf.dailyFacts ?? [],
      baselineEntries: pf.baselineEntries,
      pnl: pf.pnl ?? {
        earnedValue: 0,
        incurredCosts: 0,
        cashIn: 0,
        cashOut: 0,
        recognizedRevenue: null,
        notes: [
          "Физический факт ≠ платёж",
          "Нормативная стоимость выполненного ≠ поступления/списания",
          "Признанная выручка = нет данных, пока не подтверждено",
        ],
      },
    };
    // Heal stale entry.fact when daily ledger exists (units/aggregation bug class)
    if ((next.dailyFacts?.length ?? 0) > 0) {
      recomputeEntriesFromDaily(next);
    }
    return next;
  });
  return data;
}

/** Additive schema-10+: supply cycle + stage-named multi-kind resources. */
function applySchema10Extras(data: AppData): AppData {
  applySchema9Extras(data);
  data.supplyRequests = data.supplyRequests ?? [];
  data.suppliers = data.suppliers ?? [];
  data.companyCards = data.companyCards ?? [];
  data.procurements = (data.procurements ?? []).map((p) => ({
    ...p,
    supplyRequestIds: p.supplyRequestIds ?? [],
  }));
  // Enrich incomplete stages; preserve complete custom resource sets
  data.schedules = (data.schedules ?? []).map((s) => ({
    ...s,
    stages: (s.stages ?? []).map((st) => ensureStageResources(st)),
  }));
  // Additive TEST fixture (never patches school g-1)
  ensureT25uTestFixture(data);
  return data;
}

function markLegacyEstimateSeededDrafts(data: AppData) {
  for (const calc of data.calculations ?? []) {
    if (calc.kind === "customer_original" || calc.immutable) continue;
    if (calc.kind != null && calc.kind !== "resource_draft") continue;
    const flags = calc.dataFlags ?? [];
    if (flags.includes("legacy_estimate_seeded_cost")) continue;
    const seeded = flags.includes("seeded_from_customer_estimate");
    const sourced = Boolean(calc.costSummary) && (calc.positions ?? []).some((position) =>
      Boolean(position.sourceDocumentId || position.sourcePositionId)
      && position.costRole !== "customer_source"
      && position.costRole !== "commercial"
    );
    if (!seeded && !sourced) continue;
    calc.dataFlags = [...flags, "legacy_estimate_seeded_cost"];
  }
}

function migrate(db: DatabaseSync) {
  const row = db.prepare("SELECT payload FROM app_blob WHERE id = 1").get() as
    | { payload: string }
    | undefined;

  if (!row) {
    const seed = ensureT25uTestFixture(
      applySchema10Extras(
        applySchema8Extras(
          installGrandReference(hashSeedUsers(createSeedData()))
        )
      )
    );
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO app_blob (id, payload, updated_at) VALUES (1, ?, ?)"
    ).run(JSON.stringify(seed), now);
    metaSet(db, "seeded_at", now);
    metaSet(db, "schema_version", SCHEMA_VERSION);
    db.prepare(
      "INSERT INTO jobs (id, type, status, detail, created_at, finished_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(
      "job-seed-sync",
      "procurement_sync",
      "done",
      "Первичная инициализация БД истройка",
      now,
      now
    );
    ensureClientNormCatalogs(db);
    return;
  }

  const version = metaGet(db, "schema_version") ?? "1";
  if (version !== SCHEMA_VERSION) {
    const versionNum = Number(version);
    // Historical blob steps stay behind this gate. A database already at 21
    // keeps its directories, calculations and saved totals.
    if (!Number.isFinite(versionNum) || versionNum < 21) {
    const data = hashSeedUsers(JSON.parse(row.payload) as AppData);
    // v4: orgId на обменах со сметным ПО
    data.smetaExchanges = (data.smetaExchanges ?? []).map((sx) => {
      if (sx.orgId) return sx;
      const author = data.users.find((u) => u.id === sx.authorId);
      return { ...sx, orgId: author?.orgId ?? "org-alfa" };
    });
    // link orphan plan/fact on p-2 if missing
    data.procurements = data.procurements.map((p) => {
      if (p.id === "p-2" && !p.planFactId) {
        const pf = data.planFacts.find((x) => x.procurementId === "p-2");
        return pf ? { ...p, planFactId: pf.id } : p;
      }
      return p;
    });
    // v5: клиентские справочники + согласованный c-1
    data.directories = mergeClientDirectoriesInto(data.directories, "u-super");
    // ensure rows match committed bundle (xlsx may have been stale)
    data.directories = data.directories.map((d) => {
      if (d.type === "ceny" && d.current) {
        return { ...d, rows: CLIENT_BUNDLE.equipment, name: "Тарифы АТС и ДСМ 2026 (клиент)" };
      }
      if (d.type === "rascenki" && d.current) {
        return {
          ...d,
          rows: CLIENT_BUNDLE.labor,
          name: "Себестоимость нормо-часа 2026 (клиент)",
        };
      }
      if (d.type === "park" && d.current) {
        return { ...d, rows: CLIENT_BUNDLE.fleet, name: "Парк техники (клиент)" };
      }
      return d;
    });
    const rasc = data.directories.find((d) => d.type === "rascenki" && d.current);
    const now = new Date().toISOString();
    data.calculations = data.calculations.map((c) =>
      c.id === "c-1"
        ? {
            ...c,
            positions: clientSchoolPositions(),
            directoryVersionId: rasc?.id ?? "dir-rascenki-client-1",
            assumptions: [
              "Клиентские тарифы АТС/ДСМ и нормо-час 2026 (приказ)",
              "Объёмы: 2400 н-ч дорожных, 320 н-ч сварки, 480 маш-час JCB",
              "НР 15% и СП 8% от трудозатрат и техники",
            ],
            updatedAt: now,
          }
        : c
    );
    metaSet(db, "client_xlsx_imported", "1");
    installGrandReference(data);
    applySchema8Extras(data);
    applySchema10Extras(data);
    // v20: derive work rows from the linked estimate and attach them to their
    // GPR phases, preserving any facts/manual rows already entered.
    const calculationsById = new Map(data.calculations.map((item) => [item.id, item]));
    data.schedules = data.schedules.map((schedule) => {
      const calculation = calculationsById.get(schedule.calculationId);
      return calculation
        ? { ...schedule, stages: linkEstimateWorksToStages(schedule.stages, calculation.positions ?? []) }
        : schedule;
    });
    for (const plan of data.planFacts) {
      if (!plan.procurementId) continue;
      const procurement = data.procurements.find((item) => item.id === plan.procurementId);
      const schedule = data.schedules.find((item) => item.id === (procurement?.gprId ?? "") || item.procurementId === plan.procurementId);
      const calculation = schedule ? calculationsById.get(schedule.calculationId) : undefined;
      if (!plan || !schedule || !calculation) continue;
      const derived = productionEntriesFromGpr(schedule.stages, calculation.positions ?? [])
        .map((entry, index) => ({ ...entry, id: `pfe-gpr-${plan.procurementId}-${index + 1}` }));
      const keys = new Set(plan.entries.map((entry) => `${entry.workName.trim().toLocaleLowerCase("ru-RU")}\u0000${entry.unit.trim().toLocaleLowerCase("ru-RU")}`));
      const missing = derived.filter((entry) => !keys.has(`${entry.workName.trim().toLocaleLowerCase("ru-RU")}\u0000${entry.unit.trim().toLocaleLowerCase("ru-RU")}`));
      if (missing.length) {
        plan.entries = [...plan.entries, ...missing];
        plan.baselineEntries = [...(plan.baselineEntries ?? plan.entries.slice(0, -missing.length)), ...missing].map((entry) => ({ ...entry }));
        plan.baselineAt ??= new Date().toISOString();
        plan.updatedAt = new Date().toISOString();
      }
    }
    // v21: mark old estimate-seeded drafts. Saved costSummary and positions stay.
    markLegacyEstimateSeededDrafts(data);
    // Additive only: insert [TEST] fixture if missing. Never rewrite g-1/c-1/pf-1.
    ensureT25uTestFixture(data);

    db.prepare(
      "UPDATE app_blob SET payload = ?, updated_at = ? WHERE id = 1"
    ).run(JSON.stringify(data), new Date().toISOString());
    } // versions before 21 only; a database already at 21 is left intact
    metaSet(db, "schema_version", SCHEMA_VERSION);
    metaSet(db, "migrated_at", new Date().toISOString());
  }

  // purge expired sessions
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(
    new Date().toISOString()
  );
  ensureClientNormCatalogs(db);
}

export function readAppData(): AppData {
  const db = getDb();
  const row = db.prepare("SELECT payload FROM app_blob WHERE id = 1").get() as {
    payload: string;
  };
  return JSON.parse(row.payload) as AppData;
}

export function writeAppData(data: AppData): void {
  const db = getDb();
  db.prepare(
    "UPDATE app_blob SET payload = ?, updated_at = ? WHERE id = 1"
  ).run(JSON.stringify(data), new Date().toISOString());
}

export function mutateAppData(mutator: (data: AppData) => AppData): AppData {
  while (globalThis.__tkWriteLock) {
    /* spin briefly — sync API, rare contention */
  }
  globalThis.__tkWriteLock = true;
  try {
    const current = readAppData();
    const next = mutator(structuredClone(current));
    writeAppData(next);
    return next;
  } finally {
    globalThis.__tkWriteLock = false;
  }
}

export function resetAppData(): AppData {
  const seed = hashSeedUsers(createSeedData());
  writeAppData(seed);
  getDb().prepare("DELETE FROM sessions").run();
  metaSet(getDb(), "reset_at", new Date().toISOString());
  return seed;
}

export function insertJob(job: {
  id: string;
  type: string;
  status: string;
  detail: string;
  createdAt: string;
  finishedAt?: string | null;
}) {
  getDb()
    .prepare(
      "INSERT INTO jobs (id, type, status, detail, created_at, finished_at) VALUES (?, ?, ?, ?, ?, ?)"
    )
    .run(
      job.id,
      job.type,
      job.status,
      job.detail,
      job.createdAt,
      job.finishedAt ?? null
    );
}

export function enqueueDocumentOcrJob(input: {
  documentId: string;
  procurementId: string;
  actorId: string;
}): string | null {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
      const existing = db.prepare(
        "SELECT job_id, status FROM document_ocr_queue WHERE document_id = ?"
      ).get(input.documentId) as { job_id: string; status: string } | undefined;
      if (existing?.status === "pending" || existing?.status === "running") {
        db.exec("COMMIT");
        return existing.job_id;
    }
      if (existing?.status === "done") {
        db.exec("COMMIT");
        return null;
      }

      const jobId = `job-ocr-${randomUUID()}`;
      const createdAt = new Date().toISOString();
      if (existing) {
        db.prepare(`
          UPDATE document_ocr_queue
          SET job_id = ?, status = 'pending', created_at = ?, lease_expires_at = NULL, last_error = NULL
          WHERE document_id = ?
        `).run(jobId, createdAt, input.documentId);
      } else {
        db.prepare(`
          INSERT INTO document_ocr_queue
            (document_id, procurement_id, actor_id, job_id, status, created_at)
          VALUES (?, ?, ?, ?, 'pending', ?)
        `).run(input.documentId, input.procurementId, input.actorId, jobId, createdAt);
      }
      db.prepare(`
        INSERT INTO jobs (id, type, status, detail, created_at, finished_at)
        VALUES (?, 'document_ocr', 'pending', ?, ?, NULL)
      `).run(jobId, "Распознавание скана поставлено в очередь", createdAt);
      db.exec("COMMIT");
      return jobId;
  } catch (error) {
      db.exec("ROLLBACK");
      throw error;
  }
}

export function claimNextDocumentOcrJob(): {
    documentId: string;
    procurementId: string;
    actorId: string;
    jobId: string;
} | null {
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + 30 * 60 * 1000).toISOString();
  const job = getDb().prepare(`
      UPDATE document_ocr_queue
      SET status = 'running', lease_expires_at = ?, last_error = NULL
      WHERE document_id = (
        SELECT document_id
        FROM document_ocr_queue
        WHERE status = 'pending'
           OR (status = 'running' AND lease_expires_at < ?)
        ORDER BY created_at
        LIMIT 1
      )
      RETURNING document_id, procurement_id, actor_id, job_id
  `).get(leaseExpiresAt, now.toISOString()) as {
    document_id: string;
    procurement_id: string;
    actor_id: string;
    job_id: string;
  } | undefined;
  if (!job) return null;

  updateJob(job.job_id, {
    status: "running",
    detail: "Распознавание скана выполняется в фоне",
  });
  return {
    documentId: job.document_id,
    procurementId: job.procurement_id,
    actorId: job.actor_id,
    jobId: job.job_id,
  };
}

export function renewDocumentOcrJobLease(documentId: string): void {
  const leaseExpiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  getDb().prepare(`
      UPDATE document_ocr_queue
      SET lease_expires_at = ?
      WHERE document_id = ? AND status = 'running'
  `).run(leaseExpiresAt, documentId);
}

export function finishDocumentOcrJob(
    documentId: string,
    result: { status: "done" | "error"; detail: string; error?: string }
): void {
  const db = getDb();
  const job = db.prepare(
    "SELECT job_id FROM document_ocr_queue WHERE document_id = ?"
  ).get(documentId) as { job_id: string } | undefined;
  if (!job) return;

  db.prepare(`
      UPDATE document_ocr_queue
      SET status = ?, lease_expires_at = NULL, last_error = ?
      WHERE document_id = ?
  `).run(result.status, result.error ?? null, documentId);
  updateJob(job.job_id, {
    status: result.status,
    detail: result.detail,
    finishedAt: new Date().toISOString(),
  });
}

export function hasPendingDocumentOcrJobs(procurementId: string): boolean {
  const row = getDb().prepare(`
      SELECT 1
      FROM document_ocr_queue
      WHERE procurement_id = ? AND status IN ('pending', 'running')
      LIMIT 1
  `).get(procurementId);
  return Boolean(row);
}

export function updateJob(
  id: string,
  patch: { status?: string; detail?: string; finishedAt?: string }
) {
  const db = getDb();
  const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as
    | {
        status: string;
        detail: string;
        finished_at: string | null;
      }
    | undefined;
  if (!row) return;
  db.prepare(
    "UPDATE jobs SET status = ?, detail = ?, finished_at = ? WHERE id = ?"
  ).run(
    patch.status ?? row.status,
    patch.detail ?? row.detail,
    patch.finishedAt ?? row.finished_at,
    id
  );
}

export function listJobs(limit = 20) {
  return getDb()
    .prepare(
      "SELECT id, type, status, detail, created_at as createdAt, finished_at as finishedAt FROM jobs ORDER BY created_at DESC LIMIT ?"
    )
    .all(limit) as Array<{
    id: string;
    type: string;
    status: string;
    detail: string;
    createdAt: string;
    finishedAt: string | null;
  }>;
}

/**
 * The source adapter is process-local, while API routes can run in separate
 * Next.js workers. Use the persisted sync job to make the last live result
 * consistent across health/admin/procurement requests.
 */
export function procurementStatusSnapshot() {
  const source = procurementSourceStatus();
  if (!source.configured) return source;
  const lastSync = readProcurementSyncStatus();
  if (!lastSync || lastSync.sourceId !== source.id) return source;
  if (lastSync.status === "error") {
    return {
      ...source,
      status: "error" as const,
      detail: lastSync.detail,
    };
  }
  if (lastSync.status === "ok" || lastSync.status === "demo") {
    return { ...source, status: lastSync.status, detail: lastSync.detail };
  }
  return { ...source, status: lastSync.status, detail: lastSync.detail };
}

const LLM_TELEMETRY_KEY = "llm_telemetry";
const LLM_TELEMETRY_CALLS = 40;
const LLM_TELEMETRY_DAYS = 14;

type LlmDayTotal = {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  cost: number;
  costReports: number;
  failures: number;
};

type LlmTelemetryState = {
  calls: LlmCallTelemetry[];
  days: Record<string, LlmDayTotal>;
  lastSuccessAt: string | null;
  lastError: { at: string; errorClass: string; purpose: string; model: string } | null;
};

export type LlmTelemetryView = {
  lastSuccessAt: string | null;
  lastError: LlmTelemetryState["lastError"];
  today: { calls: number; promptTokens: number; completionTokens: number; cost: number | null };
};

function moscowDay(iso: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(iso));
}

function emptyLlmTelemetry(): LlmTelemetryState {
  return { calls: [], days: {}, lastSuccessAt: null, lastError: null };
}

function readLlmTelemetryState(): LlmTelemetryState {
  const value = metaGet(getDb(), LLM_TELEMETRY_KEY);
  if (!value) return emptyLlmTelemetry();
  try {
    const parsed = JSON.parse(value) as Partial<LlmTelemetryState>;
    if (!parsed || !Array.isArray(parsed.calls) || typeof parsed.days !== "object" || !parsed.days) return emptyLlmTelemetry();
    return {
      calls: parsed.calls.slice(-LLM_TELEMETRY_CALLS),
      days: parsed.days,
      lastSuccessAt: typeof parsed.lastSuccessAt === "string" ? parsed.lastSuccessAt : null,
      lastError: parsed.lastError && typeof parsed.lastError.at === "string" && typeof parsed.lastError.errorClass === "string"
        ? parsed.lastError
        : null,
    };
  } catch {
    return emptyLlmTelemetry();
  }
}

function persistLlmCall(entry: LlmCallTelemetry) {
  const state = readLlmTelemetryState();
  const day = moscowDay(entry.at);
  const previous = state.days[day] ?? { calls: 0, promptTokens: 0, completionTokens: 0, cost: 0, costReports: 0, failures: 0 };
  state.days[day] = {
    calls: previous.calls + 1,
    promptTokens: previous.promptTokens + (entry.promptTokens ?? 0),
    completionTokens: previous.completionTokens + (entry.completionTokens ?? 0),
    cost: previous.cost + (entry.cost ?? 0),
    costReports: previous.costReports + (entry.cost == null ? 0 : 1),
    failures: previous.failures + (entry.ok ? 0 : 1),
  };
  const cutoff = new Date();
  cutoff.setUTCDate(cutoff.getUTCDate() - LLM_TELEMETRY_DAYS);
  const oldest = moscowDay(cutoff.toISOString());
  for (const key of Object.keys(state.days)) {
    if (key < oldest) delete state.days[key];
  }
  state.calls = [...state.calls, entry].slice(-LLM_TELEMETRY_CALLS);
  if (entry.ok) state.lastSuccessAt = entry.at;
  else state.lastError = { at: entry.at, errorClass: entry.errorClass ?? "other", purpose: entry.purpose, model: entry.model };
  metaSet(getDb(), LLM_TELEMETRY_KEY, JSON.stringify(state));
}

setLlmTelemetrySink(persistLlmCall);

export function llmTelemetryView(now = new Date()): LlmTelemetryView {
  const state = readLlmTelemetryState();
  const today = state.days[moscowDay(now.toISOString())];
  return {
    lastSuccessAt: state.lastSuccessAt,
    lastError: state.lastError,
    today: {
      calls: today?.calls ?? 0,
      promptTokens: today?.promptTokens ?? 0,
      completionTokens: today?.completionTokens ?? 0,
      cost: today && today.costReports > 0 ? today.cost : null,
    },
  };
}

export function healthSnapshot() {
  const db = getDb();
  const blob = db
    .prepare("SELECT updated_at, length(payload) as bytes FROM app_blob WHERE id = 1")
    .get() as { updated_at: string; bytes: number };
  const sessions = db
    .prepare("SELECT count(*) as c FROM sessions")
    .get() as { c: number };
  const jobs = db
    .prepare("SELECT count(*) as c FROM jobs")
    .get() as { c: number };
  const data = readAppData();
  // Public /api/health must stay non-recon: no secret presence, missing SMTP_*
  // names, model id, or transport inventory. Coarse readiness only.
  const procurement = procurementStatusSnapshot();
  const mail = mailStatus();
  return {
    ok: true,
    app: config.appName,
    contract: config.contract,
    schemaVersion: metaGet(db, "schema_version") ?? SCHEMA_VERSION,
    dbPath: dbPath(),
    updatedAt: blob.updated_at,
    payloadBytes: blob.bytes,
    sessions: sessions.c,
    jobs: jobs.c,
    organizations: data.organizations.length,
    users: data.users.length,
    procurements: data.procurements.length,
    syncIntervalMs: config.syncIntervalMs,
    procurement: {
      status: procurement.status,
      stub: procurement.stub,
      detail: sanitizeSyncDetail(procurement.detail),
      lastSuccessAt: readProcurementSyncStatus()?.lastSuccessAt ?? null,
    },
    mail: {
      live: mail.live,
    },
    ocr: {
      configured: ocrConfigured(),
    },
    llm: {
      configured: modelConfigured(),
      onUpload: config.openRouterOnUpload,
    },
  };
}

/** Authenticated admin diagnostics — may include non-secret config inventory. */
export function integrationSnapshot() {
  const tools = detectLocalOcrTools();
  const procurement = procurementStatusSnapshot();
  const mail = mailStatus();
  return {
    procurement,
    mail: {
      transport: mail.transport,
      live: mail.live,
      smtpConfigured: mail.smtpConfigured,
      missing: mail.missing,
      detail: mail.detail,
    },
    ocr: {
      configured: ocrConfigured(),
      provider: getOcrProvider().id,
      tesseract: Boolean(tools.tesseract),
      pdftoppm: Boolean(tools.pdftoppm),
      pdftotext: Boolean(tools.pdftotext),
    },
    llm: {
      configured: modelConfigured(),
      onUpload: config.openRouterOnUpload,
      model: config.openRouterModel,
      fallbackModel: config.openRouterFallbackModel || null,
      ...llmTelemetryView(),
    },
  };
}

/** Если seed/migrate не дали клиентские dirs — дожимаем из JSON-бандла. */
function ensureClientDirectoriesPresent(db: DatabaseSync) {
  if (metaGet(db, "client_xlsx_imported") === "1") {
    const data = readAppData();
    const ok =
      data.directories.some((d) => d.type === "park" && d.current) &&
      data.directories.some(
        (d) => d.type === "rascenki" && d.current && /клиент/i.test(d.name)
      );
    if (ok) return;
  }
  const data = readAppData();
  data.directories = mergeClientDirectoriesInto(data.directories, "u-super");
  data.directories = data.directories.map((d) => {
    if (d.type === "ceny" && d.current) {
      return { ...d, rows: CLIENT_BUNDLE.equipment };
    }
    if (d.type === "rascenki" && d.current) {
      return { ...d, rows: CLIENT_BUNDLE.labor };
    }
    if (d.type === "park" && d.current) {
      return { ...d, rows: CLIENT_BUNDLE.fleet };
    }
    return d;
  });
  const rasc = data.directories.find((d) => d.type === "rascenki" && d.current);
  data.calculations = data.calculations.map((c) =>
    c.id === "c-1"
      ? {
          ...c,
          positions: clientSchoolPositions(),
          directoryVersionId: rasc?.id ?? c.directoryVersionId,
        }
      : c
  );
  writeAppData(data);
  metaSet(db, "client_xlsx_imported", "1");
}

export function markClientImportDone() {
  metaSet(getDb(), "client_xlsx_imported", "1");
}

export function clearClientImportFlag() {
  metaSet(getDb(), "client_xlsx_imported", "0");
}

function ensureRecoveryTable(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS recovery_tokens (
      email TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

export function ensureReady() {
  const db = getDb();
  // allow hot-reload to pick up SCHEMA_VERSION bumps without process restart
  const version = metaGet(db, "schema_version") ?? "1";
  if (version !== SCHEMA_VERSION) {
    migrate(db);
  }
  ensureRecoveryTable(db);
  ensureClientDirectoriesPresent(db);
  ensureClientNormCatalogs(db);
  return healthSnapshot();
}

/** Close singleton DB — for isolated tests that switch DATA_DIR/DB_FILE. */
export function closeDb(): void {
  if (!globalThis.__tkDb) return;
  try {
    globalThis.__tkDb.close();
  } catch {
    /* already closed */
  }
  globalThis.__tkDb = undefined;
  globalThis.__tkWriteLock = false;
}
