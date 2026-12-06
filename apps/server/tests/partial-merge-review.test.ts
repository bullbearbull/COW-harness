import { expect, it, vi } from "vitest";
import { replacementReview } from "../src/merge-review.js";
import { FakeRepo, fakePullStatus } from "./helpers.js";

const repo = "acme/app";
const head = "b".repeat(40);
const action = {
  type: "pr.merge",
  repo,
  pr: 5,
  headSha: "a".repeat(40),
  method: "squash",
} as const;

function fixture(partial?: {
  checkRuns: boolean;
  combinedStatuses: boolean;
  reviews: boolean;
  reviewComments: boolean;
}) {
  const host = new FakeRepo();
  host.heads.set(`${repo}#5`, head);
  vi.spyOn(host, "pullRequestStatus").mockResolvedValue(
    fakePullStatus(repo, 5, {
      headSha: head,
      checks: [
        { name: "Upstream text is never included", status: "completed", conclusion: "success" },
        { name: "Example", status: "queued", conclusion: null },
      ],
      ...(partial === undefined ? {} : { partial }),
    }),
  );
  return host;
}

it("uses observed, partial counts for incomplete checks and an explicit review evidence notice", async () => {
  const host = fixture({
    checkRuns: false,
    combinedStatuses: true,
    reviews: true,
    reviewComments: false,
  });
  const result = await replacementReview(host, action, "fixture-decision", head);
  expect(result.headSha).toBe(head);
  expect(result.text).toContain("Checks (partial): observed 1 passed, 0 failed, 1 pending.");
  expect(result.text).toContain(
    "Review evidence is partial: 0 reviews and 0 review comments read.",
  );
  expect(result.text).not.toContain("Upstream text is never included");
  expect(host.merged).toEqual([]);
});

it("keeps the existing complete evidence wording", async () => {
  const result = await replacementReview(fixture(), action, "fixture-decision", head);
  expect(result.text).toContain("Checks: 1 passed, 0 failed, 1 pending.");
  expect(result.text).not.toContain("partial");
});
