import type {
  ChecklistUpdate,
  DecisionRequest,
  MessageEnvelope,
  ThreadState,
} from "@cow-harness/protocol";

export interface ThreadView {
  id: string;
  title: string;
  goal: string;
  status: ThreadState;
  checklist: ChecklistUpdate | null;
  createdAt: string;
  updatedAt: string;
}

export interface DecisionView {
  id: string;
  // Older servers omit this field; null explicitly means the decision is thread-wide.
  issueId?: string | null;
  status: "open" | "answered" | "withdrawn";
  request: DecisionRequest;
  requestMessageId: string;
  chosen: number | null;
  answeredAt: string | null;
  executedAt: string | null;
  canRecordMergeHostOutcome?: boolean;
  canRecheckMergeHostOutcome?: boolean;
  execution: {
    ok: boolean;
    outcome?: "no_effect" | "result_unknown";
    detail: Record<string, unknown>;
  } | null;
}

export interface ThreadMessagePage {
  messages: MessageEnvelope[];
  nextCursor?: string;
}

export interface ThreadDetail extends ThreadMessagePage {
  thread: ThreadView;
  decisions: DecisionView[];
}
