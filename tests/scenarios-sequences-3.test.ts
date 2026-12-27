import { describeSequences } from './scenario-explore.js';

describeSequences([
  ['rework, ready label, two workers', { rework: true, readyLabel: true, maxParallelWorkers: 2 }],
  ['two workers, ready label', { readyLabel: true, maxParallelWorkers: 2 }],
  ['no gate, pull requests that reference the task', { pullRequests: 'referencing' }],
]);
