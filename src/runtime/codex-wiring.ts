import { GithubOidcVerifier } from './oidc.js';
import type { CodexLogin } from './codex-login.js';
import { codexAssignmentKey, codexAssignmentSchema } from './coding-executor.js';
import { RuntimeEffects } from './effects.js';
import type { RuntimeStore, StoredRun } from './store.js';
import type { RuntimeBinding, ServerOptions } from './server.js';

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
    executorRun: async (run: StoredRun) => {
      const binding = bindings().find(b => b.repository.repositoryId === run.snapshot.repositoryId);
      return (await binding?.repository.coding?.executor.executorRunId?.(run.snapshot, run.binding)) ?? null;
    } } };
}
