// ============================================================
// Fireworks++ — AgentExecutor
// Runs an agent in a Thought→Action→Observation loop until
// it reaches a final answer or exhausts the iteration budget.
// ============================================================

import { uuidv4 } from "../utils/uuid";
import type {
  AgentAction,
  AgentFinish,
  CallbackHandler,
  ChainValues,
  ExecutorOptions
} from "../schema/types";
import type { SafetyPolicy } from "../safety/policy";
import type { BaseTool } from "../tools/base";
import type { BaseAgent } from "./base";
import {
  checkSafetyText,
  extractInputText,
  SafetyGuardrailError,
  type AgentLoopHooks
} from "./hooks";

export interface AgentExecutorOptions extends ExecutorOptions {
  safetyPolicy?: SafetyPolicy;
  hooks?: AgentLoopHooks;
}

/**
 * AgentExecutor orchestrates an agent loop:
 *  1. Ask the agent to plan the next step.
 *  2. If the agent returns AgentFinish, stop and return the result.
 *  3. If the agent returns AgentAction, find + run the named tool, record the
 *     observation, then go back to step 1.
 *  4. Stop after maxIterations regardless.
 */
export class AgentExecutor {
  private toolMap: Map<string, BaseTool>;
  private maxIterations: number;
  private returnIntermediateSteps: boolean;
  private earlyStoppingMethod: "force" | "generate";
  private handleParsingErrors: boolean;
  private verbose: boolean;
  private safetyPolicy?: SafetyPolicy;
  private hooks?: AgentLoopHooks;

  constructor(
    private agent: BaseAgent,
    private tools: BaseTool[],
    private options: AgentExecutorOptions = {}
  ) {
    this.toolMap = new Map(tools.map((t) => [t.name, t]));
    this.maxIterations = options.maxIterations ?? 15;
    this.returnIntermediateSteps = options.returnIntermediateSteps ?? false;
    this.earlyStoppingMethod = options.earlyStoppingMethod ?? "force";
    this.handleParsingErrors = options.handleParsingErrors ?? true;
    this.verbose = options.verbose ?? false;
    this.safetyPolicy = options.safetyPolicy;
    this.hooks = options.hooks;
  }

  // ------------------------------------------------------------------ public

  /**
   * Run the agent loop with structured inputs.
   * Returns ChainValues that always include an "output" key.
   */
  async call(
    inputs: ChainValues,
    callbacks: CallbackHandler[] = []
  ): Promise<ChainValues> {
    const runId = uuidv4();
    const intermediateSteps: Array<[AgentAction, string]> = [];
    let effectiveInputs: ChainValues = { ...inputs };

    const inputText = extractInputText(effectiveInputs);
    const inputSafety = checkSafetyText(this.safetyPolicy, inputText, "input");
    if (!inputSafety.allowed) {
      throw new SafetyGuardrailError(inputSafety.reason, "input", inputSafety.flaggedPatterns);
    }
    if (this.hooks?.beforeInput) {
      const hookDecision = await this.hooks.beforeInput({
        input: inputText,
        inputs: effectiveInputs,
        runId
      });
      if (hookDecision?.allow === false) {
        throw new SafetyGuardrailError(
          hookDecision.reason ?? "Input blocked by beforeInput hook.",
          "input"
        );
      }
      if (hookDecision?.modified !== undefined) {
        effectiveInputs = { ...effectiveInputs, input: hookDecision.modified };
      }
    }

    if (this.verbose) {
      console.log(`[AgentExecutor] Starting run ${runId}`);
    }

    for (let iteration = 0; iteration < this.maxIterations; iteration++) {
      let stepResult: AgentAction | AgentFinish;

      try {
        stepResult = await this.agent.plan(intermediateSteps, effectiveInputs);
      } catch (planError) {
        if (this.handleParsingErrors) {
          const errMsg =
            planError instanceof Error ? planError.message : String(planError);
          if (this.verbose) {
            console.warn(`[AgentExecutor] Plan error (handled): ${errMsg}`);
          }
          // Inject the error as an observation so the agent can recover
          const dummyAction: AgentAction = {
            tool: "__parse_error__",
            toolInput: "",
            log: `Error parsing agent output: ${errMsg}`
          };
          intermediateSteps.push([dummyAction, `Parse error: ${errMsg}. Please correct your output format.`]);
          continue;
        }
        throw planError;
      }

      // ---- Agent chose to finish ----
      if (this.isAgentFinish(stepResult)) {
        const finish = await this.applyOutputGuardrails(stepResult as AgentFinish, runId);

        if (this.verbose) {
          console.log(`[AgentExecutor] Agent finished after ${iteration + 1} step(s).`);
        }

        for (const cb of callbacks) {
          await cb.onAgentFinish?.(finish, runId);
        }

        const result: ChainValues = { ...finish.returnValues };
        if (this.returnIntermediateSteps) {
          result["intermediateSteps"] = intermediateSteps;
        }
        return result;
      }

      // ---- Agent chose a tool action ----
      const action: AgentAction = { ...(stepResult as AgentAction) };

      if (this.verbose) {
        console.log(
          `[AgentExecutor] Step ${iteration + 1}: tool="${action.tool}" input="${action.toolInput.slice(0, 120)}"`
        );
      }

      const toolSafety = checkSafetyText(this.safetyPolicy, action.toolInput, "tool_input");
      if (!toolSafety.allowed) {
        intermediateSteps.push([
          action,
          `Tool "${action.tool}" blocked by safety guardrail: ${toolSafety.reason}`
        ]);
        continue;
      }
      if (this.hooks?.beforeToolCall) {
        const decision = await this.hooks.beforeToolCall({
          action,
          runId,
          iteration
        });
        if (decision?.allow === false) {
          intermediateSteps.push([
            action,
            `Tool "${action.tool}" blocked by hook: ${decision.reason ?? "denied"}`
          ]);
          continue;
        }
        if (decision?.modified !== undefined) {
          action.toolInput = decision.modified;
        }
      }

      for (const cb of callbacks) {
        await cb.onAgentAction?.(action, runId);
      }

      let observation = await this.runTool(action, callbacks, runId);
      if (this.hooks?.afterToolCall) {
        const afterDecision = await this.hooks.afterToolCall({
          action,
          observation,
          runId,
          iteration
        });
        if (afterDecision?.allow === false) {
          observation = `Tool "${action.tool}" output blocked by hook: ${afterDecision.reason ?? "denied"}`;
        } else if (afterDecision?.modified !== undefined) {
          observation = afterDecision.modified;
        }
      }
      intermediateSteps.push([action, observation]);
    }

    // ---- Max iterations reached ----
    if (this.verbose) {
      console.warn(`[AgentExecutor] Reached max iterations (${this.maxIterations}).`);
    }

    if (this.earlyStoppingMethod === "generate") {
      // Ask the agent for a final answer based on what it has so far
      try {
        const forcedFinish = await this.agent.plan(intermediateSteps, {
          ...effectiveInputs,
          __force_finish__: true
        });
        if (this.isAgentFinish(forcedFinish)) {
          const finish = await this.applyOutputGuardrails(forcedFinish as AgentFinish, runId);
          for (const cb of callbacks) {
            await cb.onAgentFinish?.(finish, runId);
          }
          const result: ChainValues = { ...finish.returnValues };
          if (this.returnIntermediateSteps) {
            result["intermediateSteps"] = intermediateSteps;
          }
          return result;
        }
      } catch {
        // Fall through to force-stop
      }
    }

    const forcedOutput =
      "Agent stopped due to reaching the maximum number of iterations.";
    const forcedFinish: AgentFinish = {
      returnValues: { output: forcedOutput },
      log: forcedOutput
    };
    for (const cb of callbacks) {
      await cb.onAgentFinish?.(forcedFinish, runId);
    }

    const result: ChainValues = { output: forcedOutput };
    if (this.returnIntermediateSteps) {
      result["intermediateSteps"] = intermediateSteps;
    }
    return result;
  }

  /**
   * Convenience method: pass a single string, get a string back.
   */
  async run(input: string, callbacks: CallbackHandler[] = []): Promise<string> {
    const result = await this.call({ input }, callbacks);
    const output = result["output"];
    return typeof output === "string" ? output : String(output ?? "");
  }

  // ------------------------------------------------------------------ private

  private isAgentFinish(step: AgentAction | AgentFinish): step is AgentFinish {
    return "returnValues" in step;
  }

  private async applyOutputGuardrails(finish: AgentFinish, runId: string): Promise<AgentFinish> {
    let output =
      typeof finish.returnValues["output"] === "string"
        ? finish.returnValues["output"]
        : String(finish.returnValues["output"] ?? "");

    const outputSafety = checkSafetyText(this.safetyPolicy, output, "output");
    if (!outputSafety.allowed) {
      throw new SafetyGuardrailError(outputSafety.reason, "output", outputSafety.flaggedPatterns);
    }

    if (this.hooks?.afterOutput) {
      const decision = await this.hooks.afterOutput({ output, runId });
      if (decision?.allow === false) {
        throw new SafetyGuardrailError(
          decision.reason ?? "Output blocked by afterOutput hook.",
          "output"
        );
      }
      if (decision?.modified !== undefined) {
        output = decision.modified;
      }
    }

    return {
      ...finish,
      returnValues: { ...finish.returnValues, output }
    };
  }

  /**
   * Execute the tool named in the action.  Returns the observation string.
   * Errors are caught and returned as observations so the agent can recover.
   */
  private async runTool(
    action: AgentAction,
    callbacks: CallbackHandler[],
    _runId: string
  ): Promise<string> {
    const tool = this.toolMap.get(action.tool);

    if (!tool) {
      const errorMsg = `Tool "${action.tool}" not found. Available tools: ${[...this.toolMap.keys()].join(", ")}`;
      if (this.verbose) {
        console.warn(`[AgentExecutor] ${errorMsg}`);
      }
      return errorMsg;
    }

    try {
      const output = await tool.run(action.toolInput, callbacks);
      return output;
    } catch (toolError) {
      const errMsg =
        toolError instanceof Error ? toolError.message : String(toolError);
      if (this.verbose) {
        console.warn(`[AgentExecutor] Tool "${action.tool}" errored: ${errMsg}`);
      }
      return `Tool error: ${errMsg}`;
    }
  }
}
