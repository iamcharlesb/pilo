# Pilo Node.js Runtime Roadmap

Pure Node.js / TypeScript agent runtime, Agent Gateway, and specialist bot framework (retired legacy `fireworks-plus-plus` branding, Python package, and `@openai/agents` SDK dependency). This backlog tracks what exists in `src/` and `node/browser_agent/src/`.

## Phase 0 — Make it a real package (blocks everything else)

- [ ] Publish `fireworks-plus-plus` (private npm / GitHub Packages) and pin versions.
      `package.json` is still `0.1.0`, unpublished, no `repository` pointing at a real remote.
- [ ] Add CI: build + typecheck + tests on every PR.
      **Confirmed gap** — no `.github/workflows/` directory exists at all.
- [ ] Split the monolith smoke test into unit + integration suites; set a coverage floor.
      **Confirmed gap** — `test/` contains exactly one file, `smoke.test.cjs`, run via
      `npm test` → `node --test test/**/*.test.cjs`.
- [ ] Freeze a v0.2 stable surface: `createAgent()` (see `src/simple`), tool calling,
      providers, checkpoints — document "don't break."
- [ ] Add CHANGELOG + semver policy so apps can upgrade safely.
      **Confirmed gap** — no `CHANGELOG.md` in the repo.

## Phase 1 — Close OpenAI Agents SDK parity gaps

- [x] **Multi-agent handoffs** — first-class `HandoffCoordinator` + specialist routing (`src/agents/handoff.ts`) with bounded depth, cycle detection, allowlisted targets, and audit trails.
- [x] **Sessions / durable memory (SQLite)** — `SqliteCheckpointStore`, `SqliteWorkflowCheckpointStore`, and `SqliteAuditLogger` (`src/storage/sqlite.ts`) backed by Node's built-in `node:sqlite` (WAL mode) with strict `tenantId` isolation. External Postgres/Redis adapters remain optional future work.
- [x] **Guardrails & lifecycle hooks as agent-loop-native primitives** — `SafetyPolicy` + `AgentLoopHooks` (`beforeInput`, `beforeToolCall`, `afterToolCall`, `afterOutput`) wired directly into `ToolCallingAgentExecutor` and `AgentExecutor`, plus OS-enforced `SandboxedCommandRunner` (`src/safety/sandbox.ts`, macOS Seatbelt + Linux `bwrap`).
- [x] **Hosted-quality tracing (OTLP/HTTP export)** — zero-dependency `OtlpHttpTraceExporter` and `TracingCallbackHandler.exportOtlp()` (`src/callbacks/otel.ts`) exporting standard OTLP/HTTP JSON spans to Collector/Langfuse/Datadog/Grafana Tempo.
- [x] **Streaming events API** — `AgentEventStream` (`src/callbacks/event_stream.ts`) providing both `.subscribe()` and `AsyncIterable<AgentStreamEvent>` with secret redaction.
- [ ] **Structured outputs parity across providers.**
      **Mostly done** — `src/chat_models/anthropic.ts`, `openai.ts`, `gemini.ts`, and
      `ollama.ts` all implement real structured-output paths (Anthropic via forced tool
      call, OpenAI via `response_format: json_schema`, Gemini via its schema field,
      Ollama via JSON Schema `format` along with native `callWithTools` support). The
      remaining gap is `perplexity.ts` plus cross-provider compatibility tests in CI.
- [x] **Native Agent Gateway & Ollama agent/LLM support (`src/gateway/`, `fireworks-plus-plus/gateway`).**
      Implemented in-repo without external gateway binaries:
      - **MCP federation & multiplexing** (`POST /mcp`, `HttpMCPTransport`) with
        backend namespacing and RBAC-filtered tool/resource/prompt discovery.
      - **A2A (Agent-to-Agent) discovery & task routing** (`/.well-known/agent.json`,
        `/a2a/agents`, `/a2a/tasks`, `/a2a/rpc`) for local and remote agents.
      - **Unified LLM routing** (`/v1/models`, `/v1/chat/completions`, `/v1/completions`)
        with model aliases, automatic failover chains (e.g., cloud → local Ollama), and
        token usage accounting.
      - **Zero-trust security & observability**: `ApiKeyAuthenticator`,
        `CompositeAuthenticator` (JWT + API keys), `RBACAuthorizer`, `PolicyEngine`,
        pattern guardrails, `SlidingWindowRateLimiter`, token/call budgets, redacted
        audit logging, trace IDs, and live `/metrics`.
      - **First-class Ollama support**: `ChatOllama` native tool calling & structured
        outputs, `OllamaLLM` usage/discovery, `gateway.registerOllamaLLM()`,
        `gateway.registerOllamaAgent()` (with optional gateway MCP tool mounting), and
        declarative `createGatewayFromConfig()`.
      - *Remaining gateway follow-ups*: streaming SSE pass-through on `/v1/chat/completions`.
- [x] **Measured eval harness** — `runEvaluationSuite()` (`src/evaluations/suite.ts`) with per-case error isolation, latency percentiles (`p50`/`p95`), and CI quality-gate thresholds (`minPassRate`, `minAverageScore`, `maxP95DurationMs`), exercised in `npm test` / CI. Product-specific golden datasets live in each downstream app.

## Phase 2 — Product adapters (this is the real "one to all")

Your apps don't need a better ReAct loop first — they need a shared bus.

- [ ] `@magic/agent-core` (thin layer on Fireworks++) with tenant/auth context, cost +
      audit hooks, tool registry interface.
      Note: `src/governance/{budget,rbac,audit}.ts` already provide generic
      `BudgetManager`, `RBACAuthorizer`, and audit logging primitives that
      `@magic/agent-core` should wrap rather than reinvent — see Phase 4.
- [ ] VAPI adapter — map VAPI webhook tool calls ↔ Fireworks++ tools; assistant sync out
      of band.
- [ ] LLM tool-calling adapter — replace SuperBuilder's hand-rolled 6-round loop.
      (Claim about SuperBuilder's loop is unverified from this repo — SuperBuilder lives
      outside `agentfireworks`. Confirm shape before committing to adapter design.)
- [ ] Domain tool packs (shareable packages): restaurant/POS/save_order,
      appointments/calendar, CRM/campaigns/outbound, website builder mutations.
- [ ] Instruction pipeline — custom instructions + system template combine/extract
      (MagicDial's model).
- [ ] Queue adapters — QStash / RabbitMQ job runners for long workflows (AI SDR
      provisioning).

## Phase 3 — Adopt per app (don't big-bang)

1. SuperBuilder first — platform assistant router/specialists → Fireworks++ (highest
   fit, no VAPI dependency).
2. MagicDial Ask AI / AI SDR chat — second (orchestration + tools).
3. MagicUI retention / smart-alerts — third (simpler agents).
4. Leave live VAPI voice runtime on VAPI; only put tool execution + instruction gen +
   internal agents on Fireworks++.

## Phase 4 — Ops so self-owned doesn't become a liability

- [ ] Persist checkpoints/audit to S3/Postgres (not `.fireworks-plus-plus/` on disk in
      prod). **Confirmed gap**, see Phase 1 sessions/memory note.
- [ ] Wire budget + RBAC to your real user roles (`SUPER_ADMIN` / `ADMIN` / `CUSTOMER`).
      **Frameworks already exist** — `src/governance/rbac.ts` (`RBACAuthorizer`) and
      `budget.ts` (`BudgetManager`) are generic, working implementations with role/permission
      matching and scoped budget consumption already wired to callbacks
      (`governance/handlers.ts`). The work is *configuring* them with the real role enum
      and limits, not building RBAC/budget primitives from scratch.
- [ ] Human-approval gates for destructive tools (builder publish, phone provisioning,
      SSH, etc.). **Confirmed gap** — no approval/HITL mechanism exists anywhere in
      `src/governance` or `src/agents`.
- [ ] On-call runbook: how to debug a stuck run, replay from checkpoint, read audit
      trail.
- [ ] Compatibility tests: each provider's tool-calling against a fixed tool suite.
      **Confirmed gap** — folds in the Ollama/Perplexity structured-output gap above;
      one suite should cover both.

## Suggested order (next 4–6 weeks)

| Week | Focus |
| --- | --- |
| 1 | Publish + CI + stable `createAgent` API |
| 2 | Multi-agent handoffs + session memory backend |
| 3 | `@magic/agent-core` + SuperBuilder migration |
| 4 | VAPI tool adapter + one MagicDial internal agent |
| 5–6 | Tracing export/evals-in-CI + domain tool packs |

## Explicit non-goals (keep ownership focused)

- Don't replace VAPI for phone/voice.
- Don't rebuild LangChain-compatible APIs.
- Don't chase every provider — OpenAI + Anthropic + one local (Ollama) is enough.

Self-owned only pays off if Phase 0 + SuperBuilder adoption land first; otherwise
you're maintaining a framework nobody uses.
