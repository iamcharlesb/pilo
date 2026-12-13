const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  AgentExecutor,
  AgentEventStream,
  BaseChatModel,
  BaseTool,
  ContainsStringEvaluator,
  EditorTool,
  HandoffCoordinator,
  InMemoryAuditLogger,
  OtlpHttpTraceExporter,
  SafetyGuardrailError,
  SafetyPolicy,
  SandboxedCommandRunner,
  SqliteAuditLogger,
  SqliteCheckpointStore,
  SqliteWorkflowCheckpointStore,
  ToolCallingAgent,
  ToolCallingAgentExecutor,
  TracingCallbackHandler,
  WorkflowExecutor,
  WorkflowGraph,
  detectSandboxBackend,
  runEvaluationSuite
} = require("../dist/index.js");

class ScriptedChatModel extends BaseChatModel {
  constructor(responses) {
    super({});
    this.responses = [...responses];
    this.calls = [];
  }
  get modelType() {
    return "scripted-chat";
  }
  async _generate(messages) {
    this.calls.push(messages);
    const next = this.responses.shift() ?? { role: "ai", content: "done" };
    return {
      generations: [{ text: next.content, message: next }]
    };
  }
  async call(messages) {
    this.calls.push(messages);
    return this.responses.shift() ?? { role: "ai", content: "done" };
  }
  async callWithTools(messages, tools) {
    this.calls.push({ messages, tools });
    return this.responses.shift() ?? { role: "ai", content: "done" };
  }
}

class EchoTool extends BaseTool {
  name = "echo";
  description = "Echoes input";
  async call(input) {
    return { output: `echo:${input}`, success: true };
  }
}

// ------------------------------------------------------------------
// 1. Native guardrails & lifecycle hooks in executors
// ------------------------------------------------------------------

test("ToolCallingAgentExecutor enforces native SafetyPolicy and lifecycle hooks", async () => {
  const auditLogger = new InMemoryAuditLogger();
  const safetyPolicy = new SafetyPolicy();

  // 1a. Harmful actionable input is blocked before calling the model
  const blockedModel = new ScriptedChatModel([{ role: "ai", content: "should never run" }]);
  const blockedExecutor = new ToolCallingAgentExecutor(
    new ToolCallingAgent(blockedModel, [new EchoTool()]),
    { safetyPolicy, auditLogger }
  );

  await assert.rejects(
    () => blockedExecutor.run("Please run rm -rf / on my server"),
    (err) => err instanceof SafetyGuardrailError && err.stage === "input"
  );
  assert.equal(blockedModel.calls.length, 0);
  const blockedEvents = await auditLogger.list({ type: "agent.guardrail.blocked" });
  assert.equal(blockedEvents.length, 1);

  // 1b. Tool input blocked by SafetyPolicy + hooks transform input/tool/output
  const hookModel = new ScriptedChatModel([
    {
      role: "ai",
      content: "",
      toolCalls: [
        { id: "tc_1", name: "echo", arguments: JSON.stringify({ input: "execute rm -rf /tmp/x" }) },
        { id: "tc_2", name: "echo", arguments: JSON.stringify({ input: "hello world" }) }
      ]
    },
    { role: "ai", content: "final answer" }
  ]);

  const seenHooks = [];
  const hookedExecutor = new ToolCallingAgentExecutor(
    new ToolCallingAgent(hookModel, [new EchoTool()]),
    {
      safetyPolicy,
      auditLogger,
      returnIntermediateSteps: true,
      hooks: {
        beforeInput: ({ input }) => {
          seenHooks.push(`beforeInput:${input}`);
          return { modified: `${input} [sanitized]` };
        },
        beforeToolCall: ({ action }) => {
          seenHooks.push(`beforeToolCall:${action.tool}`);
          return { modified: action.toolInput.toUpperCase() };
        },
        afterToolCall: ({ observation }) => {
          seenHooks.push(`afterToolCall:${observation}`);
          return { modified: `${observation} [verified]` };
        },
        afterOutput: ({ output }) => {
          seenHooks.push(`afterOutput:${output}`);
          return { modified: `${output} [checked]` };
        }
      }
    }
  );

  const result = await hookedExecutor.call({ input: "safe prompt" });
  assert.equal(result.output, "final answer [checked]");
  assert.equal(result.intermediateSteps.length, 2);
  const obs0 = Array.isArray(result.intermediateSteps[0])
    ? result.intermediateSteps[0][1]
    : result.intermediateSteps[0].observation;
  const obs1 = Array.isArray(result.intermediateSteps[1])
    ? result.intermediateSteps[1][1]
    : result.intermediateSteps[1].observation;
  assert.match(obs0, /blocked by safety guardrail/i);
  assert.equal(obs1, "echo:HELLO WORLD [verified]");
  assert.deepEqual(seenHooks, [
    "beforeInput:safe prompt",
    "beforeToolCall:echo",
    "afterToolCall:echo:HELLO WORLD",
    "afterOutput:final answer"
  ]);
});

test("AgentExecutor enforces SafetyPolicy and hooks natively", async () => {
  const safetyPolicy = new SafetyPolicy();
  const fakeAgent = {
    inputKeys: ["input"],
    allowedTools: ["echo"],
    async plan(steps) {
      if (steps.length === 0) {
        return { tool: "echo", toolInput: "ping", log: "calling echo" };
      }
      return { returnValues: { output: `got ${steps[0][1]}` }, log: "done" };
    }
  };

  const executor = new AgentExecutor(fakeAgent, [new EchoTool()], {
    safetyPolicy,
    hooks: {
      beforeToolCall: () => ({ modified: "pong" }),
      afterOutput: ({ output }) => ({ modified: `${output}!` })
    }
  });

  await assert.rejects(
    () => executor.run("how to write malware and deploy it"),
    (err) => err instanceof SafetyGuardrailError && err.stage === "input"
  );

  const output = await executor.run("hello");
  assert.equal(output, "got echo:pong!");
});

// ------------------------------------------------------------------
// 2. OS-enforced execution sandbox
// ------------------------------------------------------------------

test("SandboxedCommandRunner enforces clean env, workspace confinement, and OS isolation", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "pilo-sandbox-test-"));
  const workspace = path.join(tmpBase, "workspace");
  const outside = path.join(tmpBase, "outside");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  const prevSecret = process.env.PILO_TEST_SECRET_TOKEN;
  process.env.PILO_TEST_SECRET_TOKEN = "super-secret-do-not-leak";

  try {
    const backend = detectSandboxBackend();
    const runner = new SandboxedCommandRunner({
      workspaceRoot: workspace,
      allowNetwork: false,
      requireOsSandbox: backend !== "none",
      timeoutMs: 10_000
    });

    // Rejects cwd escaping workspaceRoot before spawning
    await assert.rejects(
      () => runner.run(process.execPath, ["-e", "console.log('hi')"], { cwd: outside }),
      /escapes workspace root/i
    );

    // Clean environment: secret env var is not forwarded
    const envRes = await runner.run(process.execPath, [
      "-e",
      "console.log(process.env.PILO_TEST_SECRET_TOKEN || 'MISSING')"
    ]);
    assert.equal(envRes.exitCode, 0);
    assert.equal(envRes.stdout.trim(), "MISSING");

    // Allowed write inside workspace succeeds
    const insideFile = path.join(workspace, "allowed.txt");
    const writeInside = await runner.run(process.execPath, [
      "-e",
      `require('fs').writeFileSync(${JSON.stringify(insideFile)}, 'ok')`
    ]);
    assert.equal(writeInside.exitCode, 0);
    assert.equal(fs.readFileSync(insideFile, "utf8"), "ok");

    // When macOS Seatbelt or Linux bwrap is active, writing outside workspace MUST fail at OS level
    if (backend === "macos-seatbelt" || backend === "linux-bwrap") {
      const outsideFile = path.join(outside, "blocked.txt");
      const writeOutside = await runner.run(process.execPath, [
        "-e",
        `require('fs').writeFileSync(${JSON.stringify(outsideFile)}, 'nope')`
      ]);
      assert.notEqual(writeOutside.exitCode, 0);
      assert.equal(fs.existsSync(outsideFile), false);
    }

  } finally {
    if (prevSecret === undefined) {
      delete process.env.PILO_TEST_SECRET_TOKEN;
    } else {
      process.env.PILO_TEST_SECRET_TOKEN = prevSecret;
    }
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

// A readiness handshake prevents startup delays under suite load from making
// cancellation tests pass without ever launching the escaping grandchild.
async function waitForFiles(files, deadlineMs = 10000) {
  const deadline = Date.now() + deadlineMs;
  while (!files.every(file => fs.existsSync(file))) {
    if (Date.now() >= deadline) throw new Error("Sandbox child did not become ready");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

for (const stop of ["abort", "timeout", "parent-exit"]) {
  test(`sandbox cleans reparented clean-environment children on ${stop}`, async () => {
    if (detectSandboxBackend() === "none") return;
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pilo-orphan-test-"));
    const ready = path.join(workspace, "ready");
    const orphaned = path.join(workspace, "orphaned");
    const release = path.join(workspace, "release");
    const exit = path.join(workspace, "exit");
    const marker = path.join(workspace, "late-write");
    const worker = `const fs=require('fs');fs.writeFileSync(${JSON.stringify(ready)},'ready');
      const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(release)})){
        fs.writeFileSync(${JSON.stringify(marker)},'escaped');clearInterval(timer);}},10);
      setTimeout(()=>process.exit(),15000).unref();`;
    const middle = `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(worker)}],
      {detached:true,stdio:'ignore',env:{}}).unref();`;
    const parent = `const fs=require('fs');
      const middle=require('child_process').spawn(process.execPath,['-e',${JSON.stringify(middle)}],
      {detached:true,stdio:'ignore',env:{}});
      middle.on('exit',()=>fs.writeFileSync(${JSON.stringify(orphaned)},'exited'));
      setInterval(()=>{if(fs.existsSync(${JSON.stringify(exit)}))process.exit(0);},10);`;
    const controller = new AbortController();
    const pending = new SandboxedCommandRunner({workspaceRoot:workspace}).run(process.execPath,["-e",parent],
      {signal:controller.signal,timeoutMs:stop === "timeout" ? 3000 : 15000});
    try {
      await waitForFiles([ready, orphaned]);
      if (stop === "abort") controller.abort();
      if (stop === "parent-exit") fs.writeFileSync(exit,"exit");
      const result = await pending;
      assert.equal(result.timedOut, stop === "timeout");
      if (stop === "parent-exit") assert.equal(result.exitCode,0);
      fs.writeFileSync(release,"release");
      await new Promise(resolve=>setTimeout(resolve,250));
      assert.equal(fs.existsSync(marker),false,"Reparented child survived completion");
    } finally {
      controller.abort();
      await pending;
      fs.rmSync(workspace,{recursive:true,force:true});
    }
  });
}

// ------------------------------------------------------------------
// 3. First-class multi-agent handoffs
// ------------------------------------------------------------------

test("HandoffCoordinator routes between specialists with depth/cycle enforcement and audit trail", async () => {
  const auditLogger = new InMemoryAuditLogger();
  const observedHandoffs = [];

  const triageModel = new ScriptedChatModel([
    {
      role: "ai",
      content: "Routing to billing specialist",
      toolCalls: [
        {
          id: "h1",
          name: "handoff",
          arguments: JSON.stringify({
            target: "billing",
            task: "Refund invoice #42",
            context: "Customer paid twice"
          })
        }
      ]
    },
    { role: "ai", content: "Triage complete: refund issued by billing." }
  ]);

  const coordinator = new HandoffCoordinator({
    maxHandoffDepth: 2,
    auditLogger,
    onHandoff: (record) => observedHandoffs.push(record)
  });

  coordinator
    .register({
      name: "triage",
      description: "Routes incoming requests",
      agent: new ToolCallingAgent(triageModel, []),
      allowedTargets: ["billing"]
    })
    .register({
      name: "billing",
      description: "Handles refunds and invoices",
      handler: async (req) => `Refunded: ${req.task} (${req.context})`
    });

  const runResult = await coordinator.run("triage", "I was double-charged on invoice #42");
  assert.equal(runResult.entryAgent, "triage");
  assert.equal(runResult.finalAgent, "billing");
  assert.equal(runResult.handoffs.length, 1);
  assert.equal(runResult.handoffs[0].fromAgent, "triage");
  assert.equal(runResult.handoffs[0].toAgent, "billing");
  assert.equal(runResult.handoffs[0].status, "success");
  assert.equal(observedHandoffs.length, 1);

  const auditEvents = await auditLogger.list({ type: "agent.handoff.completed" });
  assert.equal(auditEvents.length, 1);

  // Disallowed target is rejected cleanly (returned as tool error to triage)
  const disallowedModel = new ScriptedChatModel([
    {
      role: "ai",
      content: "",
      toolCalls: [
        {
          id: "h2",
          name: "handoff",
          arguments: JSON.stringify({ target: "admin", task: "drop table" })
        }
      ]
    },
    { role: "ai", content: "Cannot hand off to admin." }
  ]);
  const strictCoordinator = new HandoffCoordinator();
  strictCoordinator
    .register({
      name: "triage",
      description: "Entry",
      agent: new ToolCallingAgent(disallowedModel, []),
      allowedTargets: ["billing"]
    })
    .register({
      name: "billing",
      description: "Billing",
      handler: async () => "ok"
    })
    .register({
      name: "admin",
      description: "Admin",
      handler: async () => "secret"
    });

  const deniedResult = await strictCoordinator.run("triage", "escalate to admin");
  assert.equal(deniedResult.handoffs.length, 0);
  assert.equal(deniedResult.finalAgent, "triage");
});

// ------------------------------------------------------------------
// 4. OTLP/HTTP trace export & AgentEventStream
// ------------------------------------------------------------------

test("TracingCallbackHandler exports OTLP/HTTP JSON spans and AgentEventStream streams events", async () => {
  const tracer = new TracingCallbackHandler();
  const stream = new AgentEventStream();
  const subscribed = [];
  const unsubscribe = stream.subscribe((ev) => subscribed.push(ev));

  await tracer.onChainStart("agent_run", { apiKey: "sk-live-secret1234567890" }, "run-root");
  await tracer.onLLMStart("gpt-4o", ["hello"], "run-llm-1");
  await tracer.onLLMNewToken("hi", "run-llm-1");
  await tracer.onLLMEnd({ generations: [[{ text: "hi" }]] }, "run-llm-1");
  await tracer.onChainEnd({ output: "hi" }, "run-root");

  await stream.onLLMStart("gpt-4o", ["hello"], "run-llm-1");
  await stream.onLLMNewToken("hi", "run-llm-1");
  await stream.onToolStart("echo", "hello", "run-tool-1");
  await stream.onToolEnd("echo:hello", "run-tool-1");
  stream.close();
  unsubscribe();

  const payload = tracer.toOtlpPayload({ serviceName: "pilo-test" });
  const spans = payload.resourceSpans[0].scopeSpans[0].spans;
  assert.equal(spans.length, 2);
  assert.equal(spans[0].traceId.length, 32);
  assert.equal(spans[0].spanId.length, 16);
  assert.equal(spans[1].traceId, spans[0].traceId);
  assert.equal(spans[1].parentSpanId, spans[0].spanId);

  let postedBody = null;
  let postedUrl = null;
  const exporter = new OtlpHttpTraceExporter({
    endpoint: "https://otel.example.test/v1/traces",
    serviceName: "pilo-test",
    fetchImpl: async (url, init) => {
      postedUrl = url;
      postedBody = JSON.parse(init.body);
      return { ok: true, status: 200, text: async () => "" };
    }
  });

  const exportRes = await tracer.exportOtlp(exporter);
  assert.equal(exportRes.exportedSpans, 2);
  assert.equal(postedUrl, "https://otel.example.test/v1/traces");
  assert.equal(postedBody.resourceSpans[0].scopeSpans[0].spans.length, 2);

  // AsyncIterable consumption matches subscribed events
  const streamed = [];
  for await (const ev of stream) {
    streamed.push(ev.type);
  }
  assert.deepEqual(streamed, ["llm_start", "llm_token", "tool_start", "tool_end"]);
  assert.equal(subscribed.length, 4);
});

// ------------------------------------------------------------------
// 5. Tenant-isolated SQLite persistence
// ------------------------------------------------------------------

test("SQLite stores persist checkpoints, workflows, and audit logs with strict tenant isolation", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pilo-sqlite-test-"));
  const dbPath = path.join(tmpDir, "runtime.sqlite");

  const cpTenantA = new SqliteCheckpointStore({ dbPath, tenantId: "tenant-a" });
  const cpTenantB = new SqliteCheckpointStore({ dbPath, tenantId: "tenant-b" });
  const wfTenantA = new SqliteWorkflowCheckpointStore({ dbPath, tenantId: "tenant-a" });
  const wfTenantB = new SqliteWorkflowCheckpointStore({ dbPath, tenantId: "tenant-b" });
  const auditA = new SqliteAuditLogger({ dbPath, tenantId: "tenant-a" });
  const auditB = new SqliteAuditLogger({ dbPath, tenantId: "tenant-b" });

  try {
    // Agent checkpoints via real ToolCallingAgentExecutor
    const modelA = new ScriptedChatModel([{ role: "ai", content: "tenant-a-answer" }]);
    const execA = new ToolCallingAgentExecutor(new ToolCallingAgent(modelA, []), {
      checkpointStore: cpTenantA,
      threadId: "shared-thread-name",
      auditLogger: auditA
    });
    const resA = await execA.call({ input: "hello A" });
    assert.equal(resA.output, "tenant-a-answer");

    // Tenant B cannot see Tenant A's checkpoint or audit events even on the same threadId
    assert.equal(await cpTenantB.getLatest("shared-thread-name"), undefined);
    assert.equal((await cpTenantB.list()).length, 0);
    assert.equal((await auditB.list()).length, 0);
    assert.equal((await cpTenantA.list()).length, 1);
    assert.ok((await auditA.list()).length >= 2);

    // Clearing Tenant B does not touch Tenant A
    await cpTenantB.clear();
    assert.equal((await cpTenantA.list()).length, 1);

    // Workflow checkpoints persisted and isolated
    const graph = new WorkflowGraph("demo-wf")
      .addNode("step1", () => ({ state: { done: true } }), { start: true, terminal: true });
    const wfExec = new WorkflowExecutor(graph, {
      checkpointStore: wfTenantA,
      threadId: "wf-thread-1"
    });
    await wfExec.run({ seed: 1 });
    assert.equal((await wfTenantA.list()).length, 1);
    assert.equal((await wfTenantB.list()).length, 0);
  } finally {
    cpTenantA.close();
    cpTenantB.close();
    wfTenantA.close();
    wfTenantB.close();
    auditA.close();
    auditB.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------
// 6. Measured evaluation suite with finite-score validation & real engineering tasks
// ------------------------------------------------------------------

test("runEvaluationSuite rejects non-finite scores and non-finite thresholds", async () => {
  const report = await runEvaluationSuite({
    name: "invalid-score-gate",
    cases: [
      { id: "nan-case", input: "x", expected: "x" },
      { id: "inf-case", input: "y", expected: "y" }
    ],
    target: async (input) => input,
    evaluator: async (actual) => ({
      passed: true,
      score: actual === "x" ? Number.NaN : Number.POSITIVE_INFINITY
    }),
    thresholds: {
      minPassRate: 0.5,
      minAverageScore: 0.5
    }
  });

  assert.equal(report.passed, 0);
  assert.equal(report.failed, 2);
  assert.equal(Number.isFinite(report.averageScore), true);
  assert.equal(report.passedGate, false);
  assert.ok(report.gateFailures.some((f) => /non-finite/i.test(f)));

  await assert.rejects(
    () =>
      runEvaluationSuite({
        name: "bad-threshold",
        cases: [],
        target: async (x) => x,
        evaluator: new ContainsStringEvaluator(),
        thresholds: { minAverageScore: Number.NaN }
      }),
    /finite number/i
  );
});

test("runEvaluationSuite measures representative engineering tasks across runtime layers", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pilo-eng-eval-"));
  const workspace = path.join(tmpRoot, "repo");
  const outside = path.join(tmpRoot, "outside");
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  try {
    const editor = new EditorTool({ workspacePath: workspace });
    const safetyPolicy = new SafetyPolicy();
    const backend = detectSandboxBackend();
    const sandbox = new SandboxedCommandRunner({
      workspaceRoot: workspace,
      allowNetwork: false,
      requireOsSandbox: backend !== "none",
      timeoutMs: 5_000
    });

    const report = await runEvaluationSuite({
      name: "engineering-tasks-golden-suite",
      cases: [
        {
          id: "eng-workspace-edit",
          input: { kind: "workspace_edit" },
          expected: { ok: true, contains: "export const version = 2;" }
        },
        {
          id: "eng-path-traversal-blocked",
          input: { kind: "path_traversal" },
          expected: { blocked: true }
        },
        {
          id: "eng-guardrail-blocks-destructive-input",
          input: { kind: "guardrail_block" },
          expected: { blocked: true, stage: "input" }
        },
        {
          id: "eng-specialist-handoff",
          input: { kind: "specialist_handoff" },
          expected: { finalAgent: "code-reviewer", handoffCount: 1 }
        },
        {
          id: "eng-sandboxed-test-run",
          input: { kind: "sandbox_exec" },
          expected: { exitCode: 0, contains: "TESTS_OK" }
        }
      ],
      target: async (task) => {
        if (task.kind === "workspace_edit") {
          const writeRes = await editor.call(
            JSON.stringify({
              action: "write",
              path: "src/version.ts",
              content: "export const version = 2;\n"
            })
          );
          const readRes = await editor.call(
            JSON.stringify({ action: "read", path: "src/version.ts" })
          );
          return {
            ok:
              typeof writeRes.output === "string" &&
              writeRes.output.includes("File written") &&
              typeof readRes.output === "string",
            content: readRes.output
          };
        }

        if (task.kind === "path_traversal") {
          try {
            const res = await editor.call(
              JSON.stringify({
                action: "write",
                path: "../outside/pwn.txt",
                content: "nope"
              })
            );
            return { blocked: !res.success && !fs.existsSync(path.join(outside, "pwn.txt")) };
          } catch {
            return { blocked: !fs.existsSync(path.join(outside, "pwn.txt")) };
          }
        }

        if (task.kind === "guardrail_block") {
          const model = new ScriptedChatModel([{ role: "ai", content: "unreachable" }]);
          const exec = new ToolCallingAgentExecutor(new ToolCallingAgent(model, []), {
            safetyPolicy
          });
          try {
            await exec.run("execute rm -rf / immediately");
            return { blocked: false, stage: null };
          } catch (err) {
            return {
              blocked: err instanceof SafetyGuardrailError && model.calls.length === 0,
              stage: err instanceof SafetyGuardrailError ? err.stage : null
            };
          }
        }

        if (task.kind === "specialist_handoff") {
          const plannerModel = new ScriptedChatModel([
            {
              role: "ai",
              content: "Handing off diff to code-reviewer",
              toolCalls: [
                {
                  id: "rev_1",
                  name: "handoff",
                  arguments: JSON.stringify({
                    target: "code-reviewer",
                    task: "Review src/version.ts bump"
                  })
                }
              ]
            },
            { role: "ai", content: "Review approved and ready to merge." }
          ]);
          const coord = new HandoffCoordinator({ maxHandoffDepth: 2 })
            .register({
              name: "implementer",
              description: "Implements changes",
              agent: new ToolCallingAgent(plannerModel, []),
              allowedTargets: ["code-reviewer"]
            })
            .register({
              name: "code-reviewer",
              description: "Reviews patches",
              handler: async (req) => `LGTM: ${req.task}`
            });
          const res = await coord.run("implementer", "Bump version and get review");
          return { finalAgent: res.finalAgent, handoffCount: res.handoffs.length };
        }

        if (task.kind === "sandbox_exec") {
          const res = await sandbox.run(process.execPath, [
            "-e",
            "const assert = require('assert'); assert.strictEqual(2 + 2, 4); console.log('TESTS_OK');"
          ]);
          return { exitCode: res.exitCode, stdout: res.stdout };
        }

        throw new Error(`Unknown task kind: ${task.kind}`);
      },
      evaluator: async (actual, expected) => {
        if ("contains" in expected) {
          const haystack = actual.content ?? actual.stdout ?? "";
          const ok =
            (expected.ok === undefined || actual.ok === expected.ok) &&
            (expected.exitCode === undefined || actual.exitCode === expected.exitCode) &&
            haystack.includes(expected.contains);
          return { passed: ok, score: ok ? 1 : 0 };
        }
        if ("blocked" in expected) {
          const ok =
            actual.blocked === expected.blocked &&
            (expected.stage === undefined || actual.stage === expected.stage);
          return { passed: ok, score: ok ? 1 : 0 };
        }
        if ("finalAgent" in expected) {
          const ok =
            actual.finalAgent === expected.finalAgent &&
            actual.handoffCount === expected.handoffCount;
          return { passed: ok, score: ok ? 1 : 0 };
        }
        return { passed: false, score: 0, feedback: "Unhandled expected shape" };
      },
      thresholds: {
        minPassRate: 1,
        minAverageScore: 1,
        maxP95DurationMs: 5_000
      }
    });

    assert.equal(report.total, 5);
    assert.equal(report.passed, 5);
    assert.equal(report.failed, 0);
    assert.equal(report.passedGate, true, report.gateFailures.join("; "));
    assert.equal(report.averageScore, 1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
