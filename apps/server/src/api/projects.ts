import type { Hono } from "hono";
import type { Engine } from "../engine.js";
import type { ApiEnv } from "./app.js";

export function registerProjectRoutes(app: Hono<ApiEnv>, engine: Engine): void {
  app.get("/api/projects", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json({ projects: engine.listProjectsFor(c.get("personId")) });
  });
}
