import { describe, expect, it } from 'vitest';
import { authorizeManagedLabel, authorizeOriginReady, authorizeReadyLabel, readyApprovalOf } from '../src/runtime/ready-approval.js';
import { sizeSplitMarker } from '../src/state/size-split.js';
import { issue, clock } from './helpers.js';
import type { BlockLabelEvent } from '../src/types.js';
const event = (id = 1, actor = 'maintainer', kind: 'labeled' | 'unlabeled' = 'labeled'): BlockLabelEvent => ({ id, actor, event: kind, createdAt: clock.toISOString() });
const permission = async (actor: string) => actor === 'maintainer';
describe('native ready-label authorization', () => {
  it('requires a real event from a currently authorized human, not the presence of a label alone', async () => {
    await expect(authorizeReadyLabel(issue(), [], permission, [])).rejects.toThrow('READY_APPROVAL_REQUIRED');
    await expect(authorizeReadyLabel(issue(), [event(1, 'stranger')], permission, [])).rejects.toThrow('READY_ACTOR_NOT_AUTHORIZED');
    expect(await authorizeReadyLabel(issue(), [event()], permission, [])).toMatchObject({eventId:1,actor:'maintainer'});
  });
  it('preserves only the exact grant across the trusted Manager transition to running', async () => {
    const proof=await authorizeReadyLabel(issue(),[event()],permission,[]), running=issue(1,['harness:managed','harness:running']);
    expect(await authorizeReadyLabel(running,[event(),event(2,'manager[bot]','unlabeled')],permission,['manager[bot]'],proof)).toEqual(proof);
    await expect(authorizeReadyLabel(running,[event(),event(2,'maintainer','unlabeled')],permission,['manager[bot]'],proof)).rejects.toThrow('READY_APPROVAL_REVOKED');
    await expect(authorizeReadyLabel(issue(),[event(),event(3)],permission,[],proof)).rejects.toThrow('READY_APPROVAL_CHANGED');
    await expect(authorizeReadyLabel(running,[event(),event(2,'manager[bot]','unlabeled')],permission,['manager[bot]'])).rejects.toThrow('READY_APPROVAL_REVOKED');
  });
  it('carries the grant of an attempt over to its rework, but to nothing a person changed since', async () => {
    const proof = await authorizeReadyLabel(issue(), [event()], permission, []), taken = [event(), event(2, 'manager[bot]', 'unlabeled')];
    for (const status of ['failed', 'blocked', 'running']) expect(await authorizeReadyLabel(issue(1, ['harness:managed', `harness:${status}`]), taken, permission, ['manager[bot]'], undefined, proof)).toEqual(proof);
    const failed = issue(1, ['harness:managed', 'harness:failed']);
    // Without the previous attempt's proof, a consumed grant admits nothing.
    await expect(authorizeReadyLabel(failed, taken, permission, ['manager[bot]'])).rejects.toThrow('READY_APPROVAL_REVOKED');
    // A person removed the label, a different grant, or a status the Manager would not have set.
    await expect(authorizeReadyLabel(failed, [event(), event(2, 'maintainer', 'unlabeled')], permission, ['manager[bot]'], undefined, proof)).rejects.toThrow('READY_APPROVAL_REVOKED');
    await expect(authorizeReadyLabel(failed, taken, permission, ['manager[bot]'], undefined, { ...proof, eventId: 99 })).rejects.toThrow('READY_APPROVAL_REVOKED');
    await expect(authorizeReadyLabel(issue(1, ['harness:managed', 'harness:backlog']), taken, permission, ['manager[bot]'], undefined, proof)).rejects.toThrow('READY_APPROVAL_REVOKED');
    await expect(authorizeReadyLabel(failed, [...taken, event(3), event(4, 'manager[bot]', 'unlabeled')], permission, ['manager[bot]'], undefined, proof)).rejects.toThrow('READY_APPROVAL_REVOKED');
  });
  it('fails closed after closure, permission loss or unmanaged state', async () => {
    const task=issue();task.state='closed';await expect(authorizeReadyLabel(task,[event()],permission,[])).rejects.toThrow('READY_APPROVAL_REQUIRED');
    await expect(authorizeReadyLabel(issue(),[event()],async()=>false,[])).rejects.toThrow('READY_ACTOR_NOT_AUTHORIZED');
    await expect(authorizeReadyLabel(issue(1,['harness:ready']),[event()],permission,[])).rejects.toThrow('READY_APPROVAL_REQUIRED');
  });
  it('lets a risk split part labelled ready by the Factory inherit its origin\'s grant by a person (SF #210)', async () => {
    const bot = ['manager[bot]'], origin = issue(1, ['harness:managed', 'harness:blocked']);
    // The origin's grant survives the Factory's own start and block, not a person's removal.
    const originProof = await authorizeOriginReady(origin, [event(), event(2, 'manager[bot]', 'unlabeled')], permission, bot);
    expect(originProof).toMatchObject({ eventId: 1, actor: 'maintainer' });
    await expect(authorizeOriginReady(origin, [event(), event(2, 'maintainer', 'unlabeled')], permission, bot)).rejects.toThrow('READY_APPROVAL_REVOKED');
    await expect(authorizeOriginReady(origin, [event(1, 'manager[bot]')], permission, bot)).rejects.toThrow('READY_ACTOR_NOT_AUTHORIZED');
    await expect(authorizeOriginReady(origin, [], permission, bot)).rejects.toThrow('READY_APPROVAL_REQUIRED');
    const part = issue(5), inherit = async () => originProof;
    expect(await authorizeReadyLabel(part, [event(7, 'manager[bot]')], permission, bot, undefined, undefined, inherit)).toEqual(originProof);
    // Consumed by the Manager's start of the part, like a person's grant.
    const running = issue(5, ['harness:managed', 'harness:running']);
    expect(await authorizeReadyLabel(running, [event(7, 'manager[bot]'), event(8, 'manager[bot]', 'unlabeled')], permission, bot, originProof, undefined, inherit)).toEqual(originProof);
    // Without an origin, or labelled by someone else without write access, nothing is inherited.
    await expect(authorizeReadyLabel(part, [event(7, 'manager[bot]')], permission, bot)).rejects.toThrow('READY_ACTOR_NOT_AUTHORIZED');
    await expect(authorizeReadyLabel(part, [event(7, 'stranger')], permission, bot, undefined, undefined, inherit)).rejects.toThrow('READY_ACTOR_NOT_AUTHORIZED');
    await expect(authorizeReadyLabel(part, [event(7, 'manager[bot]')], permission, bot, undefined, undefined, async () => { throw new Error('READY_APPROVAL_REVOKED'); })).rejects.toThrow('READY_APPROVAL_REVOKED');
  });
  it('lets a part of a size split part inherit the grant up the chain of splits, also from closed origins (SF #SPLIT)', async () => {
    const bot = ['manager[bot]'];
    const partOf = (n: number, origin: number, depth: number) => { const i = issue(n, ['harness:managed', 'harness:ready']);
      i.body += `\n\nOrigin: #${origin}\n\n<!-- harness:followup:${'c'.repeat(64)} -->\n${sizeSplitMarker({ origin, part: 1, of: 2, depth, after: null })}`; return i; };
    const origin = issue(1, ['harness:managed', 'harness:done']); origin.state = 'closed';
    const middle = partOf(2, 1, 1); middle.state = 'closed'; middle.labels = ['harness:managed', 'harness:done'];
    const issues = new Map([[1, origin], [2, middle], [3, partOf(3, 2, 2)]]);
    const events = new Map([[1, [event(1), event(2, 'manager[bot]', 'unlabeled')]], [2, [event(3, 'manager[bot]'), event(4, 'manager[bot]', 'unlabeled')]], [3, [event(5, 'manager[bot]')]]]);
    const source = { getIssue: async (n: number) => issues.get(n)!, readyEvents: async (n: number) => events.get(n)!, canApprove: permission };
    expect(await readyApprovalOf(3, source, bot)).toMatchObject({ eventId: 1, actor: 'maintainer' });
    // A person without write access labelling anywhere up the chain revokes it.
    events.set(2, [...events.get(2)!, event(6, 'stranger')]);
    await expect(readyApprovalOf(3, source, bot)).rejects.toThrow('READY_ACTOR_NOT_AUTHORIZED');
  });
  it('accepts a closed origin as the source of an inherited managed grant, never a closed task itself', async () => {
    const closed = issue(1, ['harness:managed', 'harness:done']); closed.state = 'closed';
    expect(await authorizeManagedLabel(closed, [event()], permission, [], undefined, true)).toMatchObject({ eventId: 1 });
    await expect(authorizeManagedLabel(closed, [event()], permission, [])).rejects.toThrow('MANAGED_GRANT_REQUIRED');
  });
});
