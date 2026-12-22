/**
 * How many tries at a test a girl has right now.
 *
 * Two settings decide it and they must never be read apart. The first is the
 * teacher's standing rule — two tries, or three, or no limit at all. The
 * second is an opening: a moment until which the limit does not apply,
 * because the class is sitting the test together and she wants them to keep
 * going, or a girl was disconnected halfway through.
 *
 * The opening ends by itself. The teacher sets when, and when that time
 * passes her own limit is back with nobody having to remember to put it
 * back — which is the whole point, since the lesson it was opened for is
 * exactly when she has no attention to spare for it.
 *
 * This lives on its own because three places ask the question — the screen
 * that starts a test, the one that tells a girl where she stands, and the
 * teacher's own — and two of them answering differently is a girl told she
 * has a try left and then refused it.
 */
export interface AttemptLimit {
  /** Tries allowed now, or null for no limit. */
  limit: number | null;
  /** The teacher's standing rule, which an opening does not change. */
  saved: number | null;
  /** When the opening ends, or null when none is running. */
  openUntil: Date | null;
}

/**
 * @param saved  the stored limit: a number, or null/undefined for no limit.
 * @param openUntil  when a temporary opening ends, as stored.
 * @param now  the moment to judge against. Passed in so a test can stand at
 *             any point either side of the opening without waiting for it.
 */
export function attemptLimit(
  saved: number | null | undefined,
  openUntil: string | Date | null | undefined,
  now: Date = new Date(),
): AttemptLimit {
  const standing = typeof saved === 'number' ? saved : null;
  const until = toDate(openUntil);
  const open = until !== null && until.getTime() > now.getTime();

  return {
    limit: open ? null : standing,
    saved: standing,
    openUntil: open ? until : null,
  };
}

/**
 * A stored moment, or null.
 *
 * Settings hold whatever was written to them, so this takes nothing on
 * trust: a value that is not a date it can read is treated as no opening at
 * all, which fails towards the teacher's own limit rather than away from it.
 */
function toDate(value: string | Date | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}
