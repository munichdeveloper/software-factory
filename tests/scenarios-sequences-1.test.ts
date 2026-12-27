import { describeSequences } from './scenario-explore.js';

describeSequences([
  ['merging, ready label', { merging: true, readyLabel: true }],
  ['no gate', {}],
  ['human gate', { humanGate: true }],
]);
