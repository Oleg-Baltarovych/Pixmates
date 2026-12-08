// M4-15 ai review: the dev tools stay unoffered until their chat surfaces exist (the draft card `chat:handoff` and the
// trace enum, M4-16 / M4-18). The mapping behind the gate is tested with the gate open.
import { describe, expect, it } from 'vitest';
import { DEV_TOOLS_WIRED, devOfferOf } from '../../../src/main/companion/dev-offer.ts';

const ALL_ON = { hooks: true, mcp: true, ci: true } as const;
const ALL_OFF = { hooks: false, mcp: false, ci: false } as const;

describe('devOfferOf', () => {
  it('offers no dev tool while the chat surfaces are not wired (the shipped gate)', () => {
    expect(DEV_TOOLS_WIRED).toBe(false);
    expect(devOfferOf(ALL_ON, true)).toEqual({ ciFailure: false, handoff: false, status: false });
  });

  it.each([
    ['everything on, a failure held', ALL_ON, true, { ciFailure: true, handoff: true, status: true }],
    ['everything off', ALL_OFF, false, { ciFailure: false, handoff: false, status: false }],
    ['mcp only → handoff', { ...ALL_OFF, mcp: true }, false, { ciFailure: false, handoff: true, status: false }],
    ['hooks only → status', { ...ALL_OFF, hooks: true }, false, { ciFailure: false, handoff: false, status: true }],
    ['ci with a failure', { ...ALL_OFF, ci: true }, true, { ciFailure: true, handoff: false, status: true }],
  ])('with the gate open: %s', (_, dev, hasFailure, offer) => {
    expect(devOfferOf(dev, hasFailure, true)).toEqual(offer);
  });
});
