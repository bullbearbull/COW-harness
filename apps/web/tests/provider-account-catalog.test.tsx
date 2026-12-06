import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "../src/api/client";
import type { CatalogModel, ProviderAccount } from "../src/api/models";
import { ModelsPanel } from "../src/components/models/ModelsPanel";

afterEach(cleanup);

const ready = [
  {
    name: "B",
    modelId: "b",
    provider: "beta.chat",
    adapter: "beta",
    local: false,
    effort: false,
    available: true,
  },
  { name: "A", modelId: "a", provider: "alpha", effort: false, available: true },
  { name: "Another A", modelId: "a2", provider: "alpha", effort: false, available: true },
  {
    name: "StepFun",
    modelId: "s",
    provider: "stepfun.chat",
    adapter: "stepfun",
    effort: false,
    available: true,
  },
  { name: "Local", modelId: "l", provider: "local", local: true, effort: false, available: true },
  { name: "Disabled", modelId: "d", provider: "disabled", effort: false, available: false },
  { name: "Legacy", modelId: "x", provider: "unknown", effort: false },
] satisfies Array<CatalogModel & { adapter?: string }>;

function mount(catalog: CatalogModel[] | null, accounts: ProviderAccount[] = []) {
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const path = String(input).split("/").at(-1);
    switch (path) {
      case "models":
        return catalog === null
          ? Response.json({ error: { message: "Fixture catalog failure" } }, { status: 503 })
          : Response.json({ models: catalog });
      case "model-assignments":
        return Response.json({ assignments: [] });
      case "model-groups":
        return Response.json({ groups: [] });
      case "role-budgets":
        return Response.json({ budgets: [] });
      case "provider-accounts":
        return Response.json({ accounts });
      case "beta":
        expect(init?.method).toBe("PUT");
        return Response.json({
          account: {
            provider: "beta",
            balanceSource: "counted",
            lastBalance: null,
            checkedAt: null,
          },
        });
      default:
        return new Response(null, { status: 404 });
    }
  });
  const api = new ApiClient({ baseUrl: "", token: "fixture", projectId: "project-1" }, fetchImpl);
  render(<ModelsPanel api={api} revision={0} usage={new Map()} />);
  return fetchImpl;
}

function accountTable() {
  return within(screen.getByRole("region", { name: "Provider accounts" }));
}

it("lists configured remote providers once and saves a default row through the existing PUT", async () => {
  const fetchImpl = mount(ready);
  const button = await screen.findByRole("button", { name: "Save counted usage for beta" });
  expect(
    accountTable()
      .getAllByRole("rowheader")
      .map((cell) => cell.textContent),
  ).toEqual(["alpha", "beta", "stepfun"]);
  for (const name of ["alpha", "beta", "stepfun"]) {
    const row = accountTable().getByRole("row", { name: new RegExp(`^${name} `) });
    expect(within(row).getByRole<HTMLSelectElement>("combobox").value).toBe("counted");
    expect(within(row).getAllByText("—")).toHaveLength(2);
  }
  fireEvent.click(button);
  await vi.waitFor(() =>
    expect(screen.queryByRole("button", { name: "Save counted usage for beta" })).toBeNull(),
  );
  const writes = fetchImpl.mock.calls.filter(([, options]) => options?.method === "PUT");
  expect(writes).toEqual([
    [
      "/api/projects/project-1/provider-accounts/beta",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ balanceSource: "counted" }),
      }),
    ],
  ]);
});

it("prefers saved rows and keeps StepFun balance and refresh behavior", async () => {
  mount(ready, [
    { provider: "alpha", balanceSource: "counted", lastBalance: null, checkedAt: null },
    {
      provider: "stepfun",
      balanceSource: "provider_api",
      lastBalance: 3,
      checkedAt: "2026-12-06T00:00:00Z",
    },
  ]);
  await screen.findByRole("rowheader", { name: "beta" });
  expect(
    accountTable()
      .getAllByRole("rowheader")
      .map((cell) => cell.textContent),
  ).toEqual(["alpha", "beta", "stepfun"]);
  expect(screen.queryByRole("button", { name: "Save counted usage for alpha" })).toBeNull();
  expect(
    screen.getByRole<HTMLSelectElement>("combobox", { name: "Balance source for stepfun" }).value,
  ).toBe("provider_api");
  expect(screen.getByText("3 (currency unconfirmed)")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Refresh balance" })).toBeTruthy();
});

it("falls back to saved accounts and StepFun when the catalog fails", async () => {
  mount(null, [
    { provider: "other", balanceSource: "counted", lastBalance: null, checkedAt: null },
  ]);
  await screen.findByText(/Model catalog could not be loaded/);
  await screen.findByRole("rowheader", { name: "other" });
  expect(
    accountTable()
      .getAllByRole("rowheader")
      .map((cell) => cell.textContent),
  ).toEqual(["other", "stepfun"]);
});
