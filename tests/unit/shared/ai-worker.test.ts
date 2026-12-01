// M2-02 (ADR 017 §2): the AI worker port is a zod contract checked on both sides. The spike subset: main asks the
// worker to build its providers (`perf-load`); the worker reports `ready` and `perf-loaded`.
import { describe, expect, it } from 'vitest';
import { parseMainToWorker, parseWorkerToMain } from '../../../src/shared/ai-worker.ts';

describe('parseWorkerToMain (worker messages are untrusted for main)', () => {
  it('accepts ready and perf-loaded with finite, bounded numbers', () => {
    expect(parseWorkerToMain({ type: 'ready', uptimeMs: 412.5 })).toEqual({ type: 'ready', uptimeMs: 412.5 });
    expect(parseWorkerToMain({ type: 'perf-loaded', models: 3, buildMs: 1.25 })).toEqual({
      type: 'perf-loaded',
      models: 3,
      buildMs: 1.25,
    });
  });

  it('accepts an error with a known code only (never a message text)', () => {
    expect(parseWorkerToMain({ type: 'error', code: 'build-failed' })).toEqual({ type: 'error', code: 'build-failed' });
  });

  it.each([
    ['an error with a message text', { type: 'error', code: 'build-failed', message: 'sk-ant-secret' }],
    ['an unknown error code', { type: 'error', code: 'oops' }],
    ['an unknown type', { type: 'delta', text: 'hi' }],
    ['an extra field', { type: 'ready', uptimeMs: 1, key: 'sk-x' }],
    ['a negative time', { type: 'ready', uptimeMs: -1 }],
    ['a non-finite time', { type: 'ready', uptimeMs: Number.POSITIVE_INFINITY }],
    ['an absurd time', { type: 'ready', uptimeMs: 10 * 60_000 }],
    ['a fractional model count', { type: 'perf-loaded', models: 1.5, buildMs: 1 }],
    ['too many models', { type: 'perf-loaded', models: 99, buildMs: 1 }],
    ['a string', 'ready'],
    ['null', null],
  ])('refuses %s → undefined', (_name, raw) => {
    expect(parseWorkerToMain(raw)).toBeUndefined();
  });
});

describe('parseMainToWorker (checked in the worker too)', () => {
  it('accepts perf-load only, exactly', () => {
    expect(parseMainToWorker({ type: 'perf-load' })).toEqual({ type: 'perf-load' });
    expect(parseMainToWorker({ type: 'perf-load', key: 'sk-x' })).toBeUndefined();
    expect(parseMainToWorker({ type: 'turn' })).toBeUndefined();
    expect(parseMainToWorker(undefined)).toBeUndefined();
  });
});
