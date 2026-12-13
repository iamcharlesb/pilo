import { promises as fs } from "fs";
import path from "path";
import type { AgentCheckpoint, CheckpointStore, ListCheckpointsOptions } from "./base";
import { cloneCheckpoint } from "./base";

export interface FileCheckpointStoreConfig {
  directory?: string;
}

function sortNewestFirst(checkpoints: AgentCheckpoint[]): AgentCheckpoint[] {
  return [...checkpoints].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export class FileCheckpointStore implements CheckpointStore {
  private directory: string;

  constructor(config: FileCheckpointStoreConfig = {}) {
    this.directory = path.resolve(config.directory ?? path.join(".fireworks-plus-plus", "checkpoints"));
  }

  private getCheckpointPath(checkpointId: string): string {
    if (!checkpointId || !/^[A-Za-z0-9._-]+$/.test(checkpointId) || checkpointId.includes("..")) {
      throw new Error(`Invalid checkpoint ID "${checkpointId}".`);
    }
    const resolved = path.resolve(this.directory, `${checkpointId}.json`);
    const rel = path.relative(this.directory, resolved);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Checkpoint ID "${checkpointId}" escapes checkpoint directory.`);
    }
    return resolved;
  }

  private async ensureDirectory(): Promise<void> {
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
  }

  async save(checkpoint: AgentCheckpoint): Promise<void> {
    await this.ensureDirectory();
    const filePath = this.getCheckpointPath(checkpoint.checkpointId);
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(checkpoint, null, 2), { encoding: "utf8", mode: 0o600 });
    await fs.rename(tmpPath, filePath);
  }

  async get(checkpointId: string): Promise<AgentCheckpoint | undefined> {
    await this.ensureDirectory();

    try {
      const filePath = this.getCheckpointPath(checkpointId);
      const content = await fs.readFile(filePath, "utf8");
      return cloneCheckpoint(JSON.parse(content) as AgentCheckpoint);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
  }

  async getLatest(threadId: string): Promise<AgentCheckpoint | undefined> {
    const checkpoints = await this.list({ threadId, limit: 1 });
    return checkpoints[0];
  }

  async list(options: ListCheckpointsOptions = {}): Promise<AgentCheckpoint[]> {
    await this.ensureDirectory();
    const entries = await fs.readdir(this.directory, { withFileTypes: true });
    const checkpoints: AgentCheckpoint[] = [];

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      try {
        const content = await fs.readFile(path.join(this.directory, entry.name), "utf8");
        const checkpoint = JSON.parse(content) as AgentCheckpoint;
        checkpoints.push(checkpoint);
      } catch {
        // Ignore corrupted checkpoint files so other threads remain accessible.
      }
    }

    let filtered = checkpoints;

    if (options.threadId) {
      filtered = filtered.filter((checkpoint) => checkpoint.threadId === options.threadId);
    }

    if (options.status) {
      filtered = filtered.filter((checkpoint) => checkpoint.status === options.status);
    }

    const sorted = sortNewestFirst(filtered).map((checkpoint) => cloneCheckpoint(checkpoint));
    if (options.limit !== undefined) {
      return sorted.slice(0, options.limit);
    }

    return sorted;
  }

  async delete(checkpointId: string): Promise<void> {
    await this.ensureDirectory();

    try {
      await fs.unlink(this.getCheckpointPath(checkpointId));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }

  async clear(): Promise<void> {
    await this.ensureDirectory();
    const entries = await fs.readdir(this.directory, { withFileTypes: true });

    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".json")) {
        await fs.unlink(path.join(this.directory, entry.name));
      }
    }
  }
}
