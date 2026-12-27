import { describeSequences } from './scenario-explore.js';

describeSequences([
  ['merging with rework', { merging: true, rework: true }],
  ['ready label', { readyLabel: true }],
  ['ready label, pull requests that close the task', { readyLabel: true, pullRequests: 'closing' }],
]);
