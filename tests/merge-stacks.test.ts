import { expect, it, vi } from 'vitest';
import { issue } from './helpers.js';
import { stacked } from './merge-helpers.js';

it('merges a stack part into its stack branch without approval despite high risk, closes its task and deploys nothing', async () => {
  const x = stacked();
  expect((await x.run()).merged).toBe(1);
  expect(x.api.merge).toHaveBeenCalledWith(52, 'a'.repeat(40), 'squash');
  expect(x.f.comments.some(c => c.body.includes('/harness approve'))).toBe(false);
  expect(x.closeIssue).toHaveBeenCalledWith(7, expect.stringContaining('Stack-Branch `sf/stack-60`'));
  expect(x.api.dispatch).not.toHaveBeenCalledWith('publish.yml', expect.anything());
});
it('never merges a stack part into main, and nothing that is no part into a stack branch', async () => {
  const x = stacked(); x.f.baseBranch = 'main';
  await x.run(); expect(x.api.merge).not.toHaveBeenCalled(); expect(x.reviewer.review).not.toHaveBeenCalled();
  expect(x.f.comments.at(-1)!.body).toContain('Teil des Stacks von #60');
  const y = stacked(); y.task.body = y.task.body.replace('Stack: #60 (1/2)', '');
  await y.run(); expect(y.api.merge).not.toHaveBeenCalled();
  expect(y.f.comments.at(-1)!.body).toContain('gehört aber zu keinem Teil dieses Stacks');
  const z = stacked(); z.task.body = z.task.body.replace('#60', '#61');
  await z.run(); expect(z.api.merge).not.toHaveBeenCalled();
});
it('closes the task of a part a person merged into its stack branch', async () => {
  const x = stacked(); x.f.state = 'closed'; x.f.mergeSha = 'd'.repeat(40); x.f.mergeActorType = 'User';
  await x.run(); expect(x.closeIssue).toHaveBeenCalledWith(7, expect.any(String)); expect(x.api.merge).not.toHaveBeenCalled();
});
it('opens the stack pull request to main only when every announced part is done', async () => {
  const x = stacked(); const second = issue(8); second.body += '\nStack: #60 (2/2)\n'; x.snapshot.issues.push(second);
  const origin = issue(60, []); origin.title = 'Test und Echt trennen'; x.snapshot.issues.push(origin);
  vi.mocked(x.api.candidates).mockResolvedValue([]);
  await x.run(); expect(x.stackPullRequest).not.toHaveBeenCalled();
  x.task.state = 'closed'; await x.run(); expect(x.stackPullRequest).not.toHaveBeenCalled();
  second.state = 'closed'; await x.run();
  expect(x.stackPullRequest).toHaveBeenCalledWith(60, 'Stack #60: Test und Echt trennen', expect.stringContaining('- #7 Task 7\n- #8 Task 8'));
});
