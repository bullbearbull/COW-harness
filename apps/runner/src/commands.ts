import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { RunnerError } from "./errors.js";
import { resolveInside } from "./paths.js";
import type { ProcessTracker } from "./processes.js";

export interface CommandRule {
  program: string;
  argsPrefix?: string[];
}

export interface CommandOptions {
  allow: CommandRule[];
  timeoutMs?: number;
  maxOutputBytes?: number;
  path?: string;
  env?: Record<string, string>;
}

export interface CommandResult {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  durationMs: number;
  timedOut: boolean;
}

export interface CommandContext {
  sessionId: string;
  worktree: string;
  home: string;
  tracker: ProcessTracker;
}

export interface CommandInput {
  argv: string[];
  cwd?: string;
  timeoutMs?: number;
}

class Tail {
  private chunks: Buffer[] = [];
  private size = 0;
  truncated = false;

  constructor(private readonly max: number) {}

  push(chunk: Buffer) {
    if (chunk.length === 0) return;
    if (chunk.length >= this.max) {
      this.truncated ||= this.size > 0 || chunk.length > this.max;
      this.chunks = this.max === 0 ? [] : [chunk.subarray(chunk.length - this.max)];
      this.size = this.max;
      return;
    }
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size > this.max) {
      this.truncated = true;
      const first = this.chunks.shift();
      if (first === undefined) break;
      const spill = this.size - this.max;
      if (first.length > spill) {
        this.chunks.unshift(first.subarray(spill));
        this.size -= spill;
      } else {
        this.size -= first.length;
      }
    }
  }

  text() {
    return Buffer.concat(this.chunks, this.size).toString("utf8");
  }
}

export async function runCommand(
  ctx: CommandContext,
  options: CommandOptions,
  input: CommandInput,
): Promise<CommandResult> {
  const [program, ...args] = input.argv;
  if (!program || args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
    throw new RunnerError("invalid_input", "The command arguments are invalid.");
  }
  if (/^git(?:\.exe)?$/iu.test(program)) {
    throw new RunnerError("forbidden", "Use the git tools for git.");
  }
  if (!/^[\w.-]+$/u.test(program)) {
    throw new RunnerError("forbidden", "The command must be a bare program name.");
  }
  if (
    !options.allow.some(
      (rule) =>
        rule.program === program && (rule.argsPrefix ?? []).every((arg, i) => args[i] === arg),
    )
  ) {
    throw new RunnerError("forbidden", `Command not allowed: ${program}.`);
  }

  const requestedTimeout = input.timeoutMs ?? options.timeoutMs ?? 120_000;
  const maxOutputBytes = options.maxOutputBytes ?? 65_536;
  if (
    !Number.isSafeInteger(requestedTimeout) ||
    requestedTimeout <= 0 ||
    !Number.isSafeInteger(maxOutputBytes) ||
    maxOutputBytes < 0
  ) {
    throw new RunnerError("invalid_input", "The command limits are invalid.");
  }
  const timeout = Math.min(requestedTimeout, 600_000);
  const cwd = await resolveInside(ctx.worktree, input.cwd ?? ".");
  try {
    if (!(await stat(cwd)).isDirectory()) {
      throw new RunnerError("invalid_input", "The command working directory is not a directory.");
    }
  } catch (error) {
    if (error instanceof RunnerError) throw error;
    throw new RunnerError("not_found", "The command working directory does not exist.");
  }

  const out = new Tail(maxOutputBytes);
  const err = new Tail(maxOutputBytes);
  const start = performance.now();
  // The runner container supplies OS isolation. A cwd and an allow-list alone
  // do not constrain the filesystem or network access of an allowed program.
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      shell: false,
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...options.env,
        PATH: options.path ?? process.env.PATH ?? "",
        HOME: ctx.home,
        LANG: "C.UTF-8",
        CI: "1",
        COW_SESSION: ctx.sessionId,
      },
    });
    let timedOut = false;
    let settled = false;
    let soft: ReturnType<typeof setTimeout> | undefined;
    let hard: ReturnType<typeof setTimeout> | undefined;
    function clear() {
      clearTimeout(soft);
      clearTimeout(hard);
    }
    function finish(exitCode: number | null, signal: NodeJS.Signals | null) {
      if (settled) return;
      settled = true;
      clear();
      resolve({
        exitCode,
        signal,
        stdout: out.text(),
        stderr: err.text(),
        stdoutTruncated: out.truncated,
        stderrTruncated: err.truncated,
        durationMs: Math.round(performance.now() - start),
        timedOut,
      });
    }

    if (child.pid !== undefined) ctx.tracker.track(ctx.sessionId, child.pid);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.once("error", () => {
      if (settled) return;
      settled = true;
      clear();
      reject(new RunnerError("upstream", "The workspace command could not be started."));
    });
    const signalGroup = async (value: NodeJS.Signals | 0) => {
      if (child.pid === undefined) return false;
      try {
        return await ctx.tracker.signalTrackedGroup(ctx.sessionId, child.pid, value);
      } catch {
        // Session finalisation performs a separate liveness check.
        return false;
      }
    };

    child.once("close", (code, sig) => {
      if (!timedOut) {
        finish(code, sig);
        return;
      }
      // The leader can exit after SIGTERM while a group member is still
      // running. Keep the escalation timer in that case.
      void signalGroup(0).then((live) => {
        if (!live) finish(code, sig);
      });
    });
    soft = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      void signalGroup("SIGTERM");
      hard = setTimeout(() => {
        void signalGroup("SIGKILL").finally(() => {
          // An escaped child can keep the pipes open after this group exits.
          child.stdout.destroy();
          child.stderr.destroy();
          finish(child.exitCode, child.signalCode ?? "SIGKILL");
        });
      }, 5_000);
    }, timeout);
  });
}
