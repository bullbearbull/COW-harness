import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { BoardClient, type PreservedRef } from "../src/api/board";
import { ApiError } from "../src/api/client";
import { PreservedWork } from "../src/components/PreservedWork";

afterEach(cleanup);

it("shows a failed refresh and allows retry after an empty initial list", async () => {
  const api = new BoardClient({
    baseUrl: "http://localhost:8787",
    token: "fixture",
    projectId: "p",
  });
  const list = vi
    .spyOn(api, "listPreservedRefs")
    .mockResolvedValueOnce([])
    .mockRejectedValueOnce(
      new ApiError(502, "upstream", "Preserved work is temporarily unavailable.", true),
    )
    .mockResolvedValueOnce([] satisfies PreservedRef[]);
  const { rerender } = render(<PreservedWork api={api} id="issue" revision={0} />);
  await waitFor(() => expect(screen.queryByRole("region", { name: "Preserved work" })).toBeNull());
  rerender(<PreservedWork api={api} id="issue" revision={1} />);
  const retry = await screen.findByRole("button", { name: "Refresh preserved work" });
  expect(screen.getByRole("alert").textContent).toContain("temporarily unavailable");
  await userEvent.click(retry);
  await waitFor(() => expect(screen.queryByRole("region", { name: "Preserved work" })).toBeNull());
  expect(list).toHaveBeenCalledTimes(3);
});
