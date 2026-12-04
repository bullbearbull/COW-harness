import type { RoleChoices } from "@cow-harness/policy";
import {
  type AssignmentTarget,
  type Effort,
  type ModelAssignmentChange,
  RoleId,
  type RoleSpec,
} from "@cow-harness/protocol";
import { and, eq, inArray } from "drizzle-orm";
import type { Board } from "../board.js";
import type { Clock } from "../clock.js";
import type { Db } from "../db/open.js";
import { modelAssignment, modelGroup, providerAccount } from "../db/schema.js";
import type { EventLog } from "../events/log.js";
import type { IdGenerator } from "../ids.js";
import { roleSpec } from "../settings.js";
import { notFound, ToolFailure } from "../tools/errors.js";
import type { ModelCatalog } from "./connector.js";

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

export interface AssignmentChangeRecord {
  target: AssignmentTarget;
  from: Assignment;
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
    confirm?: AssignmentTarget[],
  ): { applied: boolean; changes: AssignmentChangeRecord[] } {
    const { db, log, ids, clock } = this.#deps;
    return log.transaction(() => {
      const targets =
        change.scope === "one"
          ? [change.target]
          : change.scope === "group"
            ? this.#groupTargets(projectId, change.groupId)
            : this.targets(projectId);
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
        if (from.model !== to.model || from.effort !== to.effort)
          changes.push({ target, from, to });
      }
      if (invalidEfforts.length > 0)
        throw new ToolFailure("invalid_input", invalidEfforts.join(" "));
      if (change.scope === "model" && confirm === undefined) return { applied: false, changes };
      if (confirm !== undefined) {
        const agreed = new Set(confirm);
        if (agreed.size !== changes.length || changes.some(({ target }) => !agreed.has(target))) {
          throw new ToolFailure(
            "conflict",
            "The affected assignments changed since the preview; preview again.",
          );
        }
      }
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

  createGroup(projectId: string, { name, targets }: GroupInput) {
    const group = { id: this.#deps.ids.next("grp"), name, targets: [...new Set(targets)] };
    this.#deps.db
      .insert(modelGroup)
      .values({ projectId, ...group })
      .run();
    return { ...group, builtIn: false };
  }

  updateGroup(projectId: string, id: string, { name, targets }: GroupInput) {
    if (id === DEFAULT_GROUP_ID)
      throw new ToolFailure("forbidden", "The built-in model group cannot be changed.");
    this.#storedGroup(projectId, id);
    const values = { name, targets: [...new Set(targets)] };
    this.#deps.db
      .update(modelGroup)
      .set(values)
      .where(and(eq(modelGroup.projectId, projectId), eq(modelGroup.id, id)))
      .run();
    return { id, ...values, builtIn: false };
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

  accounts(projectId: string) {
    return this.#deps.db
      .select({
        provider: providerAccount.provider,
        balanceSource: providerAccount.balanceSource,
        lastBalance: providerAccount.lastBalance,
        checkedAt: providerAccount.checkedAt,
      })
      .from(providerAccount)
      .where(eq(providerAccount.projectId, projectId))
      .orderBy(providerAccount.provider)
      .all();
  }

  saveAccount(projectId: string, provider: string, balanceSource: BalanceSource) {
    return this.#deps.db
      .insert(providerAccount)
      .values({ id: this.#deps.ids.next("pac"), projectId, provider, balanceSource })
      .onConflictDoUpdate({
        target: [providerAccount.projectId, providerAccount.provider],
        set: { balanceSource },
      })
      .returning({
        provider: providerAccount.provider,
        balanceSource: providerAccount.balanceSource,
        lastBalance: providerAccount.lastBalance,
        checkedAt: providerAccount.checkedAt,
      })
      .get();
  }
}
