export const SETUP_STEPS = ["owner", "repository", "providers", "assignments"] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];

export interface RepositorySettings {
  repo: string;
  baseBranch: string;
}

export interface SetupStatus {
  steps: Record<SetupStep, boolean>;
  nextStep: SetupStep | null;
  owner: { displayName: string };
  repository: RepositorySettings | null;
  repositoryDeferred: boolean;
  repositoryProtectionAvailable?: boolean;
  chatReady?: { coordinator: boolean; orchestrator: boolean };
  workerRoleConfigured: boolean;
  workerWrites?: { state: string; detail: string };
  workerAssignmentReady: boolean;
  exploreRoleConfigured?: boolean;
  exploreAssignmentReady?: boolean;
  providers: {
    envName: string;
    present: boolean;
    plan?: { id: string; termsURL: string; enabled: boolean };
  }[];
}

export type RepositoryProtection =
  | {
      status: "protected" | "unprotected";
      branch?: string; // Older setup responses omit the checked branch.
      pullRequestRequired: boolean | null;
      forcePushBlocked: boolean | null;
      bypassVisibility: "exceptions_visible" | "unknown";
    }
  | {
      status: "unknown";
      reason:
        | "access_unavailable"
        | "host_unavailable"
        | "unsupported"
        | "incomplete"
        | "default_branch_changed";
    };
