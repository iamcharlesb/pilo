import { uuidv4 } from "../utils/uuid";
import type {
  AuditLogger,
  BudgetController,
  GovernanceActor
} from "../governance";
import type { CallbackHandler, ChainValues } from "../schema/types";
import type { SafetyPolicy } from "../safety/policy";
import { BaseTool } from "../tools/base";
import { ToolCallingAgent } from "./tool_calling_agent";
import {
  ToolCallingAgentExecutor,
  type ToolCallingExecutorConfig
} from "./tool_calling_executor";

export interface HandoffRequest {
  fromAgent: string;
  toAgent: string;
  task: string;
  context?: string;
  threadId: string;
  depth: number;
  signal?: AbortSignal;
}

export interface HandoffRecord {
  id: string;
  fromAgent: string;
  toAgent: string;
  task: string;
  depth: number;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  status: "success" | "error";
  outputPreview?: string;
  error?: string;
}

export interface SpecialistAgentDefinition {
  name: string;
  description: string;
  /** Either a ToolCallingAgent, a pre-configured executor, or a custom handler. */
  agent?: ToolCallingAgent;
  executor?: ToolCallingAgentExecutor;
  handler?: (request: HandoffRequest) => Promise<string | ChainValues>;
  executorConfig?: ToolCallingExecutorConfig;
  /** Optional allowlist of specialist names this agent may hand off to. */
  allowedTargets?: string[];
}

export interface HandoffCoordinatorConfig {
  maxHandoffDepth?: number;
  allowCycles?: boolean;
  actor?: GovernanceActor;
  budgetManager?: BudgetController;
  auditLogger?: AuditLogger;
  safetyPolicy?: SafetyPolicy;
  onHandoff?: (record: HandoffRecord) => Promise<void> | void;
}

export interface HandoffRunOptions {
  threadId?: string;
  callbacks?: CallbackHandler[];
  signal?: AbortSignal;
}

export interface HandoffRunResult {
  output: string;
  entryAgent: string;
  finalAgent: string;
  threadId: string;
  handoffs: HandoffRecord[];
}

/**
 * HandoffCoordinator — first-class multi-agent specialist routing and handoffs
 * with bounded depth, cycle prevention, shared thread context, and audit trails.
 */
export class HandoffCoordinator {
  private specialists = new Map<string, SpecialistAgentDefinition>();
  private readonly maxHandoffDepth: number;
  private readonly allowCycles: boolean;
  private readonly actor?: GovernanceActor;
  private readonly budgetManager?: BudgetController;
  private readonly auditLogger?: AuditLogger;
  private readonly safetyPolicy?: SafetyPolicy;
  private readonly onHandoff?: (record: HandoffRecord) => Promise<void> | void;

  constructor(config: HandoffCoordinatorConfig = {}) {
    this.maxHandoffDepth = config.maxHandoffDepth ?? 5;
    this.allowCycles = config.allowCycles ?? false;
    this.actor = config.actor;
    this.budgetManager = config.budgetManager;
    this.auditLogger = config.auditLogger;
    this.safetyPolicy = config.safetyPolicy;
    this.onHandoff = config.onHandoff;
  }

  register(specialist: SpecialistAgentDefinition): this {
    if (!specialist.name.trim()) {
      throw new Error("SpecialistAgentDefinition.name is required.");
    }
    if (!specialist.agent && !specialist.executor && !specialist.handler) {
      throw new Error(
        `Specialist "${specialist.name}" must provide an agent, executor, or handler.`
      );
    }
    this.specialists.set(specialist.name, specialist);
    return this;
  }

  listSpecialists(): Array<{ name: string; description: string; allowedTargets?: string[] }> {
    return Array.from(this.specialists.values()).map((s) => ({
      name: s.name,
      description: s.description,
      allowedTargets: s.allowedTargets ? [...s.allowedTargets] : undefined
    }));
  }

  /**
   * Build a BaseTool that lets `fromAgentName` delegate a task to another registered specialist.
   */
  createHandoffTool(
    fromAgentName: string,
    state: {
      threadId: string;
      depth: number;
      visited: Set<string>;
      handoffs: HandoffRecord[];
      lastAgent: { name: string };
      callbacks: CallbackHandler[];
      signal?: AbortSignal;
    }
  ): BaseTool {
    const source = this.specialists.get(fromAgentName);
    const available = Array.from(this.specialists.values())
      .filter((s) => s.name !== fromAgentName)
      .filter((s) => !source?.allowedTargets || source.allowedTargets.includes(s.name))
      .map((s) => `${s.name}: ${s.description}`)
      .join("; ");

    const coordinator = this;

    class SpecialistHandoffTool extends BaseTool {
      readonly name = "handoff";
      readonly description =
        `Transfer a subtask to a specialist agent. Pass JSON {"target": "<specialist>", "task": "<task>", "context": "<optional>"}. Available specialists: ${available || "none"}`;

      async call(rawInput: string): Promise<{ output: string; success: boolean; error?: string }> {
        let target = "";
        let task = "";
        let context: string | undefined;

        try {
          const parsed = JSON.parse(rawInput) as Record<string, unknown>;
          target = typeof parsed["target"] === "string" ? parsed["target"].trim() : "";
          task = typeof parsed["task"] === "string" ? parsed["task"].trim() : "";
          context = typeof parsed["context"] === "string" ? parsed["context"] : undefined;
        } catch {
          return {
            output: "",
            success: false,
            error: 'Handoff input must be valid JSON with "target" and "task" fields.'
          };
        }

        if (!target || !task) {
          return {
            output: "",
            success: false,
            error: 'Handoff requires non-empty "target" and "task" fields.'
          };
        }

        const output = await coordinator.executeHandoff(
          fromAgentName,
          target,
          task,
          context,
          state
        );
        return { output, success: true };
      }
    }

    return new SpecialistHandoffTool();
  }

  async run(
    entryAgentName: string,
    input: string,
    options: HandoffRunOptions = {}
  ): Promise<HandoffRunResult> {
    const entry = this.specialists.get(entryAgentName);
    if (!entry) {
      throw new Error(`Unknown entry specialist "${entryAgentName}".`);
    }

    const threadId = options.threadId ?? `handoff-${uuidv4().slice(0, 8)}`;
    const handoffs: HandoffRecord[] = [];
    const lastAgent = { name: entryAgentName };
    const visited = new Set<string>([entryAgentName]);

    const output = await this.invokeSpecialist(
      entry,
      {
        fromAgent: "user",
        toAgent: entryAgentName,
        task: input,
        threadId,
        depth: 0,
        signal: options.signal
      },
      {
        threadId,
        depth: 0,
        visited,
        handoffs,
        lastAgent,
        callbacks: options.callbacks ?? [],
        signal: options.signal
      }
    );

    return {
      output,
      entryAgent: entryAgentName,
      finalAgent: lastAgent.name,
      threadId,
      handoffs
    };
  }

  private async executeHandoff(
    fromAgent: string,
    toAgent: string,
    task: string,
    context: string | undefined,
    state: {
      threadId: string;
      depth: number;
      visited: Set<string>;
      handoffs: HandoffRecord[];
      lastAgent: { name: string };
      callbacks: CallbackHandler[];
      signal?: AbortSignal;
    }
  ): Promise<string> {
    const source = this.specialists.get(fromAgent);
    const target = this.specialists.get(toAgent);

    if (!target) {
      throw new Error(`Cannot hand off to unknown specialist "${toAgent}".`);
    }
    if (source?.allowedTargets && !source.allowedTargets.includes(toAgent)) {
      throw new Error(
        `Specialist "${fromAgent}" is not permitted to hand off to "${toAgent}".`
      );
    }

    const nextDepth = state.depth + 1;
    if (nextDepth > this.maxHandoffDepth) {
      throw new Error(
        `Maximum handoff depth (${this.maxHandoffDepth}) exceeded transferring to "${toAgent}".`
      );
    }
    if (!this.allowCycles && state.visited.has(toAgent)) {
      throw new Error(
        `Handoff cycle detected: "${toAgent}" is already active in the current chain.`
      );
    }

    const handoffId = uuidv4();
    const startedAt = new Date().toISOString();
    const startMs = Date.now();

    await this.auditLogger?.record({
      id: handoffId,
      timestamp: startedAt,
      type: "agent.handoff.started",
      status: "info",
      actorId: this.actor?.id,
      resourceType: "agent",
      resourceId: toAgent,
      message: `Handoff from "${fromAgent}" to "${toAgent}" (depth ${nextDepth}).`,
      details: { fromAgent, toAgent, threadId: state.threadId, depth: nextDepth }
    });

    const nextVisited = new Set(state.visited);
    nextVisited.add(toAgent);

    try {
      state.lastAgent.name = toAgent;

      const output = await this.invokeSpecialist(
        target,
        {
          fromAgent,
          toAgent,
          task,
          context,
          threadId: state.threadId,
          depth: nextDepth,
          signal: state.signal
        },
        {
          ...state,
          depth: nextDepth,
          visited: nextVisited
        }
      );

      const record: HandoffRecord = {
        id: handoffId,
        fromAgent,
        toAgent,
        task,
        depth: nextDepth,
        startedAt,
        endedAt: new Date().toISOString(),
        durationMs: Date.now() - startMs,
        status: "success",
        outputPreview: output.slice(0, 200)
      };
      state.handoffs.push(record);
      await this.onHandoff?.(record);

      await this.auditLogger?.record({
        id: uuidv4(),
        timestamp: record.endedAt,
        type: "agent.handoff.completed",
        status: "success",
        actorId: this.actor?.id,
        resourceType: "agent",
        resourceId: toAgent,
        message: `Completed handoff from "${fromAgent}" to "${toAgent}".`,
        details: { handoffId, durationMs: record.durationMs, depth: nextDepth }
      });

      return output;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const record: HandoffRecord = {
        id: handoffId,
        fromAgent,
        toAgent,
        task,
        depth: nextDepth,
        startedAt,
        endedAt: new Date().toISOString(),
        durationMs: Date.now() - startMs,
        status: "error",
        error: message
      };
      state.handoffs.push(record);
      await this.onHandoff?.(record);

      await this.auditLogger?.record({
        id: uuidv4(),
        timestamp: record.endedAt,
        type: "agent.handoff.failed",
        status: "error",
        actorId: this.actor?.id,
        resourceType: "agent",
        resourceId: toAgent,
        message: `Handoff from "${fromAgent}" to "${toAgent}" failed: ${message}`,
        details: { handoffId, depth: nextDepth }
      });

      throw error;
    }
  }

  private async invokeSpecialist(
    specialist: SpecialistAgentDefinition,
    request: HandoffRequest,
    state: {
      threadId: string;
      depth: number;
      visited: Set<string>;
      handoffs: HandoffRecord[];
      lastAgent: { name: string };
      callbacks: CallbackHandler[];
      signal?: AbortSignal;
    }
  ): Promise<string> {
    if (specialist.handler) {
      const result = await specialist.handler(request);
      if (typeof result === "string") {
        return result;
      }
      const out = result["output"];
      return typeof out === "string" ? out : JSON.stringify(result);
    }

    const promptInput = request.context
      ? `${request.task}\n\nContext from ${request.fromAgent}:\n${request.context}`
      : request.task;

    if (specialist.executor) {
      const result = await specialist.executor.call(
        { input: promptInput, threadId: request.threadId },
        state.callbacks,
        { signal: request.signal }
      );
      return typeof result["output"] === "string" ? result["output"] : String(result["output"] ?? "");
    }

    if (specialist.agent) {
      const handoffTool = this.createHandoffTool(specialist.name, state);
      const agentWithHandoff = specialist.agent.withExtraTools([handoffTool]);

      const executor = new ToolCallingAgentExecutor(agentWithHandoff, {
        actor: this.actor,
        budgetManager: this.budgetManager,
        auditLogger: this.auditLogger,
        safetyPolicy: this.safetyPolicy,
        ...specialist.executorConfig,
        threadId: request.threadId
      });

      const result = await executor.call(
        { input: promptInput, threadId: request.threadId },
        state.callbacks,
        { signal: request.signal }
      );
      return typeof result["output"] === "string" ? result["output"] : String(result["output"] ?? "");
    }

    throw new Error(`Specialist "${specialist.name}" has no runnable implementation.`);
  }
}
