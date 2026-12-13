import fs from "fs";
import path from "path";
import { uuidv4 } from "../utils/uuid";
import { redactSecretValues } from "../security/redaction";
import {
  cloneCheckpoint,
  type AgentCheckpoint,
  type CheckpointStore,
  type ListCheckpointsOptions
} from "../checkpoints/base";
import {
  cloneWorkflowCheckpoint,
  type WorkflowCheckpoint,
  type WorkflowCheckpointListOptions,
  type WorkflowCheckpointStore
} from "../workflows/base";
import type { AuditEvent, AuditEventFilter, AuditLogger } from "../governance/base";

interface SqliteStatement {
  run(...params: unknown[]): { changes: number };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

interface NodeSqliteModule {
  DatabaseSync: new (location: string) => SqliteDatabase;
}

function loadSqlite(): NodeSqliteModule {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require("node:sqlite") as NodeSqliteModule;
  } catch (error) {
    throw new Error(
      `Built-in "node:sqlite" is unavailable in this Node.js runtime (${process.version}). Upgrade to Node.js >= 22.5: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

export interface SqliteStoreConfig {
  /** Path to SQLite database file, or ":memory:" for an in-memory database. */
  dbPath?: string;
  /** Tenant scope for strict multi-tenant isolation within a shared database. Defaults to "default". */
  tenantId?: string;
}

function openSqliteDatabase(dbPath: string): SqliteDatabase {
  const { DatabaseSync } = loadSqlite();
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ":memory:") {
    db.exec("PRAGMA journal_mode = WAL;");
  }
  db.exec("PRAGMA busy_timeout = 5000;");
  return db;
}

function assertTenantId(tenantId?: string): string {
  const normalized = (tenantId ?? "default").trim();
  if (!normalized) {
    throw new Error("tenantId must be a non-empty string.");
  }
  return normalized;
}

/**
 * SqliteCheckpointStore — durable, tenant-isolated CheckpointStore backed by node:sqlite.
 */
export class SqliteCheckpointStore implements CheckpointStore {
  private readonly db: SqliteDatabase;
  private readonly tenantId: string;

  constructor(config: SqliteStoreConfig = {}) {
    this.tenantId = assertTenantId(config.tenantId);
    const dbPath = config.dbPath ?? path.join(".fireworks-plus-plus", "runtime.sqlite");
    this.db = openSqliteDatabase(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agent_checkpoints (
        tenant_id TEXT NOT NULL,
        checkpoint_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (tenant_id, checkpoint_id)
      );
      CREATE INDEX IF NOT EXISTS idx_agent_checkpoints_tenant_thread
        ON agent_checkpoints (tenant_id, thread_id, updated_at DESC);
    `);
  }

  async save(checkpoint: AgentCheckpoint): Promise<void> {
    const cloned = cloneCheckpoint(checkpoint);
    this.db
      .prepare(
        `INSERT INTO agent_checkpoints (tenant_id, checkpoint_id, thread_id, status, updated_at, payload)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant_id, checkpoint_id) DO UPDATE SET
           thread_id = excluded.thread_id,
           status = excluded.status,
           updated_at = excluded.updated_at,
           payload = excluded.payload`
      )
      .run(
        this.tenantId,
        cloned.checkpointId,
        cloned.threadId,
        cloned.status,
        cloned.updatedAt,
        JSON.stringify(cloned)
      );
  }

  async get(checkpointId: string): Promise<AgentCheckpoint | undefined> {
    const row = this.db
      .prepare(
        `SELECT payload FROM agent_checkpoints WHERE tenant_id = ? AND checkpoint_id = ?`
      )
      .get(this.tenantId, checkpointId);
    if (!row || typeof row["payload"] !== "string") return undefined;
    return cloneCheckpoint(JSON.parse(row["payload"]) as AgentCheckpoint);
  }

  async getLatest(threadId: string): Promise<AgentCheckpoint | undefined> {
    const row = this.db
      .prepare(
        `SELECT payload FROM agent_checkpoints
         WHERE tenant_id = ? AND thread_id = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(this.tenantId, threadId);
    if (!row || typeof row["payload"] !== "string") return undefined;
    return cloneCheckpoint(JSON.parse(row["payload"]) as AgentCheckpoint);
  }

  async list(options: ListCheckpointsOptions = {}): Promise<AgentCheckpoint[]> {
    const clauses = ["tenant_id = ?"];
    const params: unknown[] = [this.tenantId];

    if (options.threadId) {
      clauses.push("thread_id = ?");
      params.push(options.threadId);
    }
    if (options.status) {
      clauses.push("status = ?");
      params.push(options.status);
    }

    let sql = `SELECT payload FROM agent_checkpoints WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC, rowid DESC`;
    if (options.limit !== undefined) {
      sql += " LIMIT ?";
      params.push(options.limit);
    }

    const rows = this.db.prepare(sql).all(...params);
    return rows
      .filter((row) => typeof row["payload"] === "string")
      .map((row) => cloneCheckpoint(JSON.parse(row["payload"] as string) as AgentCheckpoint));
  }

  async delete(checkpointId: string): Promise<void> {
    this.db
      .prepare(`DELETE FROM agent_checkpoints WHERE tenant_id = ? AND checkpoint_id = ?`)
      .run(this.tenantId, checkpointId);
  }

  async clear(): Promise<void> {
    this.db
      .prepare(`DELETE FROM agent_checkpoints WHERE tenant_id = ?`)
      .run(this.tenantId);
  }

  close(): void {
    this.db.close();
  }
}

/**
 * SqliteWorkflowCheckpointStore — durable, tenant-isolated WorkflowCheckpointStore.
 */
export class SqliteWorkflowCheckpointStore implements WorkflowCheckpointStore {
  private readonly db: SqliteDatabase;
  private readonly tenantId: string;

  constructor(config: SqliteStoreConfig = {}) {
    this.tenantId = assertTenantId(config.tenantId);
    const dbPath = config.dbPath ?? path.join(".fireworks-plus-plus", "runtime.sqlite");
    this.db = openSqliteDatabase(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workflow_checkpoints (
        tenant_id TEXT NOT NULL,
        checkpoint_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (tenant_id, checkpoint_id)
      );
      CREATE INDEX IF NOT EXISTS idx_workflow_checkpoints_tenant_thread
        ON workflow_checkpoints (tenant_id, thread_id, updated_at DESC);
    `);
  }

  async save(checkpoint: WorkflowCheckpoint): Promise<void> {
    const cloned = cloneWorkflowCheckpoint(checkpoint);
    this.db
      .prepare(
        `INSERT INTO workflow_checkpoints (tenant_id, checkpoint_id, thread_id, status, updated_at, payload)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant_id, checkpoint_id) DO UPDATE SET
           thread_id = excluded.thread_id,
           status = excluded.status,
           updated_at = excluded.updated_at,
           payload = excluded.payload`
      )
      .run(
        this.tenantId,
        cloned.checkpointId,
        cloned.threadId,
        cloned.status,
        cloned.updatedAt,
        JSON.stringify(cloned)
      );
  }

  async get(checkpointId: string): Promise<WorkflowCheckpoint | undefined> {
    const row = this.db
      .prepare(
        `SELECT payload FROM workflow_checkpoints WHERE tenant_id = ? AND checkpoint_id = ?`
      )
      .get(this.tenantId, checkpointId);
    if (!row || typeof row["payload"] !== "string") return undefined;
    return cloneWorkflowCheckpoint(JSON.parse(row["payload"]) as WorkflowCheckpoint);
  }

  async getLatest(threadId: string): Promise<WorkflowCheckpoint | undefined> {
    const row = this.db
      .prepare(
        `SELECT payload FROM workflow_checkpoints
         WHERE tenant_id = ? AND thread_id = ?
         ORDER BY updated_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(this.tenantId, threadId);
    if (!row || typeof row["payload"] !== "string") return undefined;
    return cloneWorkflowCheckpoint(JSON.parse(row["payload"]) as WorkflowCheckpoint);
  }

  async list(options: WorkflowCheckpointListOptions = {}): Promise<WorkflowCheckpoint[]> {
    const clauses = ["tenant_id = ?"];
    const params: unknown[] = [this.tenantId];

    if (options.threadId) {
      clauses.push("thread_id = ?");
      params.push(options.threadId);
    }
    if (options.status) {
      clauses.push("status = ?");
      params.push(options.status);
    }

    let sql = `SELECT payload FROM workflow_checkpoints WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC, rowid DESC`;
    if (options.limit !== undefined) {
      sql += " LIMIT ?";
      params.push(options.limit);
    }

    const rows = this.db.prepare(sql).all(...params);
    return rows
      .filter((row) => typeof row["payload"] === "string")
      .map((row) =>
        cloneWorkflowCheckpoint(JSON.parse(row["payload"] as string) as WorkflowCheckpoint)
      );
  }

  async delete(checkpointId: string): Promise<void> {
    this.db
      .prepare(`DELETE FROM workflow_checkpoints WHERE tenant_id = ? AND checkpoint_id = ?`)
      .run(this.tenantId, checkpointId);
  }

  async clear(): Promise<void> {
    this.db
      .prepare(`DELETE FROM workflow_checkpoints WHERE tenant_id = ?`)
      .run(this.tenantId);
  }

  close(): void {
    this.db.close();
  }
}

/**
 * SqliteAuditLogger — durable, secret-redacted, tenant-isolated AuditLogger backed by node:sqlite.
 */
export class SqliteAuditLogger implements AuditLogger {
  private readonly db: SqliteDatabase;
  private readonly tenantId: string;

  constructor(config: SqliteStoreConfig = {}) {
    this.tenantId = assertTenantId(config.tenantId);
    const dbPath = config.dbPath ?? path.join(".fireworks-plus-plus", "runtime.sqlite");
    this.db = openSqliteDatabase(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS audit_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL,
        id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        actor_id TEXT,
        resource_type TEXT,
        resource_id TEXT,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_events_tenant_ts
        ON audit_events (tenant_id, timestamp DESC, seq DESC);
    `);
  }

  async record(event: AuditEvent): Promise<void> {
    const normalized: AuditEvent = redactSecretValues({
      id: event.id ?? uuidv4(),
      timestamp: event.timestamp ?? new Date().toISOString(),
      type: event.type,
      status: event.status,
      actorId: event.actorId,
      resourceType: event.resourceType,
      resourceId: event.resourceId,
      message: event.message,
      details: event.details
    });

    this.db
      .prepare(
        `INSERT INTO audit_events
           (tenant_id, id, timestamp, type, status, actor_id, resource_type, resource_id, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        this.tenantId,
        normalized.id,
        normalized.timestamp,
        normalized.type,
        normalized.status,
        normalized.actorId ?? null,
        normalized.resourceType ?? null,
        normalized.resourceId ?? null,
        JSON.stringify(normalized)
      );
  }

  async list(filter: AuditEventFilter = {}): Promise<AuditEvent[]> {
    const clauses = ["tenant_id = ?"];
    const params: unknown[] = [this.tenantId];

    if (filter.type) {
      clauses.push("type = ?");
      params.push(filter.type);
    }
    if (filter.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter.actorId) {
      clauses.push("actor_id = ?");
      params.push(filter.actorId);
    }
    if (filter.resourceType) {
      clauses.push("resource_type = ?");
      params.push(filter.resourceType);
    }
    if (filter.resourceId) {
      clauses.push("resource_id = ?");
      params.push(filter.resourceId);
    }

    let sql = `SELECT payload FROM audit_events WHERE ${clauses.join(" AND ")} ORDER BY timestamp DESC, rowid DESC`;
    if (filter.limit !== undefined) {
      sql += " LIMIT ?";
      params.push(filter.limit);
    }

    const rows = this.db.prepare(sql).all(...params);
    return rows
      .filter((row) => typeof row["payload"] === "string")
      .map((row) => JSON.parse(row["payload"] as string) as AuditEvent);
  }

  async clear(): Promise<void> {
    this.db.prepare(`DELETE FROM audit_events WHERE tenant_id = ?`).run(this.tenantId);
  }

  close(): void {
    this.db.close();
  }
}
