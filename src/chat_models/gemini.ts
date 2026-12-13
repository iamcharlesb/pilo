import { configuredModel } from "../config/models";
import { BaseChatModel, type BaseChatModelConfig } from "./base";
import type {
  FunctionDefinition,
  LLMResult,
  Message,
  RunOptions,
  StructuredOutputSchema,
  ToolCall,
  ToolCallOptions
} from "../schema/types";

export interface ChatGeminiConfig extends BaseChatModelConfig {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
}

interface GeminiPart {
  text?: string;
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response?: Record<string, unknown> };
}

function toGeminiRole(role: Message["role"]): "user" | "model" {
  return role === "ai" ? "model" : "user";
}

export class ChatGemini extends BaseChatModel {
  modelName: string;
  private apiKey: string;
  private baseUrl: string;

  constructor(config: ChatGeminiConfig = {}) {
    super(config);
    this.modelName = configuredModel(config.model, "GEMINI_MODEL");
    this.apiKey = config.apiKey ?? process.env.GEMINI_API_KEY ?? "";
    this.baseUrl = config.baseUrl ?? "https://generativelanguage.googleapis.com";

    if (!this.apiKey) {
      throw new Error(
        "Gemini API key is required. Pass apiKey in config or set GEMINI_API_KEY env var."
      );
    }
  }

  _modelType(): string {
    return "chat-gemini";
  }

  private endpoint(action: string): string {
    return `${this.baseUrl}/v1beta/models/${this.modelName}:${action}?key=${encodeURIComponent(this.apiKey)}`;
  }

  private formatMessages(messages: Message[]): {
    systemInstruction?: { parts: Array<{ text: string }> };
    contents: Array<{ role: "user" | "model"; parts: GeminiPart[] }>;
  } {
    const systemParts: Array<{ text: string }> = [];
    const contents: Array<{ role: "user" | "model"; parts: GeminiPart[] }> = [];
    const toolCallIdToName = new Map<string, string>();

    for (const message of messages) {
      if (message.role === "system") {
        if (message.content) systemParts.push({ text: message.content });
        continue;
      }

      if (message.role === "tool") {
        const resolvedName =
          message.name ??
          (message.toolCallId ? toolCallIdToName.get(message.toolCallId) : undefined) ??
          message.toolCallId ??
          "tool";
        contents.push({
          role: "user",
          parts: [
            {
              functionResponse: {
                name: resolvedName,
                response: {
                  output: message.content
                }
              }
            }
          ]
        });
        continue;
      }

      if (message.role === "ai" && message.toolCalls?.length) {
        contents.push({
          role: "model",
          parts: message.toolCalls.map((toolCall) => {
            if (toolCall.id) toolCallIdToName.set(toolCall.id, toolCall.name);
            let args: Record<string, unknown> = {};
            try {
              const parsed = JSON.parse(toolCall.arguments || "{}") as unknown;
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                args = parsed as Record<string, unknown>;
              }
            } catch {
              args = { raw: toolCall.arguments };
            }
            return {
              functionCall: {
                name: toolCall.name,
                args
              }
            };
          })
        });
        continue;
      }

      contents.push({
        role: toGeminiRole(message.role),
        parts: [{ text: message.content }]
      });
    }

    return {
      ...(systemParts.length > 0 ? { systemInstruction: { parts: systemParts } } : {}),
      contents
    };
  }

  private normalizeUsage(usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  }): { prompt_tokens: number; completion_tokens: number; total_tokens: number } | undefined {
    if (!usageMetadata) return undefined;
    const prompt = usageMetadata.promptTokenCount ?? 0;
    const completion = usageMetadata.candidatesTokenCount ?? 0;
    return {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: usageMetadata.totalTokenCount ?? prompt + completion
    };
  }

  private buildGenerationConfig(options?: RunOptions): Record<string, unknown> {
    return {
      temperature: options?.temperature ?? this.temperature,
      topP: options?.topP ?? this.topP,
      maxOutputTokens: options?.maxTokens ?? this.maxTokens,
      stopSequences: options?.stop ?? (this.stop.length > 0 ? this.stop : undefined)
    };
  }

  private parseCandidate(candidate: {
    content?: {
      parts?: GeminiPart[];
    };
  }): Message {
    const parts = candidate.content?.parts ?? [];
    const toolCalls: ToolCall[] = parts
      .filter((part) => part.functionCall)
      .map((part, index) => ({
        id: `gemini_call_${index}_${part.functionCall?.name ?? "tool"}`,
        type: "function",
        name: part.functionCall?.name ?? "",
        arguments: JSON.stringify(part.functionCall?.args ?? {})
      }));

    return {
      role: "ai",
      content: parts
        .map((part) => part.text ?? "")
        .filter(Boolean)
        .join(""),
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined
    };
  }

  async generate(messages: Message[][], options?: RunOptions): Promise<LLMResult> {
    const generations: LLMResult["generations"] = [];

    for (const messageBatch of messages) {
      const { systemInstruction, contents } = this.formatMessages(messageBatch);
      const controller = new AbortController();
      const onExternalAbort = () => controller.abort();
      options?.signal?.addEventListener("abort", onExternalAbort, { once: true });
      if (options?.signal?.aborted) controller.abort();
      const timeoutId = setTimeout(() => controller.abort(), options?.timeout ?? this.timeout);

      let response: Response;
      try {
        response = await fetch(this.endpoint("generateContent"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...(systemInstruction ? { systemInstruction } : {}),
            contents,
            generationConfig: this.buildGenerationConfig(options)
          }),
          signal: controller.signal
        });
      } finally {
        clearTimeout(timeoutId);
        options?.signal?.removeEventListener("abort", onExternalAbort);
      }

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Gemini API error ${response.status}: ${errorText}`);
      }

      const data = (await response.json()) as {
        candidates?: Array<{
          content?: { parts?: GeminiPart[] };
          finishReason?: string;
        }>;
        usageMetadata?: {
          promptTokenCount?: number;
          candidatesTokenCount?: number;
          totalTokenCount?: number;
        };
      };

      const message = this.parseCandidate(data.candidates?.[0] ?? {});
      const usage = this.normalizeUsage(data.usageMetadata);
      generations.push([
        {
          text: message.content,
          message,
          generationInfo: {
            finishReason: data.candidates?.[0]?.finishReason,
            ...(usage ? { usage } : {}),
            model: this.modelName
          }
        }
      ]);
    }

    return {
      generations,
      llmOutput: {
        usage: generations[0]?.[0]?.generationInfo?.usage,
        model: this.modelName
      }
    };
  }

  async callWithTools(
    messages: Message[],
    tools: FunctionDefinition[],
    options?: ToolCallOptions
  ): Promise<Message> {
    return this.runWithCallbacks(messages, options, async () => {
      const { systemInstruction, contents } = this.formatMessages(messages);
      const payload: Record<string, unknown> = {
        ...(systemInstruction ? { systemInstruction } : {}),
        contents,
        generationConfig: this.buildGenerationConfig(options),
        tools: [
          {
            functionDeclarations: tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters
            }))
          }
        ]
      };

      if (options?.toolChoice !== undefined) {
        if (options.toolChoice === "none") {
          payload["toolConfig"] = { functionCallingConfig: { mode: "NONE" } };
        } else if (options.toolChoice === "required") {
          payload["toolConfig"] = { functionCallingConfig: { mode: "ANY" } };
        } else if (options.toolChoice === "auto") {
          payload["toolConfig"] = { functionCallingConfig: { mode: "AUTO" } };
        } else if (typeof options.toolChoice === "object" && options.toolChoice.name) {
          payload["toolConfig"] = {
            functionCallingConfig: { mode: "ANY", allowedFunctionNames: [options.toolChoice.name] }
          };
        }
      }

      const controller = new AbortController();
      const onExternalAbort = () => controller.abort();
      options?.signal?.addEventListener("abort", onExternalAbort, { once: true });
      if (options?.signal?.aborted) controller.abort();
      const timeoutId = setTimeout(() => controller.abort(), options?.timeout ?? this.timeout);

      let response: Response;
      try {
        response = await fetch(this.endpoint("generateContent"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: controller.signal
        });
      } finally {
        clearTimeout(timeoutId);
        options?.signal?.removeEventListener("abort", onExternalAbort);
      }

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Gemini tool-calling error ${response.status}: ${errorText}`);
      }

      const data = (await response.json()) as {
        candidates?: Array<{
          content?: { parts?: GeminiPart[] };
        }>;
        usageMetadata?: {
          promptTokenCount?: number;
          candidatesTokenCount?: number;
          totalTokenCount?: number;
        };
      };

      const parsed = this.parseCandidate(data.candidates?.[0] ?? {});
      const usage = this.normalizeUsage(data.usageMetadata);
      return {
        ...parsed,
        metadata: {
          ...(parsed.metadata ?? {}),
          model: this.modelName,
          ...(usage ? { usage } : {})
        }
      };
    });
  }

  async generateStructured<T>(
    messages: Message[],
    schema: StructuredOutputSchema,
    options?: RunOptions
  ): Promise<T> {
    const { systemInstruction, contents } = this.formatMessages(messages);
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    options?.signal?.addEventListener("abort", onExternalAbort, { once: true });
    if (options?.signal?.aborted) controller.abort();
    const timeoutId = setTimeout(() => controller.abort(), options?.timeout ?? this.timeout);

    let response: Response;
    try {
      response = await fetch(this.endpoint("generateContent"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(systemInstruction ? { systemInstruction } : {}),
          contents,
          generationConfig: {
            ...this.buildGenerationConfig(options),
            responseMimeType: "application/json",
            responseSchema: schema.schema
          }
        }),
        signal: controller.signal
      });
    } finally {
      clearTimeout(timeoutId);
      options?.signal?.removeEventListener("abort", onExternalAbort);
    }

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Gemini structured-output error ${response.status}: ${errorText}`);
    }

    const data = (await response.json()) as {
      candidates?: Array<{
        content?: { parts?: GeminiPart[] };
      }>;
    };

    const text =
      data.candidates?.[0]?.content?.parts
        ?.map((part) => part.text ?? "")
        .filter(Boolean)
        .join("") ?? "";

    return this.parseJsonText<T>(text);
  }
}

