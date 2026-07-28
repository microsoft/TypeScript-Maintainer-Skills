import { spawn } from "node:child_process";
import { once } from "node:events";
import { errorMessage } from "../errors.js";

export interface ProcessSpec {
  executable: string;
  args: readonly string[];
  cwd: string;
  timeoutMs: number;
  outputLimitBytes: number;
  env?: Record<string, string>;
  stdin?: string;
}

export interface ProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  exitReason: "completed" | "timeout" | "output-limit" | "spawn-error";
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  durationMs: number;
  pid?: number;
}

const safeEnvironmentKeys = new Set([
  "PATH",
  "Path",
  "SystemRoot",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "LANG",
  "LC_ALL",
]);

export function createSafeEnvironment(
  additions: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (safeEnvironmentKeys.has(key) && value !== undefined) {
      environment[key] = value;
    }
  }
  Object.assign(environment, {
    CI: "1",
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "Never",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    NO_PROXY: "*",
    no_proxy: "*",
    HTTP_PROXY: "",
    HTTPS_PROXY: "",
    ALL_PROXY: "",
    http_proxy: "",
    https_proxy: "",
    all_proxy: "",
    ...additions,
  });
  return environment;
}

async function killProcessTree(
  child: ReturnType<typeof spawn>,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32" && child.pid) {
    const killer = spawn(
      "taskkill.exe",
      ["/PID", String(child.pid), "/T", "/F"],
      {
        stdio: "ignore",
        windowsHide: true,
        env: createSafeEnvironment(),
      },
    );
    await once(killer, "exit").catch(() => undefined);
    return;
  }
  try {
    if (child.pid) process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

export async function runProcess(spec: ProcessSpec): Promise<ProcessResult> {
  const started = Date.now();
  let stdout: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let stdoutTruncated = false;
  let stderrTruncated = false;
  let reason: ProcessResult["exitReason"] = "completed";
  let spawnError: string | undefined;

  const child = spawn(spec.executable, [...spec.args], {
    cwd: spec.cwd,
    env: createSafeEnvironment(spec.env),
    shell: false,
    detached: process.platform !== "win32",
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const capture = (
    existing: Buffer<ArrayBufferLike>,
    chunk: Buffer<ArrayBufferLike>,
    set: (value: Buffer<ArrayBufferLike>) => void,
    truncate: () => void,
  ): void => {
    if (stdout.byteLength + stderr.byteLength >= spec.outputLimitBytes) {
      truncate();
      return;
    }
    const remaining =
      spec.outputLimitBytes - stdout.byteLength - stderr.byteLength;
    set(Buffer.concat([existing, chunk.subarray(0, remaining)]));
    if (chunk.byteLength > remaining) truncate();
  };

  child.stdout.on("data", (chunk: Buffer) => {
    capture(stdout, chunk, (value) => (stdout = value), () => {
      stdoutTruncated = true;
      if (reason === "completed") reason = "output-limit";
      void killProcessTree(child);
    });
  });
  child.stderr.on("data", (chunk: Buffer) => {
    capture(stderr, chunk, (value) => (stderr = value), () => {
      stderrTruncated = true;
      if (reason === "completed") reason = "output-limit";
      void killProcessTree(child);
    });
  });
  child.on("error", (error) => {
    spawnError = errorMessage(error);
    reason = "spawn-error";
  });

  if (spec.stdin !== undefined) child.stdin.end(spec.stdin);
  else child.stdin.end();

  const timer = setTimeout(() => {
    reason = "timeout";
    void killProcessTree(child);
  }, spec.timeoutMs);
  timer.unref();

  await once(child, "close").catch((error) => {
    spawnError = errorMessage(error);
    reason = "spawn-error";
  });
  clearTimeout(timer);
  if (spawnError) {
    stderr = Buffer.from(`${stderr.toString("utf8")}${spawnError}`);
  }
  return {
    exitCode: child.exitCode,
    signal: child.signalCode,
    exitReason: reason,
    stdout: stdout.toString("utf8"),
    stderr: stderr.toString("utf8"),
    stdoutTruncated,
    stderrTruncated,
    durationMs: Date.now() - started,
    ...(child.pid ? { pid: child.pid } : {}),
  };
}
