import type { PreservedRetirement } from "@cow-harness/protocol";

const stages: Record<PreservedRetirement["lastConfirmedStage"], string> = {
  not_started: "The discard did not attempt Git deletion.",
  git_claimed: "Git deletion was claimed, but its result was not confirmed.",
  git_deleted: "Git deletion was confirmed; workspace removal was not confirmed.",
  workspace_removed: "Git deletion and workspace removal were confirmed.",
};

const steps: Record<PreservedRetirement["remainingCleanup"][number], string> = {
  verify_git_ref: "Verify the local Git ref.",
  verify_workspace: "Verify the recorded workspace and clean it up if needed.",
  reconcile_listing: "Reconcile the preserved work listing.",
};

export function PreservedRetirementDetails({ retirement }: { retirement: PreservedRetirement }) {
  return (
    <>
      <p>Last confirmed stage: {stages[retirement.lastConfirmedStage]}</p>
      {retirement.remainingCleanup.length > 0 && (
        <ul aria-label="Remaining manual cleanup">
          {retirement.remainingCleanup.map((step) => (
            <li key={step}>{steps[step]}</li>
          ))}
        </ul>
      )}
    </>
  );
}
