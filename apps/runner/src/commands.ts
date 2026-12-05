import { type ChildProcessByStdio, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import type { Readable } from "node:stream";
import { errorCode, RunnerError } from "./errors.js";
import { isInside, resolveWorkspacePath, withWorkspaceDirectory } from "./paths.js";
import { currentStat, type ProcessTracker, stillRunning, workspaceKey } from "./processes.js";
import { checkSessionId } from "./session-id.js";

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
  generation?: string | null;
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

/** A quick exit is not an unsafe live child with an unverified directory. */
export function verifyLinuxChildCwd(
  root: string,
  lookup: () => string,
  hasExited: () => boolean,
): boolean {
  try {
    return isInside(root, lookup());
  } catch {
    return hasExited();
  }
}

export function observedCommandExit(child: {
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
}) {
  return { exitCode: child.exitCode, signal: child.signalCode };
}

function childHasExited(pid: number): boolean {
  const current = currentStat(pid);
  if (current !== undefined) return !stillRunning(current);
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errorCode(error) === "ESRCH";
  }
}

export async function runCommand(
  ctx: CommandContext,
  options: CommandOptions,
  input: CommandInput,
): Promise<CommandResult> {
  return (await startCommand(ctx, options, input)).completion;
}

/** Resolves after the command has been registered, without waiting for its exit. */
export async function startCommand(
  ctx: CommandContext,
  options: CommandOptions,
  input: CommandInput,
  onChildClose?: (closed: Promise<void>) => void,
): Promise<{ completion: Promise<CommandResult> }> {
  checkSessionId(ctx.sessionId);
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
  await ctx.tracker.requireReconciledWorkspace(ctx.worktree);
  const checkAdmission = ctx.tracker.commandAdmission(ctx.sessionId, ctx.worktree);
  const cwd = await resolveWorkspacePath(ctx.worktree, input.cwd ?? ".");
  try {
    const launched = await withWorkspaceDirectory(cwd.root, cwd.physical, false, async (bound) => {
      checkAdmission();
      ctx.tracker.bindWorkspace(ctx.sessionId, ctx.worktree);
      const intent = await ctx.tracker.beginCommand(
        ctx.sessionId,
        ctx.worktree,
        ctx.generation ?? null,
      );
      try {
        checkAdmission();
      } catch (error) {
        await ctx.tracker.cancelCommandStart(intent);
        throw error;
      }
      const started = launch(
        ctx,
        options,
        program,
        args,
        bound,
        cwd.root,
        timeout,
        maxOutputBytes,
        intent,
        onChildClose,
      );
      // The descriptor closes before awaiting storage; neither early
      // rejection should become unhandled while it closes.
      void started.completion.catch(() => {});
      void started.registered.catch(() => {});
      return started;
    });
    await launched.registered;
    return { completion: launched.completion };
  } catch (error) {
    if (error instanceof RunnerError) throw error;
    const code = errorCode(error);
    if (code === "ENOENT") {
      throw new RunnerError("not_found", "The command working directory does not exist.");
    }
    if (code === "ENOTDIR") {
      throw new RunnerError("invalid_input", "The command working directory is not a directory.");
    }
    throw new RunnerError("forbidden", "The command working directory could not be opened safely.");
  }
}

function launch(
  ctx: CommandContext,
  options: CommandOptions,
  program: string,
  args: string[],
  cwd: string,
  root: string,
  timeout: number,
  maxOutputBytes: number,
  intent: string | undefined,
  onChildClose?: (closed: Promise<void>) => void,
) {
  const out = new Tail(maxOutputBytes);
  const err = new Tail(maxOutputBytes);
  const start = performance.now();
  // The runner container supplies OS isolation. A cwd and an allow-list alone
  // do not constrain the filesystem or network access of an allowed program.
  let registered = Promise.resolve();
  const completion = new Promise<CommandResult>((resolve, reject) => {
    let child: ChildProcessByStdio<null, Readable, Readable>;
    try {
      child = spawn(program, args, {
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
          COW_WORKSPACE: workspaceKey(ctx.worktree),
        },
      });
    } catch {
      // No child exists to settle this intent; await its removal before returning.
      registered = ctx.tracker.cancelCommandStart(intent).catch(() => {
        throw new RunnerError(
          "upstream",
          "The workspace command could not be started and its start intent could not be cleared.",
        );
      });
      reject(new RunnerError("upstream", "The workspace command could not be started."));
      return;
    }
    // The response may time out or reject before the process has closed.
    // Register its separate lifetime synchronously with spawn and admission.
    onChildClose?.(new Promise<void>((closed) => child.once("close", closed)));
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

    if (child.pid !== undefined) {
      const registration = ctx.tracker.track(ctx.sessionId, child.pid, ctx.generation, intent);
      if (registration !== undefined) {
        child.once("close", (code, signal) => {
          if (code !== null || signal !== null) {
            void registration.closed().catch(() => {
              console.warn(
                "The runner could not remove a confirmed closed process from its journal.",
              );
            });
          }
        });
        registered = registration.saved.catch(() => {
          const error = new RunnerError(
            "upstream",
            "Command execution outcome is unknown after runner registration failed. Do not retry automatically.",
          );
          settled = true;
          clear();
          void signalGroup("SIGKILL").finally(() => {
            child.stdout.destroy();
            child.stderr.destroy();
            reject(error);
          });
          throw error;
        });
      }
    } else {
      registered = ctx.tracker.cancelCommandStart(intent);
    }

    // Linux launches through the verified directory descriptor. This check
    // detects a bad observed cwd and stops the group; it does not sandbox
    // running code. Other platforms lack the descriptor launch/post-check and
    // require deployment-level filesystem isolation.
    const pid = child.pid;
    if (
      process.platform === "linux" &&
      pid !== undefined &&
      !verifyLinuxChildCwd(
        root,
        () => realpathSync(`/proc/${pid}/cwd`),
        () => childHasExited(pid),
      )
    ) {
      settled = true;
      void signalGroup("SIGKILL").finally(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        reject(
          new RunnerError("forbidden", "The command working directory could not be verified."),
        );
      });
      return;
    }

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
          const observed = observedCommandExit(child);
          finish(observed.exitCode, observed.signal);
        });
      }, 5_000);
    }, timeout);
  });
  return { completion, registered };
}
