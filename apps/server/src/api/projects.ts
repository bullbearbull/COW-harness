import { isDeepStrictEqual } from "node:util";
import { eq } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import { project as projectTable } from "../db/schema.js";
import type { Engine } from "../engine.js";
import { ProjectBudget, StoredProjectBudget } from "../settings.js";
import { ToolFailure } from "../tools/errors.js";
import { budgetThreshold, projectBudgetView } from "../workers/project-budget.js";
import {
  BudgetHeldCancel,
  BudgetResume,
  resumeBudgetView,
  resumeProjectBudget,
} from "../workers/project-budget-resume.js";
import type { ApiEnv } from "./app.js";
import { parse, readJson } from "./input.js";

const BudgetWrite = z.strictObject({
  config: ProjectBudget,
  previous: StoredProjectBudget.nullable(),
});

export function registerProjectRoutes(app: Hono<ApiEnv>, engine: Engine): void {
  app.get("/api/projects", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ projects: engine.listProjectsFor(c.get("personId")) });
  });
  app.get("/api/projects/:projectId/budget", (c) => {
    const project = engine.board.getProject(c.req.param("projectId"));
    if (project?.ownerId !== c.get("personId"))
      throw new ToolFailure("forbidden", "Only the project's owner can read project budget state.");
    c.header("Cache-Control", "no-store");
    return c.json(resumeBudgetView(engine, project));
  });
  app.post("/api/projects/:projectId/budget/resume", async (c) => {
    c.header("Cache-Control", "no-store");
    const id = c.req.param("projectId");
    const owner = c.get("personId");
    if (engine.board.getProject(id)?.ownerId !== owner)
      throw new ToolFailure("forbidden", "Only the project's owner can resume its budget.");
    const input = parse(BudgetResume, await readJson(c.req.raw, { maxBytes: 4096 }));
    const result = resumeProjectBudget(engine, id, owner, input);
    if (!result.ok) return c.json(result.view, 409);
    engine.resumeBudgetDispatches(id);
    return c.json(result.view);
  });
  app.post("/api/projects/:projectId/budget/held/:sessionId/cancel", async (c) => {
    c.header("Cache-Control", "no-store");
    const id = c.req.param("projectId"),
      owner = c.get("personId");
    if (engine.board.getProject(id)?.ownerId !== owner)
      throw new ToolFailure("forbidden", "Only the project's owner can cancel its held session.");
    const input = parse(BudgetHeldCancel, await readJson(c.req.raw, { maxBytes: 4096 }));
    const result = await engine.cancelBudgetHeldRead({
      id,
      sessionId: c.req.param("sessionId"),
      owner,
      input,
    });
    return c.json(result.view, result.ok ? 200 : 409);
  });
  app.put("/api/projects/:projectId/budget", async (c) => {
    c.header("Cache-Control", "no-store");
    const id = c.req.param("projectId");
    const ownerId = c.get("personId");
    const requireOwner = () => {
      const project = engine.board.getProject(id);
      if (!project || project.ownerId !== ownerId)
        throw new ToolFailure("forbidden", "Only the project's owner can change its budget.");
      return project;
    };
    requireOwner();
    const { config, previous } = parse(BudgetWrite, await readJson(c.req.raw, { maxBytes: 4096 }));
    return engine.log.transaction(() => {
      const project = requireOwner();
      const saved = StoredProjectBudget.optional().safeParse(project.settings.budget);
      if (!saved.success || !isDeepStrictEqual(saved.data ?? null, previous))
        throw new ToolFailure("conflict", "The saved budget changed. Reload it before saving.");

      const settings = { ...project.settings, budget: config };
      const view = projectBudgetView(engine.database, { ...project, settings }, engine.clock.now());
      if (view.usage === null)
        throw new ToolFailure("invalid_input", "The UTC reset schedule has no current cycle.");
      if (view.usage.thresholdReached) {
        const threshold = budgetThreshold(config.allowance, view.usage.thresholdPercent);
        const message = `Current usage (${view.usage.knownUsed}) already reaches the stop threshold (${threshold} ${config.unit}).`;
        return c.json(
          {
            error: { code: "conflict", message, retryable: false },
            usage: view.usage,
            threshold,
          },
          409,
        );
      }
      engine.database.db
        .update(projectTable)
        .set({ settings })
        .where(eq(projectTable.id, id))
        .run();
      return c.json(resumeBudgetView(engine, { ...project, settings }));
    }, "immediate");
  });
}
