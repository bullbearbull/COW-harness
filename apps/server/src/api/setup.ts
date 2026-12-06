import { checkSecrets } from "@cow-harness/policy";
import type { Hono } from "hono";
import { z } from "zod";
import { validateBranch } from "../../../../packages/repo-host/src/names.js";
import type { BranchProtectionStatus } from "../../../../packages/repo-host/src/types.js";
import { RepositoryChangeConflict } from "../board.js";
import type { Engine } from "../engine.js";
import { getAdapter } from "../models/adapters.js";
import type { ProviderCredentialStatus } from "../models/providers.js";
import type { RepoHost } from "../ports.js";
import { isReservedServerSecretEnv } from "../settings.js";
import { notFound, ToolFailure } from "../tools/errors.js";
import type { WriteRunnerStatus } from "../workers/runner-workspace.js";

import type { ApiEnv } from "./app.js";
import { readJson } from "./input.js";

export type SetupEnv = ApiEnv;

export interface SetupOptions {
  /** Only safe metadata exposed by the configured providers. */
  credentialStatus?: () => readonly ProviderCredentialStatus[];
  /** An authenticated read on the configured repository host; no write port. */
  branchHead?: RepoHost["branchHead"];
  defaultBranchProtection?: RepoHost["defaultBranchProtection"];
  workerWriteStatus?: () => { state: WriteRunnerStatus; detail: string };
}

const STEPS = ["owner", "repository", "providers", "assignments"] as const;
const PROTECTION_CACHE_MS = 45_000;
const PROTECTION_CACHE_SIZE = 128;
const OwnerBody = z.strictObject({
  displayName: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .refine((value) => !/\p{Cc}/u.test(value)),
});

const RepoName = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/)
  .refine((value) => !/\/(?:\.|\.\.)$/.test(value));
const BranchName = z
  .string()
  .trim()
  .max(200)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/)
  .refine(
    (value) =>
      !value.includes("..") &&
      !value.endsWith(".") &&
      !value.startsWith("refs/") &&
      value !== "HEAD" &&
      value.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock")),
  );
const RepositoryBody = z.strictObject({ repo: RepoName, baseBranch: BranchName });

async function setupBody<T extends Record<string, string>>(
  request: Request,
  schema: z.ZodType<T>,
): Promise<T> {
  const input = await readJson(request, { invalidMessage: "The setup fields are invalid." });
  const parsed = schema.safeParse(input);
  if (!parsed.success || Object.values(parsed.data).some((value) => !checkSecrets(value).ok)) {
    throw new ToolFailure("invalid_input", "The setup fields are invalid.");
  }
  return parsed.data;
}

function credentialSummary(options: SetupOptions): ProviderCredentialStatus[] {
  return [
    ...new Map(
      (options.credentialStatus?.() ?? [])
        .filter(
          ({ envName }) =>
            /^[A-Za-z_][A-Za-z0-9_]*$/.test(envName) && !isReservedServerSecretEnv(envName),
        )
        .map(({ envName, present, plan }) => {
          const preset = plan === undefined ? undefined : getAdapter(plan.id)?.plan;
          return [
            envName,
            {
              envName,
              present: present === true,
              ...(preset === undefined || plan === undefined
                ? {}
                : {
                    plan: {
                      id: preset.id,
                      termsURL: preset.termsURL,
                      enabled: plan.enabled === true,
                    },
                  }),
            },
          ];
        }),
    ).values(),
  ].sort((a, b) => a.envName.localeCompare(b.envName));
}

async function protectionSummary(
  options: SetupOptions,
  repo: string,
): Promise<BranchProtectionStatus> {
  if (options.defaultBranchProtection === undefined)
    return { status: "unknown", reason: "unsupported" };
  try {
    const result = await options.defaultBranchProtection(repo);
    if (result.status === "protected" || result.status === "unprotected") {
      const branch = result.branch;
      try {
        // This is the exact host ref, not the separately validated project base input.
        validateBranch(branch);
      } catch {
        return { status: "unknown", reason: "incomplete" };
      }
      if (!checkSecrets(branch).ok) return { status: "unknown", reason: "incomplete" };
      return {
        status: result.status,
        branch,
        pullRequestRequired:
          typeof result.pullRequestRequired === "boolean" ? result.pullRequestRequired : null,
        forcePushBlocked:
          typeof result.forcePushBlocked === "boolean" ? result.forcePushBlocked : null,
        bypassVisibility:
          result.bypassVisibility === "exceptions_visible" ? "exceptions_visible" : "unknown",
      };
    }
    if (
      result.status === "unknown" &&
      [
        "access_unavailable",
        "host_unavailable",
        "unsupported",
        "incomplete",
        "default_branch_changed",
      ].includes(result.reason)
    )
      return { status: "unknown", reason: result.reason };
  } catch {
    // Never expose transport errors, URLs, headers or raw host responses.
  }
  return { status: "unknown", reason: "host_unavailable" };
}

function setupRepository(project: { settings: { repo?: unknown; baseBranch?: unknown } }) {
  const result = RepositoryBody.safeParse({
    repo: project.settings.repo,
    baseBranch: project.settings.baseBranch,
  });
  return result.success && Object.values(result.data).every((value) => checkSecrets(value).ok)
    ? result.data
    : null;
}

export function registerSetupRoutes(app: Hono<SetupEnv>, engine: Engine, options: SetupOptions) {
  // This mount has a single configured host credential. Every caller still
  // passes project membership before it can join any repository lookup.
  type Reading = { protection: BranchProtectionStatus; checkedAt: string };
  const protectionFlights = new Map<string, Promise<Reading>>();
  const protectionCache = new Map<string, { value: Reading; expiresAt: number }>();
  async function protectionFor(repo: string) {
    // The fixed credential is scoped by this mount, not by its secret value.
    const key = repo.toLowerCase();
    const cached = protectionCache.get(key);
    if (cached !== undefined && cached.expiresAt > Date.now()) return cached.value;
    if (cached !== undefined) protectionCache.delete(key);
    let flight = protectionFlights.get(key);
    if (flight === undefined) {
      flight = protectionSummary(options, repo)
        .then((protection) => {
          const finishedAt = Date.now();
          const value = { protection, checkedAt: new Date(finishedAt).toISOString() };
          if (protection.status !== "unknown") {
            if (protectionCache.size >= PROTECTION_CACHE_SIZE) {
              const oldest = protectionCache.keys().next().value;
              if (oldest !== undefined) protectionCache.delete(oldest);
            }
            protectionCache.set(key, { value, expiresAt: finishedAt + PROTECTION_CACHE_MS });
          }
          return value;
        })
        .finally(() => protectionFlights.delete(key));
      protectionFlights.set(key, flight);
    }
    return flight;
  }
  app.get("/api/projects/:projectId/setup/repository-protection", async (c) => {
    c.header("Cache-Control", "no-store");
    const projectId = c.req.param("projectId");
    const personId = c.get("personId");
    const ownedRepository = () => {
      const project = engine.board.getProject(projectId);
      if (project?.ownerId !== personId) throw notFound("The setup repository");
      return setupRepository(project);
    };
    const repository = ownedRepository();
    if (repository === null) throw notFound("The setup repository");
    const { repo } = repository;
    const normalizedRepo = repo.toLowerCase();
    const reading = await protectionFor(repo);
    const updated = ownedRepository();
    if (updated?.repo.toLowerCase() !== normalizedRepo) throw notFound("The setup repository");
    return c.json({ repo, ...reading });
  });

  app.get("/api/setup/status", (c) => {
    c.header("Cache-Control", "no-store");
    const personId = c.get("personId");
    const projectId = c.req.query("projectId");
    const project =
      projectId === undefined
        ? engine.board.listProjects().find((row) => row.ownerId === personId)
        : engine.requireMember(projectId, personId);
    if (project === undefined) throw notFound("An owned project");

    const owner = engine.board.getActor(project.ownerId);
    const displayName =
      owner?.kind === "human" &&
      OwnerBody.safeParse({ displayName: owner.displayName }).success &&
      checkSecrets(owner.displayName).ok
        ? owner.displayName
        : "";
    const repo = setupRepository(project);
    const repositoryDeferred = options.branchHead === undefined;
    const providers = credentialSummary(options);
    const models = engine.assignments.list(project.id);
    const roleConfigured = (role: "worker" | "explore") =>
      models.some(({ target }) => target === role);
    const assignmentReady = (role: "worker" | "explore") =>
      models.some(
        ({ target, model, registered }) =>
          target === role && registered && engine.connector.isAvailable(model),
      );
    const chatReady = {
      coordinator: engine.connector.isAvailable(
        engine.assignments.forTurn(project.id, "coordinator").model,
      ),
      orchestrator: engine.connector.isAvailable(
        engine.assignments.forTurn(project.id, "orchestrator").model,
      ),
    };
    const steps = {
      owner: displayName !== "",
      repository: repositoryDeferred || repo !== null,
      providers: engine.connector.list().some(({ available }) => available),
      assignments: chatReady.coordinator && chatReady.orchestrator,
    };
    return c.json({
      steps,
      nextStep: STEPS.find((step) => !steps[step]) ?? null,
      owner: { displayName },
      repository: repo,
      repositoryProtectionAvailable: repo !== null && options.defaultBranchProtection !== undefined,
      repositoryDeferred,
      providers,
      chatReady,
      workerRoleConfigured: roleConfigured("worker"),
      ...(options.workerWriteStatus === undefined
        ? {}
        : { workerWrites: options.workerWriteStatus() }),
      workerAssignmentReady: assignmentReady("worker"),
      exploreRoleConfigured: roleConfigured("explore"),
      exploreAssignmentReady: assignmentReady("explore"),
    });
  });

  app.put("/api/projects/:projectId/setup/owner", async (c) => {
    const personId = c.get("personId");
    engine.requireMember(c.req.param("projectId"), personId);
    const { displayName } = await setupBody(c.req.raw, OwnerBody);
    engine.board.setPersonDisplayName(personId, displayName);
    return c.json({ displayName });
  });

  app.put("/api/projects/:projectId/setup/repository", async (c) => {
    const projectId = c.req.param("projectId");
    const personId = c.get("personId");
    const snapshot = ({ repo, baseBranch, baseHead }: Record<string, unknown>) =>
      JSON.stringify({ repo, baseBranch, baseHead });
    const before = snapshot(engine.requireMember(projectId, personId).settings);
    const settings = await setupBody(c.req.raw, RepositoryBody);
    if (options.branchHead === undefined) {
      throw new ToolFailure(
        "upstream",
        "The repository host is not connected yet, so the base branch could not be verified.",
      );
    }
    let sha: string | null;
    try {
      sha = await options.branchHead(settings.repo, settings.baseBranch);
    } catch {
      // Repository transports may return messages containing credentials.
      throw new ToolFailure("upstream", "Could not verify the repository base branch.", true);
    }
    if (sha === null) throw notFound("The repository base branch");
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) {
      throw new ToolFailure("upstream", "Could not verify the repository base branch.", true);
    }
    const current = engine.requireMember(projectId, personId);
    // Verification is asynchronous. Compare the recipe and its previously
    // verified head before the synchronous save, which also checks existing work.
    if (snapshot(current.settings) !== before) {
      throw new ToolFailure(
        "conflict",
        "Repository settings changed while verifying the base branch. Refresh setup and try again.",
      );
    }
    try {
      engine.board.setProjectRepository(projectId, { ...settings, baseHead: sha });
    } catch (error) {
      if (error instanceof RepositoryChangeConflict) {
        return c.json(
          { error: error.error, pendingRepositoryEffects: error.pendingRepositoryEffects },
          409,
        );
      }
      throw error;
    }
    return c.json(settings);
  });
}
