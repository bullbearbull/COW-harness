import { createHash } from "node:crypto";
import type { RoleChoices } from "@cow-harness/policy";
import {
  type AssignmentTarget,
  type Effort,
  type ModelAssignmentChange,
  RoleId,
  type RoleSpec,
} from "@cow-harness/protocol";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Board } from "../board.js";
import type { Clock } from "../clock.js";
import type { Db } from "../db/open.js";
import { modelAssignment, modelGroup, providerAccount } from "../db/schema.js";
import type { EventLog } from "../events/log.js";
import type { IdGenerator } from "../ids.js";
import { roleSpec } from "../settings.js";
import { notFound, ToolFailure } from "../tools/errors.js";
import type { ModelCatalog } from "./connector.js";

import {
  BALANCE_PROVIDER,
  BALANCE_REFRESH_COOLDOWN_MS,
  BALANCE_UNAVAILABLE,
  readProviderBalance,
} from "./provider-balance.js";

const accountFields = {
  provider: providerAccount.provider,
  balanceSource: providerAccount.balanceSource,
  lastBalance: providerAccount.lastBalance,
  checkedAt: providerAccount.checkedAt,
};

interface ProviderAccountView {
  provider: string;
  balanceSource: BalanceSource;
  lastBalance: number | null;
  checkedAt: string | null;
}

function presentAccount(account: ProviderAccountView): ProviderAccountView {
  return account.balanceSource === "counted"
    ? { ...account, lastBalance: null, checkedAt: null }
    : account;
}

interface BalanceSample {
  lastBalance: number;
  checkedAt: string;
}

interface BalanceJoiner {
  result: Promise<ProviderAccountView>;
  invalidated: boolean;
}

interface BalanceFlight {
  sample: Promise<BalanceSample>;
  projects: Map<string, BalanceJoiner>;
}

const TURN_TARGETS = ["coordinator", "orchestrator"] as const;
type TurnTarget = (typeof TURN_TARGETS)[number];

export interface AssignmentDefaults {
  coordinator: string;
  orchestrator: string;
  orchestratorEffort?: Effort;
}

export interface Assignment {
  model: string;
  effort: Effort | null;
}

export interface AssignmentConfirmation {
  target: AssignmentTarget;
  from: Assignment;
}

export interface AssignmentChangeRecord extends AssignmentConfirmation {
  to: Assignment;
}

export interface GroupInput {
  name: string;
  targets: AssignmentTarget[];
}

export type BalanceSource = "provider_api" | "counted";

export const DEFAULT_GROUP_ID = "workers";

interface Dependencies {
  db: Db;
  log: EventLog;
  board: Board;
  ids: IdGenerator;
  clock: Clock;
  catalog: ModelCatalog;
  defaults: AssignmentDefaults;
}

/** Project model choices, without provider credentials (02 R17, 05 §1). */
export class ModelAssignments {
  readonly #deps: Dependencies;

  constructor(deps: Dependencies) {
    this.#deps = deps;
  }

  #role(role: RoleId): RoleSpec | undefined {
    const actor = this.#deps.board.getWorkerByRole(role);
    return actor === undefined ? undefined : roleSpec(actor);
  }

  targets(_projectId: string): AssignmentTarget[] {
    return [
      "coordinator",
      "orchestrator",
      ...RoleId.options.filter((role) => this.#role(role) !== undefined),
    ];
  }

  #row(projectId: string, target: AssignmentTarget) {
    return this.#deps.db
      .select()
      .from(modelAssignment)
      .where(and(eq(modelAssignment.projectId, projectId), eq(modelAssignment.target, target)))
      .get();
  }

  #turnDefault(target: TurnTarget): Assignment {
    const { defaults } = this.#deps;
    return {
      model: defaults[target],
      effort: target === "orchestrator" ? (defaults.orchestratorEffort ?? null) : null,
    };
  }

  #current(
    target: AssignmentTarget,
    stored: typeof modelAssignment.$inferSelect | undefined,
  ): Assignment | undefined {
    if (stored !== undefined) return { model: stored.model, effort: stored.effort };
    if (target === "coordinator" || target === "orchestrator") return this.#turnDefault(target);
    const role = this.#role(target);
    return role === undefined
      ? undefined
      : { model: role.defaultModel, effort: role.effort.default };
  }

  current(projectId: string, target: AssignmentTarget): Assignment | undefined {
    return this.#current(target, this.#row(projectId, target));
  }

  /** A turn may fall back without rewriting the saved assignment. */
  forTurn(projectId: string, target: TurnTarget): Assignment {
    const saved = this.current(projectId, target);
    return saved !== undefined && this.#isRegistered(saved.model)
      ? saved
      : this.#turnDefault(target);
  }

  /** One startup diagnostic per role and missing model, even across projects. */
  staleTurnAssignments() {
    return this.#deps.db
      .selectDistinct({ target: modelAssignment.target, model: modelAssignment.model })
      .from(modelAssignment)
      .where(inArray(modelAssignment.target, TURN_TARGETS))
      .orderBy(modelAssignment.target, modelAssignment.model)
      .all()
      .filter(({ model }) => !this.#isRegistered(model));
  }

  roleChoices(projectId: string, spec: RoleSpec): RoleChoices {
    const assignment = this.current(projectId, spec.id);
    return {
      defaultModel: assignment?.model ?? spec.defaultModel,
      fallbackModels: spec.fallbackModels,
      effort: { default: assignment?.effort ?? spec.effort.default, allowed: spec.effort.allowed },
    };
  }

  #isRegistered(name: string): boolean {
    return Object.hasOwn(this.#deps.catalog, name);
  }

  list(projectId: string) {
    return this.targets(projectId).flatMap((target) => {
      const stored = this.#row(projectId, target);
      const current = this.#current(target, stored);
      if (current === undefined) return [];
      const registered = this.#isRegistered(current.model);
      return [
        {
          target,
          ...current,
          effortSupported: registered && this.#deps.catalog[current.model]?.effort === true,
          registered,
          stale: stored !== undefined && !registered,
          changedBy: stored?.changedBy ?? null,
          changedAt: stored?.changedAt ?? null,
        },
      ];
    });
  }

  #groupTargets(projectId: string, groupId: string) {
    if (groupId === DEFAULT_GROUP_ID) {
      return RoleId.options.filter((role) => this.#role(role) !== undefined);
    }
    const group = this.#storedGroup(projectId, groupId);
    const known = new Set(this.targets(projectId));
    return group.targets.filter((target) => known.has(target));
  }

  change(
    projectId: string,
    personId: string,
    change: ModelAssignmentChange,
    confirm?: AssignmentConfirmation[],
  ): { applied: boolean; changes: AssignmentChangeRecord[] } {
    const { db, log, ids, clock } = this.#deps;
    return log.transaction(() => {
      const targets =
        change.scope === "one"
          ? [change.target]
          : change.scope === "group"
            ? this.#groupTargets(projectId, change.groupId)
            : this.targets(projectId);
      const previewConflict = () =>
        new ToolFailure(
          "conflict",
          "The affected assignments changed since the preview; preview again.",
        );
      const agreed =
        confirm === undefined
          ? undefined
          : new Map(confirm.map(({ target, from }) => [target, from]));
      if (agreed && agreed.size !== confirm?.length) throw previewConflict();
      const changes: AssignmentChangeRecord[] = [];
      const invalidEfforts: string[] = [];
      for (const target of targets) {
        const from = this.current(projectId, target);
        if (from === undefined) throw notFound(`Role ${target}`);
        if (change.scope === "model" && from.model !== change.from) continue;
        const to: Assignment =
          change.scope === "model"
            ? { model: change.to, effort: from.effort }
            : {
                model: change.model ?? from.model,
                effort: target === "coordinator" ? null : (change.effort ?? from.effort),
              };
        if (from.model !== to.model || from.effort !== to.effort) {
          const expected = agreed?.get(target);
          if (agreed && (expected?.model !== from.model || expected.effort !== from.effort))
            throw previewConflict();
          changes.push({ target, from, to });
        }
        if (!this.#isRegistered(to.model)) {
          throw new ToolFailure(
            "invalid_input",
            `Model "${to.model}" is not registered with the model connector.`,
          );
        }
        if (
          target !== "coordinator" &&
          target !== "orchestrator" &&
          to.effort !== null &&
          this.#role(target)?.effort.allowed.includes(to.effort) !== true
        ) {
          invalidEfforts.push(`Role ${target} does not allow effort ${to.effort}.`);
        }
      }
      if (agreed && agreed.size !== changes.length) throw previewConflict();
      if (invalidEfforts.length > 0)
        throw new ToolFailure("invalid_input", invalidEfforts.join(" "));
      if (change.scope === "model" && confirm === undefined) return { applied: false, changes };
      const changedAt = clock.iso();
      for (const { target, to } of changes) {
        const values = { ...to, changedAt, changedBy: personId };
        db.insert(modelAssignment)
          .values({ id: ids.next("mas"), projectId, target, ...values })
          .onConflictDoUpdate({
            target: [modelAssignment.projectId, modelAssignment.target],
            set: values,
          })
          .run();
      }
      if (changes.length > 0) {
        log.append({
          projectId,
          threadId: null,
          type: "model.assignment",
          actor: { kind: "human", id: personId },
          trust: "principal",
          ts: changedAt,
          payload: { change, changes },
        });
      }
      return { applied: true, changes };
    });
  }

  groups(projectId: string) {
    const groups = this.#deps.db
      .select()
      .from(modelGroup)
      .where(eq(modelGroup.projectId, projectId))
      .orderBy(modelGroup.id)
      .all();
    return [
      {
        id: DEFAULT_GROUP_ID,
        name: "All Workers",
        targets: this.#groupTargets(projectId, DEFAULT_GROUP_ID),
        builtIn: true,
      },
      ...groups.map(({ id, name, targets }) => ({ id, name, targets, builtIn: false })),
    ];
  }

  #storedGroup(projectId: string, id: string) {
    const group = this.#deps.db
      .select()
      .from(modelGroup)
      .where(and(eq(modelGroup.projectId, projectId), eq(modelGroup.id, id)))
      .get();
    if (group === undefined) throw notFound(`Model group ${id}`);
    return group;
  }

  #groupName(projectId: string, input: string, exceptId?: string): string {
    const name = input.trim();
    if (name === "") throw new ToolFailure("invalid_input", "A model group name is required.");
    if (
      this.groups(projectId).some(
        (group) => group.id !== exceptId && group.name.trim().toLowerCase() === name.toLowerCase(),
      )
    ) {
      throw new ToolFailure("conflict", "A model group with this name already exists.");
    }
    return name;
  }

  createGroup(projectId: string, personId: string, { name, targets }: GroupInput, key?: string) {
    const { db, board, log, ids } = this.#deps;
    const input = { name: name.trim(), targets: [...new Set(targets)] };
    const scope = `api.model-group.create:${projectId}`;
    const hash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    return log.transaction(() => {
      const earlier = key === undefined ? undefined : board.findIdempotent(personId, scope, key);
      if (earlier !== undefined) {
        if (earlier.inputHash !== hash)
          throw new ToolFailure(
            "conflict",
            "This idempotency key was used for a different model group.",
          );
        const id = earlier.result.groupId;
        if (typeof id !== "string")
          throw new ToolFailure("upstream", "The saved model group is unavailable.");
        return { id, ...input, builtIn: false as const };
      }
      const group = {
        id: ids.next("grp"),
        name: this.#groupName(projectId, input.name),
        targets: input.targets,
      };
      db.insert(modelGroup)
        .values({ projectId, ...group })
        .run();
      const result = { ...group, builtIn: false as const };
      if (key !== undefined)
        board.saveIdempotent(personId, scope, key, hash, { groupId: group.id });
      return result;
    });
  }

  updateGroup(projectId: string, id: string, { name, targets }: GroupInput) {
    if (id === DEFAULT_GROUP_ID)
      throw new ToolFailure("forbidden", "The built-in model group cannot be changed.");
    return this.#deps.log.transaction(() => {
      this.#storedGroup(projectId, id);
      const values = { name: this.#groupName(projectId, name, id), targets: [...new Set(targets)] };
      this.#deps.db
        .update(modelGroup)
        .set(values)
        .where(and(eq(modelGroup.projectId, projectId), eq(modelGroup.id, id)))
        .run();
      return { id, ...values, builtIn: false };
    });
  }

  deleteGroup(projectId: string, id: string): void {
    if (id === DEFAULT_GROUP_ID)
      throw new ToolFailure("forbidden", "The built-in model group cannot be deleted.");
    this.#storedGroup(projectId, id);
    this.#deps.db
      .delete(modelGroup)
      .where(and(eq(modelGroup.projectId, projectId), eq(modelGroup.id, id)))
      .run();
  }

  // The server resolves one pay-as-you-go key. Never use its value as a cache key.
  #balanceFlight?: BalanceFlight;
  #nextBalanceAttemptAt = Number.NEGATIVE_INFINITY;

  accounts(projectId: string) {
    return this.#deps.db
      .select(accountFields)
      .from(providerAccount)
      .where(eq(providerAccount.projectId, projectId))
      .orderBy(providerAccount.provider)
      .all()
      .map(presentAccount);
  }

  saveAccount(projectId: string, provider: string, balanceSource: BalanceSource) {
    if (balanceSource === "provider_api" && provider !== BALANCE_PROVIDER) {
      throw new ToolFailure("invalid_input", BALANCE_UNAVAILABLE);
    }
    const account = this.#deps.db
      .insert(providerAccount)
      .values({ id: this.#deps.ids.next("pac"), projectId, provider, balanceSource })
      .onConflictDoUpdate({
        target: [providerAccount.projectId, providerAccount.provider],
        set: {
          balanceSource,
          // A switch back to provider mode starts unmeasured, even after restart.
          ...(balanceSource === "provider_api"
            ? {
                lastBalance: sql`case when ${providerAccount.balanceSource} = 'counted' then null else ${providerAccount.lastBalance} end`,
                checkedAt: sql`case when ${providerAccount.balanceSource} = 'counted' then null else ${providerAccount.checkedAt} end`,
              }
            : {}),
        },
      })
      .returning(accountFields)
      .get();
    if (provider === BALANCE_PROVIDER && balanceSource === "counted") {
      const joiner = this.#balanceFlight?.projects.get(projectId);
      if (joiner) joiner.invalidated = true;
    }
    return presentAccount(account);
  }

  refreshAccount(projectId: string, provider: string) {
    if (provider !== BALANCE_PROVIDER) {
      throw new ToolFailure("invalid_input", BALANCE_UNAVAILABLE);
    }
    const scope = and(
      eq(providerAccount.projectId, projectId),
      eq(providerAccount.provider, provider),
    );
    const account = this.#deps.db.select(accountFields).from(providerAccount).where(scope).get();
    if (!account) throw notFound("Provider account");
    if (account.balanceSource !== "provider_api") {
      throw new ToolFailure("conflict", "Select Provider API before refreshing the balance.");
    }

    let flight = this.#balanceFlight;
    if (!flight) {
      const now = this.#deps.clock.now();
      if (now < this.#nextBalanceAttemptAt) {
        throw new ToolFailure(
          "conflict",
          "Provider balance was requested recently. Try again shortly.",
          true,
        );
      }
      this.#nextBalanceAttemptAt = now + BALANCE_REFRESH_COOLDOWN_MS;
      flight = {
        sample: readProviderBalance().then((lastBalance) => ({
          lastBalance,
          checkedAt: this.#deps.clock.iso(),
        })),
        projects: new Map(),
      };
      this.#balanceFlight = flight;
    }

    const joined = flight.projects.get(projectId);
    if (joined) {
      if (joined.invalidated)
        throw new ToolFailure("conflict", "The provider balance source changed.");
      return joined.result;
    }
    const joiner: BalanceJoiner = {
      invalidated: false,
      result: flight.sample
        .then((sample) => {
          if (joiner.invalidated) {
            throw new ToolFailure("conflict", "The provider balance source changed.");
          }
          const updated = this.#deps.db
            .update(providerAccount)
            .set(sample)
            .where(and(scope, eq(providerAccount.balanceSource, "provider_api")))
            .returning(accountFields)
            .get();
          if (!updated) throw notFound("Provider account");
          return presentAccount(updated);
        })
        .finally(() => {
          flight.projects.delete(projectId);
          if (flight.projects.size === 0) this.#balanceFlight = undefined;
        }),
    };
    flight.projects.set(projectId, joiner);
    return joiner.result;
  }
}
