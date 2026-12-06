import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ApiClient } from "../src/api/client";
import { ModelsPanel } from "../src/components/models/ModelsPanel";

const DAY_MS = 86_400_000;
const usage = new Map();
const show = "Show usage history";
const hide = "Hide usage history";

afterEach(cleanup);

function fixture(projectId: string) {
  const reads: URL[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input), "https://fixture.invalid");
    const route = url.pathname.slice(`/api/projects/${projectId}`.length);
    switch (route) {
      case "/models":
        return Response.json({ models: [], providerAdapters: [] });
      case "/model-assignments":
        return Response.json({ assignments: [], mode: "pure_harness" });
      case "/model-groups":
        return Response.json({ groups: [] });
      case "/provider-accounts":
        return Response.json({ accounts: [] });
      case "/role-budgets":
        return Response.json({ budgets: [] });
      case "/usage":
      case "/usage/errors": {
        reads.push(url);
        const from = url.searchParams.get("from");
        const to = url.searchParams.get("to");
        return Response.json(
          route === "/usage"
            ? { from, to, rows: [], truncated: false }
            : { from, to, errors: [], nextCursor: null },
        );
      }
      default:
        throw new Error(`Unexpected fixture route: ${route}`);
    }
  };
  const api = new ApiClient({ baseUrl: "", token: "fixture", projectId }, fetchImpl);
  const panel = () => <ModelsPanel api={api} revision={0} usage={usage} />;
  return { panel, reads };
}

function click(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

function setLabel(name: string, value: string) {
  fireEvent.change(screen.getByLabelText(name), { target: { value } });
}

function periodLength(url: URL) {
  return (
    Date.parse(url.searchParams.get("to") ?? "") - Date.parse(url.searchParams.get("from") ?? "")
  );
}

it.each(["30d", "custom"])(
  "keeps the %s period and source when reopening in one project",
  async (period) => {
    const f = fixture("project-alpha");
    render(f.panel());
    click(show);
    setLabel("Usage period", period);
    if (period === "custom") {
      setLabel("From (UTC)", "2026-07-01T10:30");
      setLabel("To (UTC)", "2026-07-02T15:00");
      click("Apply period");
    }
    setLabel("Error source", "repository_host");
    await waitFor(() => expect(f.reads.at(-1)?.searchParams.get("source")).toBe("repository_host"));
    const totals = f.reads.findLast((url) => url.pathname.endsWith("/usage"));
    const errors = f.reads.at(-1);
    expect(totals).toBeDefined();
    expect(errors).toBeDefined();
    if (period === "custom") {
      expect(totals?.searchParams.get("from")).toBe("2026-07-01T10:30:00.000Z");
      expect(totals?.searchParams.get("to")).toBe("2026-07-02T15:00:00.000Z");
    }
    click(hide);
    expect(screen.queryByRole("heading", { name: "Usage history" })).toBeNull();
    const before = f.reads.length;
    click(show);
    await waitFor(() =>
      expect(f.reads.slice(before).map((url) => url.href)).toEqual([totals?.href, errors?.href]),
    );
    expect(screen.getByLabelText<HTMLSelectElement>("Usage period").value).toBe(period);
    expect(screen.getByLabelText<HTMLSelectElement>("Error source").value).toBe("repository_host");
    if (period === "custom") {
      expect(screen.getByLabelText<HTMLInputElement>("From (UTC)").value).toBe("2026-07-01T10:30");
      expect(screen.getByLabelText<HTMLInputElement>("To (UTC)").value).toBe("2026-07-02T15:00");
    }
  },
);

it("starts with default reads when the project changes or the panel is remounted", async () => {
  const first = fixture("project-alpha");
  const second = fixture("project-beta");
  const pane = render(first.panel());
  click(show);
  setLabel("Usage period", "30d");
  setLabel("Error source", "repository_host");
  await waitFor(() =>
    expect(first.reads.at(-1)?.searchParams.get("source")).toBe("repository_host"),
  );

  pane.rerender(second.panel());
  await waitFor(() => expect(second.reads).toHaveLength(2));
  expect(second.reads.map(periodLength)).toEqual([7 * DAY_MS, 7 * DAY_MS]);
  expect(second.reads.every((url) => !url.searchParams.has("source"))).toBe(true);
  expect(screen.getByLabelText<HTMLSelectElement>("Usage period").value).toBe("7d");
  expect(screen.getByLabelText<HTMLSelectElement>("Error source").value).toBe("");

  pane.unmount();
  const before = first.reads.length;
  render(first.panel());
  click(show);
  await waitFor(() => expect(first.reads).toHaveLength(before + 2));
  expect(first.reads.slice(before).map(periodLength)).toEqual([7 * DAY_MS, 7 * DAY_MS]);
  expect(first.reads.slice(before).every((url) => !url.searchParams.has("source"))).toBe(true);
});
