import { describe, expect, it } from "vitest";

import {
  AssignmentTarget,
  Effort,
  ModelAssignment,
  ModelAssignmentChange,
  ModelGroup,
  RoleId,
  RoleListResult,
  RoleSpec,
  roleWritesBranch,
  SessionRun,
  ToolInputs,
  WorkerCallInput,
} from "../src/index.js";

function role(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "worker",
    displayName: "Worker",
    defaultModel: "model-a",
    fallbackModels: ["model-b"],
    effort: { default: "medium", allowed: ["low", "medium", "high"] },
    tools: ["read_file", "write_file"],
    writesBranch: true,
    limits: { maxRunMinutes: 30, maxSteps: 40, maxConcurrent: 1 },
    rules: "Commit on the issue branch; do not push.",
    ...overrides,
  };
}

describe("RoleId and Effort", () => {
  it("accepts the four roles and four effort steps", () => {
    for (const id of ["worker", "explore", "search", "demo-tester"]) {
      expect(RoleId.safeParse(id).success).toBe(true);
    }
    for (const effort of ["low", "medium", "high", "max"]) {
      expect(Effort.safeParse(effort).success).toBe(true);
    }
    expect(RoleId.safeParse("reviewer").success).toBe(false);
    expect(Effort.safeParse("minimal").success).toBe(false);
  });

  it("writes a branch only for the worker role", () => {
    expect(roleWritesBranch("worker")).toBe(true);
    for (const id of ["explore", "search", "demo-tester"] as const) {
      expect(roleWritesBranch(id)).toBe(false);
    }
  });
});

describe("RoleSpec", () => {
  it("parses a complete role with an optional budget", () => {
    const parsed = RoleSpec.parse(
      role({
        limits: {
          maxRunMinutes: 30,
          maxSteps: 40,
          maxConcurrent: 1,
          budget: { unit: "usd", alertBelow: 5 },
        },
      }),
    );
    expect(parsed.id).toBe("worker");
    expect(parsed.limits.budget).toEqual({ unit: "usd", alertBelow: 5 });
  });

  it("accepts a non-worker role that does not write a branch", () => {
    expect(RoleSpec.safeParse(role({ id: "explore", writesBranch: false })).success).toBe(true);
  });

  it("rejects a spec whose writesBranch does not match its role", () => {
    expect(RoleSpec.safeParse(role({ id: "worker", writesBranch: false })).success).toBe(false);
    for (const id of ["explore", "search", "demo-tester"]) {
      expect(RoleSpec.safeParse(role({ id, writesBranch: true })).success).toBe(false);
    }
  });

  it("requires effort.default to be one of effort.allowed", () => {
    expect(
      RoleSpec.safeParse(role({ effort: { default: "max", allowed: ["low", "medium"] } })).success,
    ).toBe(false);
    expect(RoleSpec.safeParse(role({ effort: { default: "low", allowed: [] } })).success).toBe(
      false,
    );
  });

  it("requires positive limit counts", () => {
    for (const field of ["maxRunMinutes", "maxSteps", "maxConcurrent"]) {
      expect(
        RoleSpec.safeParse(
          role({ limits: { maxRunMinutes: 1, maxSteps: 1, maxConcurrent: 1, [field]: 0 } }),
        ).success,
      ).toBe(false);
    }
  });

  it("keeps tools as plain text names", () => {
    expect(RoleSpec.safeParse(role({ tools: ["any_worker_tool"] })).success).toBe(true);
    expect(RoleSpec.safeParse(role({ tools: "read_file" })).success).toBe(false);
  });
});

describe("model assignment", () => {
  it("targets the coordinator, the orchestrator or a role", () => {
    for (const target of [
      "coordinator",
      "orchestrator",
      "worker",
      "explore",
      "search",
      "demo-tester",
    ]) {
      expect(AssignmentTarget.safeParse(target).success).toBe(true);
    }
    expect(AssignmentTarget.safeParse("reviewer").success).toBe(false);
  });

  it("rejects an effort on the coordinator assignment", () => {
    expect(ModelAssignment.safeParse({ target: "coordinator", model: "m" }).success).toBe(true);
    expect(
      ModelAssignment.safeParse({ target: "coordinator", model: "m", effort: "high" }).success,
    ).toBe(false);
    expect(
      ModelAssignment.safeParse({ target: "orchestrator", model: "m", effort: "high" }).success,
    ).toBe(true);
  });

  it("requires at least one target in a group", () => {
    expect(
      ModelGroup.safeParse({ id: "g1", name: "All workers", targets: ["worker"] }).success,
    ).toBe(true);
    expect(ModelGroup.safeParse({ id: "g1", name: "Empty", targets: [] }).success).toBe(false);
  });

  it("parses the four change scopes", () => {
    const changes = [
      { scope: "one", target: "worker", model: "m2" },
      { scope: "group", groupId: "g1", effort: "high" },
      { scope: "all", model: "m3" },
      { scope: "model", from: "m1", to: "m2" },
    ];
    for (const change of changes) {
      expect(ModelAssignmentChange.safeParse(change).success).toBe(true);
    }
  });

  it("rejects a one/group/all change with neither model nor effort", () => {
    for (const change of [
      { scope: "one", target: "worker" },
      { scope: "group", groupId: "g1" },
      { scope: "all" },
    ]) {
      expect(ModelAssignmentChange.safeParse(change).success).toBe(false);
    }
  });

  it("rejects an effort for the coordinator in a one change", () => {
    expect(
      ModelAssignmentChange.safeParse({ scope: "one", target: "coordinator", effort: "high" })
        .success,
    ).toBe(false);
  });

  it("rejects a model change from and to the same model", () => {
    expect(ModelAssignmentChange.safeParse({ scope: "model", from: "m1", to: "m1" }).success).toBe(
      false,
    );
  });
});

describe("worker_call and role_list", () => {
  it("takes a role and optional model and effort", () => {
    expect(
      WorkerCallInput.safeParse({
        issueId: "iss_01JF3Q2A4B5C6D7E8F9G0H1J2K",
        role: "worker",
        model: "model-a",
        effort: "high",
        directive: "do it",
        reason: "hard task",
      }).success,
    ).toBe(true);
  });

  it("rejects a branchSlug for a role that does not write a branch", () => {
    for (const role of ["explore", "search", "demo-tester"]) {
      expect(
        WorkerCallInput.safeParse({
          issueId: "iss_01JF3Q2A4B5C6D7E8F9G0H1J2K",
          role,
          directive: "look",
          reason: "read only",
          branchSlug: "cow/feature",
        }).success,
      ).toBe(false);
    }
    expect(
      WorkerCallInput.safeParse({
        issueId: "iss_01JF3Q2A4B5C6D7E8F9G0H1J2K",
        role: "worker",
        directive: "build",
        reason: "builds",
        branchSlug: "cow/feature",
      }).success,
    ).toBe(true);
  });

  it("rejects an unknown role and a leftover workerId", () => {
    expect(
      WorkerCallInput.safeParse({
        issueId: "iss_01JF3Q2A4B5C6D7E8F9G0H1J2K",
        role: "reviewer",
        directive: "x",
        reason: "y",
      }).success,
    ).toBe(false);
    expect(
      WorkerCallInput.safeParse({
        issueId: "iss_01JF3Q2A4B5C6D7E8F9G0H1J2K",
        workerId: "act_01JF3Q2A4B5C6D7E8F9G0H1J2K",
        directive: "x",
        reason: "y",
      }).success,
    ).toBe(false);
  });

  it("renames worker_list to role_list", () => {
    expect(ToolInputs.shape).toHaveProperty("role_list");
    expect(ToolInputs.shape).not.toHaveProperty("worker_list");
  });

  it("pins the role_list result", () => {
    const limits = { maxRunMinutes: 30, maxSteps: 40, maxConcurrent: 2 };
    const result = {
      roles: [
        {
          role: "worker",
          displayName: "Worker",
          model: "model-a",
          effort: "medium",
          allowedModels: ["model-a"],
          allowedEfforts: ["low", "medium"],
          limits,
          available: true,
        },
      ],
    };
    expect(RoleListResult.safeParse(result).success).toBe(true);
    expect(
      RoleListResult.safeParse({
        roles: [{ ...result.roles[0], allowedModels: [] }],
      }).success,
    ).toBe(false);
  });
});

describe("SessionRun", () => {
  it("records the role, model and optional effort of a session", () => {
    expect(SessionRun.safeParse({ roleId: "explore", model: "model-a" }).success).toBe(true);
    expect(
      SessionRun.safeParse({ roleId: "worker", model: "model-a", effort: "max" }).success,
    ).toBe(true);
    expect(SessionRun.safeParse({ roleId: "worker" }).success).toBe(false);
  });
});
