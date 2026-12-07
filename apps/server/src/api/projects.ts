import type { Hono } from "hono";
import type { Engine } from "../engine.js";
import { ToolFailure } from "../tools/errors.js";
import { projectBudgetView } from "../workers/project-budget.js";
import type { ApiEnv } from "./app.js";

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
    return c.json(projectBudgetView(engine.database, project, engine.clock.now()));
  });
}
