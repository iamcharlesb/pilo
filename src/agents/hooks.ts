import type { AgentAction, ChainValues } from "../schema/types";
import type { SafetyPolicy } from "../safety/policy";

export interface HookDecision {
  /** Set to false to block the input, tool call, or output. Defaults to true. */
  allow?: boolean;
  /** Human-readable reason when blocking. */
  reason?: string;
  /** Optional replacement text (e.g., redacted/sanitized input, toolInput, observation, or output). */
  modified?: string;
}

export interface BeforeInputHookContext {
  input: string;
  inputs: ChainValues;
  runId: string;
  threadId?: string;
}

export interface BeforeToolCallHookContext {
  action: AgentAction;
  runId: string;
  threadId?: string;
  iteration: number;
}

export interface AfterToolCallHookContext {
  action: AgentAction;
  observation: string;
  runId: string;
  threadId?: string;
  iteration: number;
}

export interface AfterOutputHookContext {
  output: string;
  runId: string;
  threadId?: string;
}

/**
 * AgentLoopHooks — native lifecycle hooks executed inside AgentExecutor
 * and ToolCallingAgentExecutor for guardrails, redaction, and policy checks.
 */
export interface AgentLoopHooks {
  beforeInput?: (
    context: BeforeInputHookContext
  ) => Promise<HookDecision | void> | HookDecision | void;
  beforeToolCall?: (
    context: BeforeToolCallHookContext
  ) => Promise<HookDecision | void> | HookDecision | void;
  afterToolCall?: (
    context: AfterToolCallHookContext
  ) => Promise<HookDecision | void> | HookDecision | void;
  afterOutput?: (
    context: AfterOutputHookContext
  ) => Promise<HookDecision | void> | HookDecision | void;
}

export type GuardrailStage = "input" | "tool_input" | "tool_output" | "output";

export class SafetyGuardrailError extends Error {
  readonly stage: GuardrailStage;
  readonly flaggedPatterns?: string[];

  constructor(message: string, stage: GuardrailStage, flaggedPatterns?: string[]) {
    super(message);
    this.name = "SafetyGuardrailError";
    this.stage = stage;
    this.flaggedPatterns = flaggedPatterns;
  }
}

export function extractInputText(inputs: ChainValues): string {
  const direct = inputs["input"];
  if (typeof direct === "string") {
    return direct;
  }
  if (typeof inputs["question"] === "string") {
    return inputs["question"];
  }
  return Object.values(inputs)
    .filter((value): value is string => typeof value === "string")
    .join("\n");
}

export function checkSafetyText(
  policy: SafetyPolicy | undefined,
  text: string,
  stage: GuardrailStage
): { allowed: true } | { allowed: false; reason: string; flaggedPatterns?: string[] } {
  if (!policy || !text) {
    return { allowed: true };
  }
  const result = policy.check(text);
  if (result.allowed) {
    return { allowed: true };
  }
  return {
    allowed: false,
    reason: result.reason ?? `Blocked by safety guardrail during ${stage}.`,
    flaggedPatterns: result.flaggedPatterns
  };
}
