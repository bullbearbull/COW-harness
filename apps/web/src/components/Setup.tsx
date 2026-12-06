import type { ModelAssignmentChange } from "@cow-harness/protocol";
import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { type ApiClient, ApiError } from "../api/client";
import type { AssignmentRow, CatalogModel } from "../api/models";
import {
  type RepositoryProtection,
  SETUP_STEPS,
  type SetupStatus,
  type SetupStep,
} from "../api/setup";
import { errorMessage } from "./MessageForm";
import { Assignments } from "./models/Assignments";
import { PlanNotice } from "./models/PlanNotice";

const STEP_LABELS: Record<SetupStep, string> = {
  owner: "Owner account",
  repository: "Repository",
  providers: "Model providers",
  assignments: "Role assignments",
};

const SETUP_TARGETS = new Set(["coordinator", "orchestrator", "explore", "worker"]);

export function RepositoryDeferredNotice() {
  return (
    <p role="note" lang="ko">
      저장소 호스트가 아직 연결되지 않아 저장소 확인을 건너뜀
    </p>
  );
}

export function RepositoryProtectionNotice({
  api,
  setup,
}: {
  api: ApiClient;
  setup: SetupStatus | null;
}) {
  const repo = setup?.repositoryProtectionAvailable ? setup.repository?.repo : undefined;
  const [summary, setSummary] = useState<{
    repo: string;
    protection: RepositoryProtection;
    checkedAt?: string;
  } | null>(null);
  useEffect(() => {
    if (repo === undefined) return;
    const controller = new AbortController();
    void api
      .repositoryProtection(controller.signal)
      .then((response) => {
        if (!controller.signal.aborted && response.repo === repo) setSummary(response);
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setSummary({ repo, protection: { status: "unknown", reason: "host_unavailable" } });
      });
    return () => controller.abort();
  }, [api, repo]);

  if (repo === undefined || summary?.repo !== repo) return null;
  const { protection, checkedAt } = summary;
  const timestamp =
    typeof checkedAt === "string" && Number.isFinite(Date.parse(checkedAt))
      ? new Date(checkedAt).toISOString()
      : undefined;
  const when =
    timestamp === undefined ? null : (
      <>
        {" "}
        Last checked:{" "}
        <time dateTime={timestamp}>{timestamp.slice(0, 19).replace("T", " ")} UTC</time>.
      </>
    );
  if (protection.status === "unknown")
    return (
      <p role="note">
        Default branch visible rules: Could not verify.
        {protection.reason === "default_branch_changed" &&
          " The default branch changed during the check."}
        {" Bypass exceptions are unknown."}
        {when}
      </p>
    );
  return (
    <p role="note">
      Default branch visible rules
      {protection.branch && (
        <>
          {" "}
          (<bdi>{protection.branch}</bdi>)
        </>
      )}
      : {protection.status === "protected" ? "Protection reported" : "No protection reported"}.
      {protection.pullRequestRequired === true && " A pull request rule is visible."}
      {protection.forcePushBlocked === true && " A force-push restriction is visible."}
      {protection.bypassVisibility === "exceptions_visible"
        ? " Bypass exceptions are visible."
        : " Bypass exceptions are unknown."}
      {when}
    </p>
  );
}

export function SetupGate({
  api,
  onDisconnect,
  children,
}: {
  api: ApiClient;
  onDisconnect: () => void;
  children: (setup: SetupStatus | null) => ReactNode;
}) {
  const [status, setStatus] = useState<SetupStatus | null>(null);
  const [error, setError] = useState("");
  const [openedWorkspace, setOpenedWorkspace] = useState(false);
  const request = useRef<AbortController | null>(null);

  const reload = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    try {
      const result = await api.setupStatus(controller.signal);
      if (controller.signal.aborted) return null;
      setError("");
      setStatus(result);
      return result;
    } catch (failure) {
      if (!controller.signal.aborted) setError(errorMessage(failure));
      return null;
    }
  }, [api]);

  useEffect(() => {
    void reload();
    return () => request.current?.abort();
  }, [reload]);

  if (openedWorkspace || status?.nextStep === null) return children(status);
  return (
    <>
      <header>
        <h1>COW Harness</h1>
        <button type="button" onClick={onDisconnect}>
          Disconnect
        </button>
      </header>
      <main className="setup">
        <h2>First-run setup</h2>
        {(status !== null || error) && (
          <button type="button" lang="ko" onClick={() => setOpenedWorkspace(true)}>
            작업 공간으로 가기
          </button>
        )}
        {status?.repositoryDeferred && <RepositoryDeferredNotice />}
        <RepositoryProtectionNotice api={api} setup={status} />
        {error && (
          <>
            <p role="alert">{error}</p>
            <button type="button" onClick={() => void reload()}>
              Retry setup status
            </button>
          </>
        )}
        {status === null ? (
          !error && <p role="status">Checking setup…</p>
        ) : (
          <SetupWizard api={api} status={status} reload={reload} />
        )}
      </main>
    </>
  );
}

function SetupWizard({
  api,
  status,
  reload,
}: {
  api: ApiClient;
  status: SetupStatus;
  reload: () => Promise<SetupStatus | null>;
}) {
  const [step, setStep] = useState<SetupStep>(status.nextStep ?? "owner");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const index = SETUP_STEPS.indexOf(step);

  function next(current: SetupStatus) {
    const remaining = SETUP_STEPS.slice(index + 1).find((item) => !current.steps[item]);
    if (remaining !== undefined || current.nextStep !== null) {
      setStep(remaining ?? current.nextStep ?? step);
    }
  }

  function previous() {
    const prior = SETUP_STEPS[index - 1];
    if (prior !== undefined) {
      setStep(prior);
      setError("");
    }
  }

  async function save(action?: () => Promise<unknown>) {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      await action?.();
      const refreshed = await reload();
      if (refreshed?.steps[step]) next(refreshed);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <ol className="setup-steps" aria-label="Setup steps">
        {SETUP_STEPS.map((item) => (
          <li key={item} aria-current={item === step ? "step" : undefined}>
            {STEP_LABELS[item]}:{" "}
            {item === "repository" && status.repositoryDeferred
              ? "Deferred"
              : status.steps[item]
                ? "Complete"
                : "Not complete"}
          </li>
        ))}
      </ol>
      <section aria-labelledby="setup-step">
        <h3 id="setup-step">{STEP_LABELS[step]}</h3>
        {step === "owner" && (
          <OwnerStep
            initial={status.owner.displayName}
            pending={pending}
            onSave={(displayName) => save(() => api.saveOwnerName(displayName))}
          />
        )}
        {step === "repository" && !status.repositoryDeferred && (
          <RepositoryStep
            initial={status.repository}
            pending={pending}
            onSave={(repo, baseBranch) => save(() => api.saveRepository({ repo, baseBranch }))}
          />
        )}
        {step === "providers" && (
          <>
            {status.providers.length === 0 ? (
              <p>
                {status.steps.providers
                  ? "A model is available without a provider key."
                  : "No model catalog credential variables are configured."}
              </p>
            ) : (
              <>
                <p>
                  To enable a model whose key is missing, set its variable in the server's{" "}
                  <code>.env</code>, restart the server, then check again. Do not enter provider
                  keys in this application.
                </p>
                <ul>
                  {status.providers.map(({ envName, present, plan }) => (
                    <li key={envName}>
                      <code>{envName}</code>: {present ? "Present" : "Key missing"}
                      {plan === undefined ? null : (
                        <PlanNotice
                          model={{
                            plan,
                            ...(!plan.enabled
                              ? { unavailableReason: "plan_preset_disabled" as const }
                              : present
                                ? {}
                                : { unavailableReason: "missing_api_key" as const }),
                          }}
                        />
                      )}
                    </li>
                  ))}
                </ul>
              </>
            )}
            <button type="button" disabled={pending} onClick={() => void save()}>
              Check again
            </button>
          </>
        )}
        {step === "assignments" && <AssignmentStep api={api} status={status} onSave={reload} />}
        {error && <p role="alert">{error}</p>}
      </section>
      <div className="setup-actions">
        <button type="button" disabled={pending || index === 0} onClick={previous}>
          Previous
        </button>
        <button
          type="button"
          disabled={pending || !status.steps[step]}
          onClick={() => {
            setError("");
            next(status);
          }}
        >
          Next
        </button>
      </div>
    </>
  );
}

function OwnerStep({
  initial,
  pending,
  onSave,
}: {
  initial: string;
  pending: boolean;
  onSave: (displayName: string) => Promise<void>;
}) {
  const [displayName, setDisplayName] = useState(initial);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (displayName.trim()) void onSave(displayName.trim());
  }

  return (
    <form onSubmit={submit}>
      <label>
        Owner display name
        <input
          name="displayName"
          value={displayName}
          required
          maxLength={100}
          onChange={(event) => setDisplayName(event.target.value)}
        />
      </label>
      <button type="submit" disabled={pending || !displayName.trim()}>
        Save owner
      </button>
    </form>
  );
}

function RepositoryStep({
  initial,
  pending,
  onSave,
}: {
  initial: SetupStatus["repository"];
  pending: boolean;
  onSave: (repo: string, baseBranch: string) => Promise<void>;
}) {
  const [repo, setRepo] = useState(initial?.repo ?? "");
  const [baseBranch, setBaseBranch] = useState(initial?.baseBranch ?? "main");

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (repo.trim() && baseBranch.trim()) void onSave(repo.trim(), baseBranch.trim());
  }

  return (
    <form onSubmit={submit}>
      <p>The server checks that this branch exists before saving the connection.</p>
      <label>
        Repository (owner/name)
        <input
          name="repo"
          value={repo}
          required
          maxLength={140}
          placeholder="owner/repository"
          onChange={(event) => setRepo(event.target.value)}
        />
      </label>
      <label>
        Base branch
        <input
          name="baseBranch"
          value={baseBranch}
          required
          maxLength={200}
          onChange={(event) => setBaseBranch(event.target.value)}
        />
      </label>
      <button type="submit" disabled={pending || !repo.trim() || !baseBranch.trim()}>
        Verify and save repository
      </button>
    </form>
  );
}

function AssignmentStep({
  api,
  status,
  onSave,
}: {
  api: ApiClient;
  status: SetupStatus;
  onSave: () => Promise<SetupStatus | null>;
}) {
  const [data, setData] = useState<{ models: CatalogModel[]; assignments: AssignmentRow[] } | null>(
    null,
  );
  const [error, setError] = useState<{ message: string; retryable: boolean }>();
  const request = useRef<AbortController | null>(null);

  const reload = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setError(undefined);
    setData(null);
    try {
      const [models, assignments] = await Promise.all([api.listModels(), api.listAssignments()]);
      if (!controller.signal.aborted) setData({ models, assignments });
    } catch (failure) {
      if (controller.signal.aborted) return;
      // Like the project event stream, retry transport failures, 408, 429 and 5xx,
      // but not other client errors such as access denial.
      const status = failure instanceof ApiError ? failure.status : undefined;
      const permanent =
        status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
      setError({ message: errorMessage(failure), retryable: !permanent });
    }
  }, [api]);

  useEffect(() => {
    void reload();
    return () => request.current?.abort();
  }, [reload]);

  async function save(change: ModelAssignmentChange) {
    await api.changeAssignments(change);
    const assignments = await api.listAssignments();
    setData((previous) => (previous === null ? null : { ...previous, assignments }));
    await onSave();
  }

  if (error)
    return (
      <>
        <p role="alert">{error.message}</p>
        {error.retryable && (
          <button type="button" lang="ko" onClick={() => void reload()}>
            다시 시도
          </button>
        )}
      </>
    );
  if (data === null) return <p role="status">Loading assignments…</p>;
  return (
    <>
      <p>Choose a registered model for the Coordinator, Orchestrator and read-only explore role.</p>
      {status.exploreRoleConfigured === false && (
        <p>
          The explore role is not registered. Check the Coordinator startup model and server log.
        </p>
      )}
      {status.exploreRoleConfigured && status.exploreAssignmentReady === false && (
        <p role="note" lang="ko">
          explore 모델 지정 필요: 사용 가능한 모델을 선택하세요.
        </p>
      )}
      {status.workerWrites && <p role="status">{status.workerWrites.detail}</p>}
      {!status.workerRoleConfigured && (
        <p>
          The default Worker role is not configured for repository writes. A custom integration can
          register an approved role using <code>Engine.addWorker</code>.
        </p>
      )}
      <p>The search role will be added when web tools are available.</p>
      <Assignments
        models={data.models}
        assignments={data.assignments.filter(({ target }) => SETUP_TARGETS.has(target))}
        save={save}
      />
    </>
  );
}
