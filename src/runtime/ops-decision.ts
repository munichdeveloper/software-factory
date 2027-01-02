/**
 * The rule assignment of an ops run (software-factory#1216, part of #1207): the `Decision:` block of its summary, the check that
 * decides whether the Factory carries the solution out, the `ops-decision` entry and the report on the task issue.
 * Rule 1: free, easy to reverse, no real downside: done at once, reported afterwards. Rule 3: ask first; also whatever is unclear.
 */
import { maskSecrets } from './ops-agent.js';
import { opsDecisionEntry, type NewOpsAuditEntry, type OpsDecision } from './ops-audit.js';

export type OpsDecisionBlock = Pick<OpsDecision, 'rule' | 'ruleReason' | 'occasion' | 'optionsConsidered' | 'choice' | 'reason' | 'costEur' | 'rollback'>;
export type OpsDecisionProblem = 'missing' | 'incomplete' | 'cost' | 'restricted' | 'rule3' | 'package';
export type OpsDecisionCheck = { ok: true; block: OpsDecisionBlock } | { ok: false; problem: OpsDecisionProblem };

/** Why a solution was not carried out: for the audit log (German) and for the next ops run. */
const problemText: Record<OpsDecisionProblem, { de: string; en: string }> = {
  missing: { de: 'der Block `Decision:` fehlt', en: 'the `Decision:` block is missing' },
  incomplete: { de: 'der Block `Decision:` ist unvollständig oder uneindeutig', en: 'the `Decision:` block is incomplete or ambiguous (every line once, `Rule:` 1 or 3, at least one option)' },
  cost: { de: 'Regel 1 verlangt Kosten 0', en: 'Rule 1 needs `Cost: 0`' },
  restricted: { de: 'Geld, Login, Rechte oder Migrationen fallen unter Regel 3', en: '`Rule reason:` or `Occasion:` names money, login, permissions or migrations, which is Rule 3' },
  rule3: { de: 'Regel 3 verlangt eine Frage vor der Umsetzung', en: 'Rule 3 means asking first (`Action: ask`), not carrying the solution out' },
  package: { de: 'ein neues Paket darf nur als Option in einer Frage genannt werden', en: 'the change adds a new package; until further notice a new package is only an option in a question' },
};

const keyLine = /^\s*(rule reason|rule|occasion|options considered|choice|reason|cost|rollback)\s*:\s*(.*)$/i;
/** Lines that end the block: the parts of `ask` and `follow_up_issue`, and the broker's own line after the summary. */
const endLine = /^(?:\s*(?:question|options?|recommendation|repository|repo|title|description)\s*:|Original model status:)/i;
/** The summary without its `Decision:` block, and the lines of the block (null without one). */
export function splitDecision(summary: string): { block: string[] | null; rest: string } {
  const lines = summary.split(/\r?\n/), start = lines.findIndex(l => /^\s*decision\s*:\s*$/i.test(l));
  if (start < 0) return { block: null, rest: summary };
  let end = start + 1;
  while (end < lines.length && !endLine.test(lines[end]!)) end++;
  return { block: lines.slice(start + 1, end), rest: [...lines.slice(0, start), ...lines.slice(end)].join('\n') };
}

const restricted = /\b(?:money|paid|payments?|billing|purchases?|subscriptions?|invoices?|credits?|geld|guthaben|abrechnung|bezahl\w*|zahlung\w*|kostenpflichtig\w*|log-?ins?|sign-?ins?|authentication|anmeld\w*|zugangsdaten|permissions?|privileges?|access rights?|berechtigung\w*|rechte|zugriffsrecht\w*|migrations?|migrationen|datenbankmigration\w*)(?![\wäöüß])/i;
function costOf(text: string): number | null {
  if (/^(?:free(?: of charge)?|none|nothing|kostenlos|keine)\.?$/i.test(text)) return 0;
  const m = /^(?:€\s*)?(\d+(?:[.,]\d+)?)\s*(?:€|eur|euros?|usd|\$)?\s*(?:\([^)]*\))?\.?$/i.exec(text);
  return m ? Number(m[1]!.replace(',', '.')) : null;
}

/**
 * Whether the summary's `Decision:` block lets the Factory carry the solution out. With `ask` the run asks a person: it counts
 * as Rule 3, and the question's options and recommendation are the options considered and the choice.
 */
export function opsDecisionOf(summary: string, ask?: { options: string[]; recommendation: string } | null): OpsDecisionCheck {
  const { block } = splitDecision(summary);
  if (!block) return { ok: false, problem: 'missing' };
  const values = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const raw of block) {
    const m = keyLine.exec(raw), text = raw.trim();
    if (m) {
      const key = m[1]!.toLowerCase();
      if (values.has(key)) return { ok: false, problem: 'incomplete' };
      values.set(key, current = m[2]!.trim() ? [m[2]!.trim()] : []);
    } else if (text && current) current.push(text);
  }
  const value = (key: string) => (values.get(key) ?? []).join(' ').trim();
  const options = ask ? ask.options : (values.get('options considered') ?? []).map(o => o.replace(/^(?:[-*•]|\d+[.)])\s+/, '').trim()).filter(Boolean);
  const choice = ask ? ask.recommendation : value('choice'), rule = /^([13])\s*(?:\([^)]*\))?\.?$/.exec(value('rule'))?.[1];
  const ruleReason = value('rule reason'), occasion = value('occasion'), reason = value('reason'), cost = value('cost'), rollback = value('rollback');
  if (!rule || !ruleReason || !occasion || !options.length || !choice || !reason || !cost || !rollback) return { ok: false, problem: 'incomplete' };
  const costEur = costOf(cost);
  if (!ask) {
    if (rule === '3') return { ok: false, problem: 'rule3' };
    if (costEur !== 0) return { ok: false, problem: 'cost' };
    if (restricted.test(`${ruleReason}\n${occasion}`)) return { ok: false, problem: 'restricted' };
  }
  return { ok: true, block: { rule: ask ? 3 : 1, ruleReason, occasion, optionsConsidered: options, choice, reason, costEur, rollback } };
}

/** The marker of a run's result whose solution the Factory did not carry out, in the result's artifacts. */
export const decisionRefusedArtifact = 'urn:sf-ops-decision-refused:';
export const refusedDecisionOf = (artifacts: string[]): OpsDecisionProblem | null => {
  const code = artifacts.find(a => a.startsWith(decisionRefusedArtifact))?.slice(decisionRefusedArtifact.length);
  return code && Object.hasOwn(problemText, code) ? code as OpsDecisionProblem : null;
};
/** What the next ops run is told. */
export const decisionRefusedContext = (r: { executionId: string; problem: OpsDecisionProblem }) =>
  `\n\nThe solution of your earlier run ${r.executionId.slice(0, 7)} was not carried out: ${problemText[r.problem].en}. Without a valid decision entry nothing is published and no action runs.\n`;
export const decisionRefusedSummary = (executionId: string, problem: OpsDecisionProblem) =>
  `Die Lösung des Ops-Laufs ${executionId.slice(0, 7)} wurde nicht umgesetzt: ${problemText[problem].de}.`;

export interface OpsDecisionStore {
  opsAuditAdd?(entry: NewOpsAuditEntry): Promise<void>;
  opsClaim(a: { repository: string; kind: 'ops-decision'; key: string; pullRequest: number | null; at: string }): Promise<boolean>;
  opsFind(repository: string, kind: 'ops-decision', key: string): Promise<{ at: string; result: string | null } | null>;
}
/**
 * Writes the decision entry, once per key. Unlike other audit entries a failed write throws: without an entry no solution is
 * carried out. Callers serialize per run (the publication lock, one ops agent pass at a time).
 */
export async function writeOpsDecision(store: OpsDecisionStore, d: OpsDecision): Promise<void> {
  if (await store.opsFind(d.repository, 'ops-decision', d.decisionKey)) return;
  if (!store.opsAuditAdd) throw new Error('AUDIT_NOT_WRITTEN');
  await store.opsAuditAdd(opsDecisionEntry(d));
  await store.opsClaim({ repository: d.repository, kind: 'ops-decision', key: d.decisionKey, pullRequest: d.prNumber, at: d.at });
}

/** A run's text as a quoted line: secrets masked, nobody mentioned, no HTML comment (a Factory event) and no command. */
const quoted = (text: string) => maskSecrets(text).replace(/\s+/g, ' ').trim().slice(0, 600)
  .replace(/</g, '&lt;').replace(/@/g, '@\u200b').replace(/\/(?=harness)/gi, '/\u200b');
/** The one report on the task issue after a solution under Rule 1 was published (Rule 4). */
export function decisionReport(block: OpsDecisionBlock, pullRequestUrl: string): string {
  const others = block.optionsConsidered.filter(o => o !== block.choice);
  return ['<!-- sf:ops-decision -->', '## Der Ops-Agent hat selbst eine Lösung umgesetzt', '',
    '**Ursache:**', `> ${quoted(block.occasion)}`, '',
    `**Was getan wurde** (${pullRequestUrl}):`, `> ${quoted(block.choice)}`, `> ${quoted(block.reason)}`, '',
    '**Rückweg:**', `> ${quoted(block.rollback)}`, '',
    '**Weitere Optionen:**', ...(others.length ? others.map(o => `> - ${quoted(o)}`) : ['> Keine genannt.']), '',
    `**Angewandte Regel:** Regel ${block.rule} (sofort umsetzen, danach berichten)`, `> ${quoted(block.ruleReason)}`, '',
    'Eine Antwort, die mit `Veto` beginnt, lässt die Lösung zurücknehmen.'].join('\n');
}
