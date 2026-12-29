/**
 * The central model list: configurations and code name a model by its short name, this list fixes the version. A new
 * version is one line here and a deploy of the broker; repository configurations stay as they are.
 *
 * Names are resolved only where a model is used (executor request, provider calls, probes, router text, prices), never
 * by loadConfig: the configuration hash is part of every run snapshot, so it must not depend on this list.
 */
export type ModelProvider = 'claude' | 'openai';
export const modelCatalog: Record<string, { provider: ModelProvider; model: string }> = {
  opus: { provider: 'claude', model: 'claude-opus-5-6' },
  sonnet: { provider: 'claude', model: 'claude-sonnet-5-6' },
  haiku: { provider: 'claude', model: 'claude-haiku-5-5' },
  fable: { provider: 'claude', model: 'claude-fable-5-2' },
  sol: { provider: 'openai', model: 'gpt-6.2-sol' },
  astra: { provider: 'openai', model: 'gpt-6.3-astra' },
  terra: { provider: 'openai', model: 'gpt-6.1-terra' },
  luna: { provider: 'openai', model: 'gpt-6-luna' }
};
const entry = (name: string) => Object.hasOwn(modelCatalog, name) ? modelCatalog[name] : undefined;
/** The exact model ID of a short name; anything else is an exact ID already and stays as it is. */
export const resolveModel = (name: string): string => entry(name)?.model ?? name;
/** Whose model a short name or exact ID is: Claude's, otherwise OpenAI's (Codex). */
export const modelProvider = (name: string): ModelProvider => entry(name)?.provider ?? (/^claude-/.test(name) ? 'claude' : 'openai');
/** Every short name with its current ID, to be stored where later reads must not follow a change of the list. */
export const modelSnapshot = (): Record<string, string> => Object.fromEntries(Object.entries(modelCatalog).map(([name, e]) => [name, e.model]));
/** A name without a version number must be a short name of the list; exact model IDs carry one. */
export const knownModelName = (name: string): boolean => !!entry(name) || /[0-9]/.test(name);
export const unknownModelMessage = (name: unknown) =>
  `unknown model "${String(name)}": use a short name (${Object.keys(modelCatalog).join(', ')}) or an exact model ID`;
