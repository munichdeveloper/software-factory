import { describeSequences } from './scenario-explore.js';

describeSequences([
  ['rework, no gate', { rework: true }],
  ['rework, ready label', { rework: true, readyLabel: true }],
]);
