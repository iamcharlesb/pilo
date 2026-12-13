import { spawn, spawnSync } from "child_process";
import fs from "fs";
import path from "path";

export type SandboxBackend = "macos-seatbelt" | "linux-bwrap" | "none";

export interface SandboxConfig {
  /** Workspace directory the command runs in (and is allowed to write to by default). */
  workspaceRoot: string;
  /** Additional directories allowed for file writes. */
  writablePaths?: string[];
  /** Paths explicitly denied for reads (macOS Seatbelt). */
  deniedReadPaths?: string[];
  /** Whether outbound/inbound network access is allowed. Defaults to false. */
  allowNetwork?: boolean;
  /** Fail closed if no OS-level sandbox binary is available. Defaults to true. */
  requireOsSandbox?: boolean;
  /** Execution timeout in milliseconds. Defaults to 30000. */
  timeoutMs?: number;
  /** Max combined stdout/stderr bytes captured per stream. Defaults to 262144 (256 KiB). */
  maxOutputBytes?: number;
  /** Explicit environment variable names to forward from process.env. */
  envAllowlist?: string[];
  /** Extra environment variables to inject into the sandboxed process. */
  extraEnv?: Record<string, string>;
}

export interface SandboxExecResult {
  backend: SandboxBackend;
  command: string;
  args: string[];
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
}

export class SandboxUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxUnavailableError";
  }
}

const DEFAULT_ENV_ALLOWLIST = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TERM"];

function escapeSeatbeltString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function resolveRealOrAbs(targetPath: string): string {
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

export function detectSandboxBackend(platform: NodeJS.Platform = process.platform): SandboxBackend {
  if (platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec")) {
    return "macos-seatbelt";
  }
  if (platform === "linux") {
    const probe = spawnSync("which", ["bwrap"], { encoding: "utf8" });
    if (probe.status === 0 && probe.stdout.trim()) {
      return "linux-bwrap";
    }
  }
  return "none";
}

export function buildSeatbeltProfile(config: {
  writablePaths: string[];
  deniedReadPaths?: string[];
  allowNetwork: boolean;
}): string {
  const lines: string[] = [
    "(version 3)",
    "(allow default)",
    // Keep every descendant in the run's process group. posix_spawn can create
    // sessions internally, bypassing the setsid/setpgid syscalls, so force
    // callers onto fork/exec (ENOSYS) and deny session/group changes there.
    '(deny syscall-unix (with errno ENOSYS) (syscall-number SYS_posix_spawn))',
    '(deny syscall-unix (with errno EPERM) (syscall-number SYS_setsid SYS_setpgid))',
    "(deny file-write*)"
  ];

  // Always allow writing to /dev/null and /dev/tty for standard CLI commands.
  lines.push('(allow file-write* (literal "/dev/null") (literal "/dev/tty"))');

  const uniqueWritable = new Set<string>();
  for (const rawPath of config.writablePaths) {
    const abs = path.resolve(rawPath);
    uniqueWritable.add(abs);
    uniqueWritable.add(resolveRealOrAbs(abs));
  }

  for (const writable of uniqueWritable) {
    lines.push(`(allow file-write* (subpath "${escapeSeatbeltString(writable)}"))`);
  }

  if (config.deniedReadPaths && config.deniedReadPaths.length > 0) {
    const uniqueDenied = new Set<string>();
    for (const rawPath of config.deniedReadPaths) {
      const abs = path.resolve(rawPath);
      uniqueDenied.add(abs);
      uniqueDenied.add(resolveRealOrAbs(abs));
    }
    for (const denied of uniqueDenied) {
      lines.push(`(deny file-read* (subpath "${escapeSeatbeltString(denied)}"))`);
    }
  }

  if (!config.allowNetwork) {
    lines.push("(deny network*)");
  }

  return `${lines.join("\n")}\n`;
}

/**
 * The macOS profile prevents session/group escape; Linux uses a PID namespace.
 * Kill the owning group immediately, without scanning unrelated processes or
 * depending on environment variables that a child can discard.
 */
export function terminateRunProcessTree(rootPid: number | undefined): void {
  if (!rootPid || rootPid <= 1 || rootPid === process.pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(rootPid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try { process.kill(-rootPid, "SIGKILL"); } catch { /* Already exited. */ }
  }
  try { process.kill(rootPid, "SIGKILL"); } catch { /* Already exited. */ }
}

function buildSanitizedEnv(
  allowlist: string[],
  extraEnv?: Record<string, string>
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of allowlist) {
    const val = process.env[key];
    if (val !== undefined) {
      env[key] = val;
    }
  }
  if (extraEnv) {
    for (const [key, val] of Object.entries(extraEnv)) {
      env[key] = val;
    }
  }
  return env;
}

/**
 * SandboxedCommandRunner — executes argv-only commands inside an OS-enforced
 * sandbox (macOS Seatbelt `sandbox-exec` or Linux `bwrap`), with clean env
 * allowlisting, network denial by default, output caps, and hard timeouts.
 */
export class SandboxedCommandRunner {
  private readonly workspaceRoot: string;
  private readonly writablePaths: string[];
  private readonly deniedReadPaths: string[];
  private readonly allowNetwork: boolean;
  private readonly requireOsSandbox: boolean;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly envAllowlist: string[];
  private readonly extraEnv?: Record<string, string>;

  constructor(config: SandboxConfig) {
    if (!config.workspaceRoot || !config.workspaceRoot.trim()) {
      throw new Error("SandboxConfig.workspaceRoot is required.");
    }
    this.workspaceRoot = path.resolve(config.workspaceRoot);
    this.writablePaths = [
      this.workspaceRoot,
      ...(config.writablePaths ?? [])
    ];
    this.deniedReadPaths = config.deniedReadPaths ?? [];
    this.allowNetwork = config.allowNetwork ?? false;
    this.requireOsSandbox = config.requireOsSandbox ?? true;
    this.timeoutMs = config.timeoutMs ?? 30_000;
    this.maxOutputBytes = config.maxOutputBytes ?? 256 * 1024;
    this.envAllowlist = config.envAllowlist ?? DEFAULT_ENV_ALLOWLIST;
    this.extraEnv = config.extraEnv;
  }

  getBackend(): SandboxBackend {
    return detectSandboxBackend();
  }

  async run(
    command: string,
    args: string[] = [],
    options: { cwd?: string; signal?: AbortSignal; timeoutMs?: number } = {}
  ): Promise<SandboxExecResult> {
    if (!command || command.includes("\0")) {
      throw new Error("Invalid command name.");
    }

    const cwd = path.resolve(options.cwd ?? this.workspaceRoot);
    const rel = path.relative(this.workspaceRoot, cwd);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Working directory "${cwd}" escapes workspace root "${this.workspaceRoot}".`);
    }
    if (fs.existsSync(this.workspaceRoot) && fs.existsSync(cwd)) {
      const canonicalRoot = fs.realpathSync(this.workspaceRoot);
      const canonicalCwd = fs.realpathSync(cwd);
      const canonicalRel = path.relative(canonicalRoot, canonicalCwd);
      if (canonicalRel.startsWith("..") || path.isAbsolute(canonicalRel)) {
        throw new Error(`Working directory "${cwd}" resolves via symlink outside workspace root "${this.workspaceRoot}".`);
      }
    }

    const backend = this.getBackend();
    if (backend === "none" && this.requireOsSandbox) {
      throw new SandboxUnavailableError(
        `OS-level sandbox is required but unavailable on platform "${process.platform}".`
      );
    }

    const env = buildSanitizedEnv(this.envAllowlist, this.extraEnv);
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const startedAt = Date.now();

    let spawnCmd = command;
    let spawnArgs = args;

    if (backend === "macos-seatbelt") {
      const profile = buildSeatbeltProfile({
        writablePaths: this.writablePaths,
        deniedReadPaths: this.deniedReadPaths,
        allowNetwork: this.allowNetwork
      });
      spawnCmd = "/usr/bin/sandbox-exec";
      spawnArgs = ["-p", profile, command, ...args];
    } else if (backend === "linux-bwrap") {
      const bwrapArgs: string[] = [
        "--ro-bind", "/", "/",
        "--dev", "/dev",
        "--proc", "/proc",
        "--tmpfs", "/tmp",
        "--unshare-pid",
        "--die-with-parent"
      ];
      for (const denied of this.deniedReadPaths) {
        const abs = path.resolve(denied);
        if (fs.existsSync(abs)) {
          if (fs.statSync(abs).isDirectory()) {
            bwrapArgs.push("--tmpfs", abs);
          } else {
            bwrapArgs.push("--ro-bind", "/dev/null", abs);
          }
        }
      }
      for (const writable of this.writablePaths) {
        const abs = path.resolve(writable);
        bwrapArgs.push("--bind", abs, abs);
      }
      if (!this.allowNetwork) {
        bwrapArgs.push("--unshare-net");
      }
      bwrapArgs.push("--chdir", cwd, "--", command, ...args);
      spawnCmd = "bwrap";
      spawnArgs = bwrapArgs;
    }

    return new Promise<SandboxExecResult>((resolve, reject) => {
      const child = spawn(spawnCmd, spawnArgs, {
        cwd,
        env,
        shell: false,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"]
      });

      let terminated = false;
      const terminateProcessTree = () => {
        if (terminated) return;
        terminated = true;
        terminateRunProcessTree(child.pid);
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited
        }
      };

      let stdout = "";
      let stderr = "";
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let truncated = false;
      let timedOut = false;

      const appendChunk = (current: string, currentBytes: number, chunk: Buffer) => {
        if (currentBytes >= this.maxOutputBytes) {
          truncated = true;
          return { text: current, bytes: currentBytes };
        }
        const remaining = this.maxOutputBytes - currentBytes;
        if (chunk.length > remaining) {
          truncated = true;
          return {
            text: current + chunk.subarray(0, remaining).toString("utf8"),
            bytes: this.maxOutputBytes
          };
        }
        return {
          text: current + chunk.toString("utf8"),
          bytes: currentBytes + chunk.length
        };
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        const next = appendChunk(stdout, stdoutBytes, chunk);
        stdout = next.text;
        stdoutBytes = next.bytes;
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        const next = appendChunk(stderr, stderrBytes, chunk);
        stderr = next.text;
        stderrBytes = next.bytes;
      });

      const timer = setTimeout(() => {
        timedOut = true;
        terminateProcessTree();
      }, timeoutMs);

      const onAbort = () => {
        terminateProcessTree();
      };
      if (options.signal) {
        if (options.signal.aborted) {
          onAbort();
        } else {
          options.signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      child.on("error", (err) => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        reject(err);
      });

      // An exited parent must not leave orphaned background work running.
      child.once("exit", terminateProcessTree);
      child.on("close", (exitCode, signal) => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        resolve({
          backend,
          command,
          args,
          exitCode,
          signal,
          stdout,
          stderr,
          timedOut,
          truncated,
          durationMs: Date.now() - startedAt
        });
      });
    });
  }
}
