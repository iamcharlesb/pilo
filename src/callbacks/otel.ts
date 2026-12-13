import { createHash } from "crypto";
import { redactSecrets } from "../security/redaction";
import type { TraceRun } from "./tracing";

export interface OtlpAttribute {
  key: string;
  value:
    | { stringValue: string }
    | { intValue: string }
    | { doubleValue: number }
    | { boolValue: boolean };
}

export interface OtlpSpanEvent {
  timeUnixNano: string;
  name: string;
  attributes: OtlpAttribute[];
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpAttribute[];
  events: OtlpSpanEvent[];
  status: {
    code: number;
    message?: string;
  };
}

export interface OtlpExportTracePayload {
  resourceSpans: Array<{
    resource: {
      attributes: OtlpAttribute[];
    };
    scopeSpans: Array<{
      scope: {
        name: string;
        version: string;
      };
      spans: OtlpSpan[];
    }>;
  }>;
}

export interface OtlpExportOptions {
  serviceName?: string;
  serviceVersion?: string;
  scopeName?: string;
  scopeVersion?: string;
  resourceAttributes?: Record<string, string | number | boolean>;
}

export interface OtlpHttpExporterConfig extends OtlpExportOptions {
  endpoint?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function deterministicHex(seed: string, byteLength: number): string {
  return createHash("sha256").update(seed).digest("hex").slice(0, byteLength * 2);
}

function toNanoString(ms: number): string {
  return `${Math.max(0, Math.trunc(ms))}000000`;
}

function toOtlpAttribute(key: string, value: unknown): OtlpAttribute | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "boolean") {
    return { key, value: { boolValue: value } };
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    if (Number.isInteger(value)) {
      return { key, value: { intValue: String(value) } };
    }
    return { key, value: { doubleValue: value } };
  }
  if (typeof value === "string") {
    return { key, value: { stringValue: redactSecrets(value) } };
  }
  return { key, value: { stringValue: redactSecrets(JSON.stringify(value)) } };
}

function findRootRunId(run: TraceRun, byId: Map<string, TraceRun>): string {
  let current: TraceRun | undefined = run;
  const seen = new Set<string>();
  while (current?.parentRunId && !seen.has(current.runId)) {
    seen.add(current.runId);
    const parent = byId.get(current.parentRunId);
    if (!parent) break;
    current = parent;
  }
  return current?.runId ?? run.runId;
}

/**
 * Convert TracingCallbackHandler runs into an OTLP/HTTP JSON ExportTraceServiceRequest.
 */
export function toOtlpTracesPayload(
  runs: TraceRun[],
  options: OtlpExportOptions = {}
): OtlpExportTracePayload {
  const byId = new Map(runs.map((run) => [run.runId, run]));

  const resourceAttrs: OtlpAttribute[] = [
    { key: "service.name", value: { stringValue: options.serviceName ?? "pilo-runtime" } },
    { key: "service.version", value: { stringValue: options.serviceVersion ?? "0.1.0" } }
  ];

  if (options.resourceAttributes) {
    for (const [k, v] of Object.entries(options.resourceAttributes)) {
      const attr = toOtlpAttribute(k, v);
      if (attr) resourceAttrs.push(attr);
    }
  }

  const spans: OtlpSpan[] = runs.map((run) => {
    const rootId = findRootRunId(run, byId);
    const traceId = deterministicHex(`trace:${rootId}`, 16);
    const spanId = deterministicHex(`span:${run.runId}`, 8);
    const parentSpanId = run.parentRunId
      ? deterministicHex(`span:${run.parentRunId}`, 8)
      : undefined;

    const attributes: OtlpAttribute[] = [
      { key: "pilo.run.kind", value: { stringValue: run.kind } },
      { key: "pilo.run.id", value: { stringValue: run.runId } },
      { key: "pilo.run.status", value: { stringValue: run.status } },
      { key: "gen_ai.usage.output_tokens", value: { intValue: String(run.tokenCount) } }
    ];

    if (run.durationMs !== undefined) {
      attributes.push({ key: "pilo.duration_ms", value: { intValue: String(Math.trunc(run.durationMs)) } });
    }
    if (run.error) {
      attributes.push({ key: "error.message", value: { stringValue: redactSecrets(run.error) } });
    }

    const events: OtlpSpanEvent[] = run.events.map((event) => {
      const eventAttrs: OtlpAttribute[] = [];
      for (const [k, v] of Object.entries(event.data)) {
        const attr = toOtlpAttribute(k, v);
        if (attr) eventAttrs.push(attr);
      }
      return {
        timeUnixNano: toNanoString(event.timestamp),
        name: event.type,
        attributes: eventAttrs
      };
    });

    const statusCode = run.status === "error" ? 2 : run.status === "success" ? 1 : 0;

    return {
      traceId,
      spanId,
      ...(parentSpanId ? { parentSpanId } : {}),
      name: `${run.kind}:${run.name}`,
      kind: 1, // SPAN_KIND_INTERNAL
      startTimeUnixNano: toNanoString(run.startedAt),
      endTimeUnixNano: toNanoString(run.endedAt ?? Date.now()),
      attributes,
      events,
      status: {
        code: statusCode,
        ...(run.error ? { message: redactSecrets(run.error) } : {})
      }
    };
  });

  return {
    resourceSpans: [
      {
        resource: { attributes: resourceAttrs },
        scopeSpans: [
          {
            scope: {
              name: options.scopeName ?? "pilo-runtime",
              version: options.scopeVersion ?? "0.1.0"
            },
            spans
          }
        ]
      }
    ]
  };
}

export function resolveOtlpTracesEndpoint(explicit?: string): string {
  if (explicit && explicit.trim()) {
    return explicit.trim();
  }
  const direct = process.env["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"];
  if (direct && direct.trim()) {
    return direct.trim();
  }
  const base = process.env["OTEL_EXPORTER_OTLP_ENDPOINT"];
  if (base && base.trim()) {
    return `${base.trim().replace(/\/+$/, "")}/v1/traces`;
  }
  return "http://127.0.0.1:4318/v1/traces";
}

/**
 * OtlpHttpTraceExporter — zero-dependency OTLP/HTTP JSON trace exporter
 * compatible with OpenTelemetry Collector, Jaeger, Grafana Tempo, Langfuse, and Datadog.
 */
export class OtlpHttpTraceExporter {
  private readonly endpoint: string;
  private readonly headers: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly options: OtlpExportOptions;

  constructor(config: OtlpHttpExporterConfig = {}) {
    this.endpoint = resolveOtlpTracesEndpoint(config.endpoint);
    this.headers = { ...(config.headers ?? {}) };
    this.timeoutMs = config.timeoutMs ?? 10_000;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.options = {
      serviceName: config.serviceName,
      serviceVersion: config.serviceVersion,
      scopeName: config.scopeName,
      scopeVersion: config.scopeVersion,
      resourceAttributes: config.resourceAttributes
    };
  }

  buildPayload(runs: TraceRun[]): OtlpExportTracePayload {
    return toOtlpTracesPayload(runs, this.options);
  }

  async export(runs: TraceRun[]): Promise<{ exportedSpans: number; status: number }> {
    const payload = this.buildPayload(runs);
    const spanCount = payload.resourceSpans[0]?.scopeSpans[0]?.spans.length ?? 0;
    if (spanCount === 0) {
      return { exportedSpans: 0, status: 200 };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...this.headers
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new Error(
          `OTLP trace export failed (${response.status}): ${body.slice(0, 200)}`
        );
      }

      return { exportedSpans: spanCount, status: response.status };
    } finally {
      clearTimeout(timer);
    }
  }
}
