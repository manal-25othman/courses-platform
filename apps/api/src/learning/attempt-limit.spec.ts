import { describe, expect, it } from 'vitest';
import { attemptLimit } from './attempt-limit';

const NOON = new Date('2026-12-22T12:00:00.000Z');
const ONE = new Date('2026-12-22T13:00:00.000Z');
const ELEVEN = new Date('2026-12-22T11:00:00.000Z');

describe('attemptLimit', () => {
  it('is the teacher\'s own number when nothing is open', () => {
    expect(attemptLimit(2, null, NOON)).toEqual({ limit: 2, saved: 2, openUntil: null });
  });

  it('is no limit when she has set none', () => {
    expect(attemptLimit(null, null, NOON).limit).toBeNull();
  });

  it('lifts the limit while the opening is running', () => {
    const now = attemptLimit(2, ONE.toISOString(), NOON);

    expect(now.limit).toBeNull();
    expect(now.openUntil).toEqual(ONE);
  });

  it('keeps her standing rule in view while it is lifted', () => {
    // So a screen can say "two tries, open until one o'clock" rather than
    // appearing to have forgotten what she set.
    expect(attemptLimit(2, ONE.toISOString(), NOON).saved).toBe(2);
  });

  it('puts the limit back by itself once the time passes', () => {
    const after = attemptLimit(2, ELEVEN.toISOString(), NOON);

    expect(after.limit).toBe(2);
    expect(after.openUntil).toBeNull();
  });

  it('counts the moment it ends as ended, not as still open', () => {
    expect(attemptLimit(2, NOON.toISOString(), NOON).limit).toBe(2);
  });

  it('takes a stored Date as readily as a stored string', () => {
    expect(attemptLimit(2, ONE, NOON).limit).toBeNull();
  });

  it('falls back to her limit when the stored moment is not a date', () => {
    // Settings hold whatever was written to them. Something unreadable must
    // fail towards her rule, never towards an open test nobody asked for.
    expect(attemptLimit(2, 'whenever', NOON).limit).toBe(2);
    expect(attemptLimit(2, '', NOON).limit).toBe(2);
  });

  it('treats a missing setting as no opening', () => {
    expect(attemptLimit(2, undefined, NOON).limit).toBe(2);
  });

  it('opening a test that already had no limit changes nothing', () => {
    expect(attemptLimit(null, ONE.toISOString(), NOON)).toEqual({
      limit: null,
      saved: null,
      openUntil: ONE,
    });
  });
});
