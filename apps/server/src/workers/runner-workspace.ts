import { OPEN_SESSION_STATES } from "@cow-harness/policy";
import { validateBranch, validateSha } from "../../../../packages/repo-host/src/names.js";
import { RunnerClient, validatedRunnerUrl } from "../../../runner/src/client.js";
import { RunnerError } from "../../../runner/src/errors.js";
import type { Board } from "../board.js";
import type { ReadOwner } from "../db/read-ownership.js";
import type { ReadCheckoutProof } from "../db/resume-store.js";
import type { EventLog } from "../events/log.js";
import { type RepoHost, unconnectedWorkers, type WorkerGateway } from "../ports.js";
import { hostCall, projectRepo } from "../repositories/tools.js";
import { projectSettings } from "../settings.js";
import { ToolFailure } from "../tools/errors.js";
import { isCheckpointTool, type WorkerToolName } from "./tools.js";
import type { WorkerWorkspace, WorkspacePrepare } from "./workspace.js";

type Environment = Readonly<Record<string, string | undefined>>;
const BUNDLED_RUNNER_URL = "http://runner:8788";
const HEALTH_MS = 2_000;
const READ_MS = 10_000;
export type WriteRunnerStatus =
  | "disabled"
  | "not_configured"
  | "missing_runner_credential"
  | "missing_checkout_source"
  | "checking"
  | "runner_capabilities_missing"
  | "runner_unavailable"
  | "ready";
export const writeRunnerReason: Record<WriteRunnerStatus, string> = {
  disabled: "Worker writes are disabled (COW_WORKER_WRITES is set to 0 or empty).",
  not_configured: "Worker writes cannot start: no runner address is configured.",
  missing_runner_credential:
    "Worker writes cannot start: the existing full runner credential is not configured.",
  missing_checkout_source:
    "Worker writes cannot start: the trusted checkout source is not configured.",
  checking: "Worker writes cannot start: runner capability verification is pending.",
  runner_capabilities_missing:
    "Worker writes cannot start: the runner does not advertise verified preparation, process coverage, and bundle support.",
  runner_unavailable: "Worker writes cannot start: the runner did not confirm its capabilities.",
  ready: "Worker writes are available. Work is retained without publication.",
};

export function validateBundledComposeRunner(env: Environment): void {
  if (env.COW_COMPOSE_CUSTOM_RUNNER === "1") {
    const url = URL.parse(env.COW_RUNNER_URL ?? "");
    // The custom credential must never be paired with the Compose runner service.
    if (
      !url ||
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.hostname.toLowerCase().replace(/\.$/u, "") === "runner"
    ) {
      throw new Error("The custom Compose runner requires a different valid runner address.");
    }
  }
  if (env.COW_COMPOSE_CUSTOM_TOKEN_WITHOUT_OVERRIDE === "1") {
    throw new Error(
      "A custom Runner credential requires its URL and the custom Runner Compose override.",
    );
  }
  const requested = env.COW_COMPOSE_REQUESTED_RUNNER_URL;
  if (requested && requested !== BUNDLED_RUNNER_URL) {
    throw new Error(
      "Add deploy/docker-compose.custom-runner.yml after the base Compose file for a custom runner.",
    );
  }
}

export function warnInterruptedCustomRunnerPreparation(
  env: Environment,
  board: Pick<Board, "unfinished" | "getIssue">,
  log: Pick<EventLog, "list">,
  warn: (message: string) => void,
): void {
  const url = env.COW_RUNNER_URL;
  const explicit = env.COW_RUNNER_TOKEN_IS_EXPLICIT;
  if (!url || url === BUNDLED_RUNNER_URL) return;
  if ((explicit === undefined || explicit === "1") && env.COW_RUNNER_TOKEN) return;
  const interrupted = board.unfinished().some(({ session }) => {
    const issue = board.getIssue(session.issueId);
    return (
      issue !== undefined &&
      log
        .list({
          projectId: issue.projectId,
          sessionId: session.id,
          types: ["session.preparing", "session.prepared", "session.prepare_discarded"],
          latest: 1,
        })
        .at(-1)?.line.type === "session.preparing"
    );
  });
  if (interrupted) {
    warn(
      "Interrupted Worker preparation is retained. Configure the same custom runner's full credential before restarting to recover it.",
    );
  }
}

export function configureWriteRunner(
  env: Environment,
  sourceAvailable: boolean,
  fetch?: typeof globalThis.fetch,
) {
  const enabled = flag(env, "COW_WORKER_WRITES", true);
  const baseUrl = env.COW_RUNNER_URL;
  // Compose marks inherited credentials so an upgraded server cannot probe a
  // separately configured endpoint with the bundled runner's full token.
  // A standalone server has no marker and must supply its own token.
  const explicit = env.COW_RUNNER_TOKEN_IS_EXPLICIT;
  const token =
    explicit === undefined || explicit === "1" || baseUrl === BUNDLED_RUNNER_URL
      ? env.COW_RUNNER_TOKEN
      : undefined;
  const validCredential =
    token !== undefined && /^[!-~]{24,}$/u.test(token) && token !== env.COW_RUNNER_READ_TOKEN;
  const setup = !baseUrl
    ? "not_configured"
    : !validCredential
      ? "missing_runner_credential"
      : !sourceAvailable
        ? "missing_checkout_source"
        : "checking";
  let state: WriteRunnerStatus = enabled ? setup : "disabled";
  // Keep the adapter for recovery and cleanup when new writes are disabled,
  // but never connect to an unconfigured host or substitute the read token.
  const options =
    baseUrl && validCredential && sourceAvailable
      ? {
          baseUrl,
          token,
          allowPrivateNetwork: flag(env, "COW_RUNNER_ALLOW_PRIVATE_NETWORK"),
          allowPlaintextRunnerTraffic: flag(env, "COW_RUNNER_ALLOW_PLAINTEXT_TRAFFIC"),
          fetch,
        }
      : undefined;
  const client = options && new RunnerClient(options);
  const health = options && new RunnerClient({ ...options, timeoutMs: HEALTH_MS });
  return {
    client,
    preparationOwner: (log: EventLog): string | undefined => {
      if (!options) return undefined;
      const url = validatedRunnerUrl(
        options.baseUrl,
        options.allowPrivateNetwork,
        options.allowPlaintextRunnerTraffic,
      );
      return log.workerMonitorDigest([
        "runner-preparation-owner-v1",
        url.origin + url.pathname.replace(/\/+$/u, ""),
        options.token,
      ]);
    },
    status: () => state,
    canStart: () => state === "ready",
    requireStart: (writes: boolean) => {
      if (writes && state !== "ready") throw new ToolFailure("forbidden", writeRunnerReason[state]);
    },
    check: async () => {
      if (!enabled || health === undefined) return state;
      try {
        const result = await health.health();
        state =
          result.workspaceGenerations === true &&
          result.sessionOwnership === true &&
          result.writeWorkspaces === true &&
          (await health.writeHealth()).ready
            ? "ready"
            : "runner_capabilities_missing";
      } catch {
        state = "runner_unavailable";
      }
      return state;
    },
  };
}

const READ_TOOLS = new Set<WorkerToolName>([
  "read_file",
  "list_dir",
  "search_code",
  "git_status",
  "git_diff",
  "git_log",
]);

export type RunnerHealth =
  | { status: "not_configured" }
  | { status: "checking" }
  | { status: "ready"; readOnlyWorkspaces: boolean }
  | { status: "unavailable"; reason: "timeout" | "probe_failed" | "missing_read_credential" };

type Scope = { issueId: string; head?: string };

export function missingRunnerCredentialGateway(writesEnabled: boolean): WorkerGateway {
  return {
    ...unconnectedWorkers,
    requireStart(writes) {
      requireReadOnlyWorker(writes, writesEnabled);
      throw new ToolFailure("forbidden", "The runner read credential is not configured.");
    },
  };
}

/** Public health starts safely and never delays API startup. */
export function observeRunnerHealth(probe?: () => Promise<RunnerHealth>) {
  let state: RunnerHealth =
    probe === undefined ? { status: "not_configured" } : { status: "checking" };
  return {
    current: () => state,
    check: async () => {
      if (probe !== undefined) {
        try {
          state = await probe();
        } catch {
          state = { status: "unavailable", reason: "probe_failed" };
        }
      }
      return state;
    },
  };
}

export function configureRunner(env: Environment, fetch?: typeof globalThis.fetch) {
  const writes = flag(env, "COW_WORKER_WRITES", true);
  const allowPrivateNetwork = flag(env, "COW_RUNNER_ALLOW_PRIVATE_NETWORK");
  const allowPlaintextRunnerTraffic = flag(env, "COW_RUNNER_ALLOW_PLAINTEXT_TRAFFIC");
  const baseUrl = env.COW_RUNNER_URL;
  const token = env.COW_RUNNER_READ_TOKEN;
  if (allowPlaintextRunnerTraffic && baseUrl && baseUrl !== BUNDLED_RUNNER_URL) {
    console.warn(
      "The runner URL is customized while plaintext is allowed. Switch the runner URL to HTTPS before setting COW_RUNNER_ALLOW_PLAINTEXT_TRAFFIC=0.",
    );
  }
  if (!baseUrl) return { client: undefined, probe: undefined, writes };
  try {
    validatedRunnerUrl(baseUrl, allowPrivateNetwork, allowPlaintextRunnerTraffic);
  } catch {
    throw new Error(
      "COW_RUNNER_URL must be a valid HTTP(S) runner address; non-loopback HTTP requires COW_RUNNER_ALLOW_PRIVATE_NETWORK=1, COW_RUNNER_ALLOW_PLAINTEXT_TRAFFIC=1, and a private address or single-label host. Use HTTPS for any other host.",
    );
  }
  if (!token?.trim()) {
    return {
      client: undefined,
      probe: async (): Promise<RunnerHealth> => ({
        status: "unavailable",
        reason: "missing_read_credential",
      }),
      writes,
    };
  }
  if (!/^[!-~]{24,}$/u.test(token)) {
    throw new Error("COW_RUNNER_READ_TOKEN must be at least 24 visible ASCII characters.");
  }
  const options = { baseUrl, token, allowPrivateNetwork, allowPlaintextRunnerTraffic, fetch };
  const client = new RunnerClient({ ...options, timeoutMs: READ_MS });
  const health = new RunnerClient({ ...options, timeoutMs: HEALTH_MS });
  return { client, probe: () => probeRunner(health), writes };
}

function flag(env: Environment, key: string, defaultValue = false): boolean {
  const value = env[key];
  if (value === undefined) return defaultValue;
  if (value === "" || value === "0") return false;
  if (value === "1") return true;
  throw new Error(`${key} must be 0 or 1.`);
}

export async function probeRunner(
  runner: Pick<RunnerClient, "health">,
  timeoutMs = HEALTH_MS,
): Promise<RunnerHealth> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const health = await Promise.race([
      Promise.resolve().then(() => runner.health()),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new RunnerError("timeout", "Runner probe timed out.")),
          timeoutMs,
        );
      }),
    ]);
    if (health.ok !== true) return { status: "unavailable", reason: "probe_failed" };
    return { status: "ready", readOnlyWorkspaces: health.readOnlyDetachedHead === true };
  } catch (error) {
    // Neither a transport exception nor upstream message is safe to log.
    return {
      status: "unavailable",
      reason:
        error instanceof RunnerError && error.error.code === "timeout" ? "timeout" : "probe_failed",
    };
  } finally {
    clearTimeout(timer);
  }
}

export function requireReadOnlyWorker(writes: boolean, enabled: boolean): void {
  if (writes) {
    throw new ToolFailure(
      "forbidden",
      enabled
        ? "Worker writes cannot start: the runner does not support cancelable session-owned preparation and verified process and archive finalization."
        : writeRunnerReason.disabled,
    );
  }
}

function checkSession(sessionId: string): void {
  if (!/^ses_[0-9A-Za-z]{1,64}$/u.test(sessionId)) {
    throw new ToolFailure("invalid_input", "Invalid Worker session ID.");
  }
}

async function readRunner<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    // Runner responses are not trusted to relay arbitrary data to the engine.
    if (error instanceof RunnerError) {
      const code = error.error.code;
      if (code === "conflict" || code === "not_found") {
        throw new ToolFailure(
          code,
          "The required clean detached runner checkout is not available.",
        );
      }
      if (code === "timeout") {
        throw new ToolFailure(code, "The runner read timed out.", true);
      }
      if (code === "invalid_input" || code === "forbidden" || code === "limit") {
        throw new ToolFailure(code, "The runner refused the read.", error.error.retryable);
      }
    }
    throw new ToolFailure("upstream", "The runner did not confirm the read.", true);
  }
}

const readCheckouts = new WeakMap<
  object,
  { sessionId: string; issueId: string; proof: ReadCheckoutProof }
>();

export function runnerReadCheckout(prepared: object, sessionId: string, issueId: string) {
  const saved = readCheckouts.get(prepared);
  return saved?.sessionId === sessionId && saved.issueId === issueId ? saved.proof : undefined;
}

/** An existing read-only checkout is borrowed, never created, moved or removed. */
export class RunnerReadOnlyWorkspace implements WorkerWorkspace {
  readonly #sessions = new Map<string, Scope>();
  readonly #client: Pick<RunnerClient, "call">;
  readonly #readHead: (input: WorkspacePrepare) => Promise<string | ReadCheckoutProof>;
  readonly #probe: () => Promise<RunnerHealth>;

  constructor(options: {
    client: Pick<RunnerClient, "call">;
    readHead: (input: WorkspacePrepare) => Promise<string | ReadCheckoutProof>;
    probe: () => Promise<RunnerHealth>;
  }) {
    this.#client = options.client;
    this.#readHead = options.readHead;
    this.#probe = options.probe;
  }

  async prepare(input: WorkspacePrepare, signal: AbortSignal): Promise<{ head: string }> {
    return this.#prepare(input, signal);
  }

  async borrowSavedReadCheckout(
    board: Board,
    owner: ReadOwner & { projectId: string; sessionId: string; checkout: ReadCheckoutProof },
    signal: AbortSignal,
  ): Promise<{ head: string }> {
    const { projectId, sessionId, checkout } = owner;
    const proof = { ...checkout };
    const row = board.getSession(sessionId);
    const check = () => {
      owner.assert();
      const current = board.getSession(sessionId);
      const issue = current && board.getIssue(current.issueId);
      const project = board.getProject(projectId);
      if (
        !current ||
        current.issueId !== row?.issueId ||
        current.writes ||
        !OPEN_SESSION_STATES.some((state) => state === current.state) ||
        current.branch !== null ||
        issue?.projectId !== projectId ||
        !project ||
        projectSettings(project).repo !== proof.repository ||
        !/^[0-9a-f]{64}$/u.test(proof.head)
      )
        throw new ToolFailure("conflict", "Saved read checkout scope changed.");
    };
    check();
    if (!row) throw new ToolFailure("conflict", "Saved read checkout scope changed.");
    return this.#prepare(
      { sessionId, issueId: row.issueId, branch: null, baseRef: proof.head },
      signal,
      { proof, check },
    );
  }

  async #prepare(
    input: WorkspacePrepare,
    signal: AbortSignal,
    saved?: { proof: ReadCheckoutProof; check: () => void },
  ): Promise<{ head: string }> {
    checkSession(input.sessionId);
    if (!/^iss_[0-9A-Za-z]{1,64}$/u.test(input.issueId)) {
      throw new ToolFailure("invalid_input", "Invalid Worker issue ID.");
    }
    if (
      input.branch !== null ||
      input.resumeFrom !== undefined ||
      (input.unpushedRefs?.length ?? 0) !== 0
    ) {
      throw new ToolFailure(
        "forbidden",
        "The runner adapter cannot prepare or restore a writable workspace.",
      );
    }
    if (this.#sessions.has(input.sessionId)) {
      throw new ToolFailure("conflict", "The Worker already has a runner checkout.");
    }
    signal.throwIfAborted();
    const scope: Scope = { issueId: input.issueId };
    this.#sessions.set(input.sessionId, scope);
    const check = () => {
      signal.throwIfAborted();
      saved?.check();
      if (this.#sessions.get(input.sessionId) !== scope) {
        throw new ToolFailure(
          "conflict",
          "The runner checkout is no longer reserved for this session.",
        );
      }
    };
    try {
      const health = await this.#probe();
      check();
      if (health.status !== "ready" || !health.readOnlyWorkspaces) {
        throw new ToolFailure("upstream", "The runner cannot verify detached read-only checkouts.");
      }
      const read = saved?.proof ?? (await this.#readHead(input));
      const head = typeof read === "string" ? read : read.head;
      check();
      try {
        validateSha(head);
      } catch {
        throw new ToolFailure("upstream", "The repository did not return an exact commit.");
      }
      // The guard and read execute together on the runner. Require a proof even
      // after the health check, e.g. if the runner was downgraded meanwhile.
      const confirmed = await readRunner(() =>
        this.#client.call({
          issueId: input.issueId,
          sessionId: input.sessionId,
          tool: "git_status",
          input: {},
          expectedDetachedHead: head,
        }),
      );
      check();
      if (saved && confirmed.detachedHead !== head)
        throw new ToolFailure("conflict", "Stored detached checkout could not be verified.");
      scope.head = head;
      const prepared = { head };
      if (
        typeof read !== "string" &&
        confirmed.detachedHead === head &&
        /^[0-9a-f]{64}$/u.test(head)
      ) {
        readCheckouts.set(prepared, {
          sessionId: input.sessionId,
          issueId: input.issueId,
          proof: Object.freeze({ repository: read.repository, head: confirmed.detachedHead }),
        });
      }
      return prepared;
    } catch (error) {
      if (this.#sessions.get(input.sessionId) === scope) this.#sessions.delete(input.sessionId);
      throw error;
    }
  }

  /** Inspect the operator-staged checkout; never resolve a branch or acquire a tool borrow. */
  async verifySavedReadCheckout(
    board: Board,
    input: { projectId: string; sessionId: string },
    proof: ReadCheckoutProof,
    signal: AbortSignal,
  ): Promise<boolean> {
    const row = board.getSession(input.sessionId);
    const issue = row === undefined ? undefined : board.getIssue(row.issueId);
    const project = board.getProject(input.projectId);
    if (
      !row ||
      row.writes ||
      row.branch !== null ||
      !issue ||
      issue.projectId !== input.projectId ||
      !project ||
      projectSettings(project).repo !== proof.repository ||
      !/^[0-9a-f]{64}$/u.test(proof.head) ||
      this.#sessions.has(input.sessionId)
    )
      return false;
    try {
      signal.throwIfAborted();
      checkSession(input.sessionId);
      if (!/^iss_[0-9A-Za-z]{1,64}$/u.test(issue.id)) return false;
      const health = await this.#probe();
      signal.throwIfAborted();
      if (health.status !== "ready" || !health.readOnlyWorkspaces) return false;
      const result = await readRunner(() =>
        this.#client.call({
          issueId: issue.id,
          sessionId: input.sessionId,
          tool: "git_status",
          input: {},
          expectedDetachedHead: proof.head,
        }),
      );
      return (
        !signal.aborted &&
        !this.#sessions.has(input.sessionId) &&
        result.detachedHead === proof.head
      );
    } catch {
      return false;
    }
  }

  async discardPreparation(sessionId: string): Promise<void> {
    checkSession(sessionId);
    // Invalidate an in-flight, read-only borrow. No remote preparation was
    // started, so there is no issue-scoped workspace to reset or remove.
    this.#sessions.delete(sessionId);
  }

  async stopAll(sessionId: string): Promise<{ stopped: number }> {
    await this.discardPreparation(sessionId);
    // No tools that spawn tracked processes are admitted by this adapter.
    // The Worker loop still waits for its pending read to settle.
    return { stopped: 0 };
  }

  async call(sessionId: string, tool: WorkerToolName, input: unknown): Promise<unknown> {
    checkSession(sessionId);
    if (isCheckpointTool(tool) || !READ_TOOLS.has(tool)) {
      throw new ToolFailure("forbidden", "This runner checkout is read-only.");
    }
    const scope = this.#sessions.get(sessionId);
    if (scope?.head === undefined) {
      throw new ToolFailure("conflict", "The Worker has no verified runner checkout.");
    }
    const { result } = await readRunner(() =>
      this.#client.call({
        issueId: scope.issueId,
        sessionId,
        tool,
        input,
        expectedDetachedHead: scope.head,
      }),
    );
    if (this.#sessions.get(sessionId) !== scope) {
      throw new ToolFailure("conflict", "The Worker no longer owns this read checkout.");
    }
    return result;
  }
}

export async function resolveReadHead(
  board: Board,
  repo: RepoHost,
  input: WorkspacePrepare,
): Promise<ReadCheckoutProof> {
  const session = board.getSession(input.sessionId);
  const issue = board.getIssue(input.issueId);
  const project = issue === undefined ? undefined : board.getProject(issue.projectId);
  if (
    session?.issueId !== input.issueId ||
    session.writes ||
    session.branch !== null ||
    issue === undefined ||
    project === undefined
  ) {
    throw new ToolFailure(
      "forbidden",
      "The runner checkout does not match the read-only Worker session.",
    );
  }
  const settings = projectSettings(project);
  const base = settings.baseBranch ?? "main";
  if (input.baseRef !== base || (input.readBranch ?? null) !== issue.branch) {
    throw new ToolFailure("forbidden", "The runner checkout scope has changed.");
  }
  const branch = input.readBranch ?? base;
  const repository = projectRepo(project);
  const head = await hostCall(async () => {
    validateBranch(branch);
    return repo.branchHead(repository, branch);
  });
  if (head === null) {
    throw new ToolFailure("not_found", "The Worker could not find the configured branch head.");
  }
  return { repository, head };
}
