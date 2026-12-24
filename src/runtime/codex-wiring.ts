import { GithubOidcVerifier } from './oidc.js';
import type { CodexLogin } from './codex-login.js';
import { codexAssignmentKey, codexAssignmentSchema, codexBusyKey, codexBusySchema } from './coding-executor.js';
import { RuntimeEffects } from './effects.js';
import type { RuntimeStore, StoredRun } from './store.js';
import type { RuntimeBinding, ServerOptions } from './server.js';
import type { Account } from '../llm/exhaustion.js';

/** What a repository's starts ask about the ChatGPT subscription's lease. */
export interface ChatgptPort {
  /** Whether another execution than `executionId` holds the lease; always false for a public repository. */
  inUse(executionId?: string): Promise<boolean>;
  /** Whether the account is left out of requests now because it is used up. */
  skipped(account: Account): boolean;
  /** A start was refused as busy: the repository is reconciled when the lease is released. */
  waiting(): void;
}
/** The port of one repository. The visibility is read only while the lease is held: a public one never uses the entry. */
export function chatgptPort(store: Pick<RuntimeStore, 'codexLeaseHolder'>, isPrivate: () => Promise<boolean>,
  skipped: ChatgptPort['skipped'], waiting: ChatgptPort['waiting']): ChatgptPort {
  return { skipped, waiting, inUse: async executionId => {
    const holder = await store.codexLeaseHolder(new Date());
    return holder !== null && holder !== executionId && await isPrivate();
  } };
}

/**
 * The `codexSubscription` option of the broker's servers (the token route): set exactly when a ChatGPT login is configured.
 * `assigned` reads the coding request stored for the execution (never the repository's current configuration);
 * `executorRun` asks the run's repository's executor for its running executor run.
 */
export function codexSubscriptionOption(login: CodexLogin | undefined, store: RuntimeStore, bindings: () => RuntimeBinding[],
  verifier: GithubOidcVerifier = new GithubOidcVerifier()): Pick<ServerOptions, 'codexSubscription'> {
  if (!login) return {};
  return { codexSubscription: { verifier, login,
    assigned: async (run: StoredRun) => {
      const id = run.snapshot.admission.input.executionId;
      const stored = await new RuntimeEffects(store, run.snapshot.repositoryId, id, run.binding).stored(codexAssignmentKey, { executionId: id }, codexAssignmentSchema.parse);
      return stored?.codexSubscription === true;
    },
    // Kept with the execution, so a broker restart does not turn the busy answer into a used-up account.
    busy: async (run: StoredRun) => {
      const id = run.snapshot.admission.input.executionId;
      await new RuntimeEffects(store, run.snapshot.repositoryId, id, run.binding).perform({ key: codexBusyKey, payload: { executionId: id },
        contentAddressed: true, authorize: async () => {}, reconcile: async () => null, apply: async () => ({ busy: true as const }), validate: codexBusySchema.parse });
    },
    executorRun: async (run: StoredRun) => {
      const binding = bindings().find(b => b.repository.repositoryId === run.snapshot.repositoryId);
      return (await binding?.repository.coding?.executor.executorRunId?.(run.snapshot, run.binding)) ?? null;
    } } };
}
