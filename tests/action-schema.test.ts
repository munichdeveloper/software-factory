import { describe, expect, it } from 'vitest';
import { actionSchema } from '../src/types.js';

describe('actionSchema', () => {
  it('accepts an attempt number beyond 20: conflict and ops runs count too, and a long-lived task passes 20 (SF #579)', () => {
    const action = { kind: 'retry_worker', issueNumber: 210, taskVersion: 'a'.repeat(64), status: null, priority: null, attempt: 21, followup: null, reason: 'Ops run' };
    expect(actionSchema.safeParse(action).success).toBe(true);
  });
});
