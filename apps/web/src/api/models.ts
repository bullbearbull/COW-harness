import type { AssignmentTarget, Effort } from "@cow-harness/protocol";

/** Public catalog fields; the server never returns provider credentials. */
export interface CatalogModel {
  name: string;
  provider: string;
  local?: boolean;
  modelId: string;
  effort: boolean;
  available?: boolean;
  unavailableReason?: "missing_api_key" | "plan_preset_disabled";
  plan?: { id: string; termsURL: string };
  price?: {
    inputPerMTok: number;
    outputPerMTok: number;
    cacheReadPerMTok?: number;
    cacheWritePerMTok?: number;
  };
}

export type HarnessMode = "pure_harness" | "small_coordinator";

export interface ProviderAdapterSummary {
  id: string;
  protocol: "anthropic" | "openai-compatible";
  kind: "local" | "pay_as_you_go" | "subscription_plan";
  plan?: { id: string; termsURL: string; enabled: boolean };
  localOrigins: string[];
  defaultLocalOrigin?: string;
  credentialEnvNames: string[];
}

export interface CatalogSettings {
  models: CatalogModel[];
  providerAdapters?: ProviderAdapterSummary[];
}

export interface AssignmentSettings {
  assignments: AssignmentRow[];
  mode?: HarnessMode;
}

interface Assignment {
  model: string;
  effort: Effort | null;
}

export interface AssignmentRow extends Assignment {
  target: AssignmentTarget;
  effortSupported: boolean;
  registered: boolean;
  changedBy: string | null;
  changedAt: string | null;
}

export interface AssignmentChangeRecord {
  target: AssignmentTarget;
  from: Assignment;
  to: Assignment;
}

export interface AssignmentChangeResult {
  applied: boolean;
  changes: AssignmentChangeRecord[];
}

export interface GroupInput {
  name: string;
  targets: AssignmentTarget[];
}

export interface ModelGroup extends GroupInput {
  id: string;
  builtIn: boolean;
}

export type BalanceSource = "provider_api" | "counted";

export interface ProviderAccount {
  provider: string;
  balanceSource: BalanceSource;
  lastBalance: number | null;
  checkedAt: string | null;
}
