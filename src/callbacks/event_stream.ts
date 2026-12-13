import { redactSecrets, redactSecretValues } from "../security/redaction";
import type {
  AgentAction,
  AgentFinish,
  CallbackHandler,
  ChainValues,
  LLMResult
} from "../schema/types";
import { BaseCallbackHandler } from "./base";

export type AgentStreamEventType =
  | "llm_start"
  | "llm_token"
  | "llm_end"
  | "llm_error"
  | "tool_start"
  | "tool_end"
  | "tool_error"
  | "agent_action"
  | "agent_finish"
  | "handoff"
  | "approval_required"
  | "custom";

export interface AgentStreamEvent {
  type: AgentStreamEventType;
  runId: string;
  timestamp: string;
  data: Record<string, unknown>;
}

export type AgentStreamListener = (event: AgentStreamEvent) => void;

/**
 * AgentEventStream — subscribable, secret-redacted streaming event bus
 * implementing CallbackHandler + AsyncIterable for UIs and SSE/WebSocket bridges.
 */
export class AgentEventStream
  extends BaseCallbackHandler
  implements CallbackHandler, AsyncIterable<AgentStreamEvent>
{
  private listeners = new Set<AgentStreamListener>();
  private history: AgentStreamEvent[] = [];
  private closed = false;
  private waiters: Array<(result: IteratorResult<AgentStreamEvent>) => void> = [];
  private pendingQueue: AgentStreamEvent[] = [];

  subscribe(listener: AgentStreamListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(type: AgentStreamEventType, runId: string, data: Record<string, unknown> = {}): void {
    if (this.closed) return;
    const event: AgentStreamEvent = {
      type,
      runId,
      timestamp: new Date().toISOString(),
      data: redactSecretValues(data)
    };
    this.history.push(event);
    for (const listener of this.listeners) {
      listener(event);
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: event, done: false });
    } else {
      this.pendingQueue.push(event);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter?.({ value: undefined as unknown as AgentStreamEvent, done: true });
    }
  }

  getEvents(): AgentStreamEvent[] {
    return [...this.history];
  }

  [Symbol.asyncIterator](): AsyncIterator<AgentStreamEvent> {
    return {
      next: (): Promise<IteratorResult<AgentStreamEvent>> => {
        if (this.pendingQueue.length > 0) {
          const event = this.pendingQueue.shift()!;
          return Promise.resolve({ value: event, done: false });
        }
        if (this.closed) {
          return Promise.resolve({
            value: undefined as unknown as AgentStreamEvent,
            done: true
          });
        }
        return new Promise<IteratorResult<AgentStreamEvent>>((resolve) => {
          this.waiters.push(resolve);
        });
      }
    };
  }

  override async onLLMStart(llmName: string, prompts: string[], runId: string): Promise<void> {
    this.emit("llm_start", runId, { llmName, promptCount: prompts.length });
  }

  override async onLLMNewToken(token: string, runId: string): Promise<void> {
    this.emit("llm_token", runId, { token });
  }

  override async onLLMEnd(response: LLMResult, runId: string): Promise<void> {
    this.emit("llm_end", runId, {
      generations: response.generations.flat().length
    });
  }

  override async onLLMError(error: Error, runId: string): Promise<void> {
    this.emit("llm_error", runId, { error: redactSecrets(error.message) });
  }

  override async onToolStart(toolName: string, input: string, runId: string): Promise<void> {
    this.emit("tool_start", runId, { toolName, input });
  }

  override async onToolEnd(output: string, runId: string): Promise<void> {
    this.emit("tool_end", runId, { output });
  }

  override async onToolError(error: Error, runId: string): Promise<void> {
    this.emit("tool_error", runId, { error: redactSecrets(error.message) });
  }

  override async onAgentAction(action: AgentAction, runId: string): Promise<void> {
    this.emit("agent_action", runId, {
      tool: action.tool,
      toolInput: action.toolInput
    });
  }

  override async onAgentFinish(finish: AgentFinish, runId: string): Promise<void> {
    this.emit("agent_finish", runId, {
      returnValues: finish.returnValues as ChainValues
    });
  }
}
