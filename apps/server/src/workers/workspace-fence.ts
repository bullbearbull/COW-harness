import type { FinalizationWorkspace, PreparationRecovery } from "./finalization-ports.js";
import type { WorkerWorkspace } from "./workspace.js";

/** Refuse new runner operations immediately when the Engine releases ownership. */
function guarded(signal: AbortSignal) {
  return async <T>(operation: () => Promise<T>): Promise<T> => {
    signal.throwIfAborted();
    const result = await operation();
    // A request already sent can still complete at the runner. Its successor,
    // not the old Engine, is responsible for reconciling that result.
    signal.throwIfAborted();
    return result;
  };
}

export function fenceWorkspace(workspace: WorkerWorkspace, signal: AbortSignal): WorkerWorkspace {
  const run = guarded(signal);
  return {
    ...(workspace.preparationOwner === undefined
      ? {}
      : {
          preparationOwner: () => {
            signal.throwIfAborted();
            return workspace.preparationOwner?.();
          },
        }),
    prepare: (...args) => run(() => workspace.prepare(...args)),
    discardPreparation: (...args) => run(() => workspace.discardPreparation(...args)),
    call: (...args) => run(() => workspace.call(...args)),
    stopAll: (...args) => run(() => workspace.stopAll(...args)),
  };
}

export function fenceFinalizationWorkspace(
  workspace: FinalizationWorkspace,
  signal: AbortSignal,
): FinalizationWorkspace {
  const run = guarded(signal);
  const check = workspace.budgetCancelCheck?.bind(workspace);
  const bundle = workspace.budgetCancelBundle?.bind(workspace);
  return {
    ...fenceWorkspace(workspace, signal),
    inspect: (...args) => run(() => workspace.inspect(...args)),
    ...(workspace.preparationAbsent === undefined
      ? {}
      : {
          preparationAbsent: (sessionId: string) =>
            run(() => workspace.preparationAbsent?.(sessionId) ?? Promise.resolve(false)),
        }),
    ...(workspace.verifyHandoffSeal === undefined
      ? {}
      : {
          verifyHandoffSeal: (sessionId: string, generation: string) =>
            run(
              () => workspace.verifyHandoffSeal?.(sessionId, generation) ?? Promise.resolve(false),
            ),
        }),
    ...(workspace.recoverInterruptedPreparation === undefined
      ? {}
      : {
          recoverInterruptedPreparation: (sessionId: string, recovery: PreparationRecovery) =>
            run(
              () =>
                workspace.recoverInterruptedPreparation?.(sessionId, recovery) ??
                Promise.resolve(false),
            ),
        }),
    ...(check && {
      budgetCancelCheck: (id: string, generation: string) => run(() => check(id, generation)),
    }),
    ...(bundle && {
      budgetCancelBundle: (id: string, generation: string, head: string) =>
        run(() => bundle(id, generation, head)),
    }),
    running: (...args) => run(() => workspace.running(...args)),
    discard: (...args) => run(() => workspace.discard(...args)),
    bundle: (...args) => run(() => workspace.bundle(...args)),
    restore: (...args) => run(() => workspace.restore(...args)),
  };
}
