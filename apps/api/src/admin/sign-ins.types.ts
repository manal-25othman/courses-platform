/**
 * Who has been signing in, for the person who runs the platform.
 *
 * Every number here is counted from records the platform already keeps: the
 * audit log, which holds one entry per sign-in and one per failed attempt, and
 * the session table, which gains a row each time a browser renews its session.
 * Nothing new is written to produce this page, and nothing it reads is
 * changed by reading it.
 */

/** How far back the table looks. The summary above it never moves. */
export type SignInPeriod = 'today' | '7d' | '30d' | 'all';

/** Which column the table is ordered by. */
export type SignInSort = 'name' | 'signIns' | 'failed' | 'activeDays' | 'lastSeen';

/**
 * The three figures above the table.
 *
 * These are deliberately not affected by the period: "signed in today" means
 * today whichever window the table is showing, because a reader who changes
 * the window to look further back is not asking a different question about
 * today.
 */
export interface SignInSummary {
  /** Sessions renewed within the last twenty minutes. */
  activeNow: number;
  /** Separate accounts that signed in since midnight in Riyadh. */
  signedInToday: number;
  /** Accounts that have never signed in, at any point. */
  neverSignedIn: number;
  /** Everyone the page counts: the school's students and teachers. */
  people: number;
  /** When these figures were read, so the page can say how old they are. */
  readAt: string;
}

export interface SignInRow {
  userId: string;
  /** Her full name where the school recorded one, else her username. */
  name: string;
  username: string;
  kind: 'STUDENT' | 'TEACHER';
  /** Her grade, where the school has defined grades. */
  grade: string | null;
  /**
   * Times she signed in — entered her username and password — within the
   * period. Not how often she opened the platform: a girl who signs in on
   * Sunday and keeps the tab open all week signs in once.
   */
  signIns: number;
  /**
   * Failed attempts on this account within the period: a wrong password, or
   * an account that was disabled. A mistyped username that belongs to nobody
   * is not counted here, because there is no account to count it against.
   */
  failedAttempts: number;
  /** Separate days, in Riyadh, on which she signed in during the period. */
  activeDays: number;
  /** The last sign-in or session renewal, whichever is later. Null if never. */
  lastSeenAt: string | null;
  /** Her session was renewed within the last twenty minutes. */
  activeNow: boolean;
  /** She has never signed in, at any point — not only within the period. */
  neverSignedIn: boolean;
}

export interface SignInReport {
  schoolId: string;
  schoolName: string;
  period: SignInPeriod;
  /** The start of the window, or null for all of time. */
  since: string | null;
  summary: SignInSummary;
  rows: SignInRow[];
}

/** One person's sign-ins, newest first. */
export interface SignInTimes {
  userId: string;
  name: string;
  username: string;
  /** Successful sign-ins. */
  signedInAt: string[];
  /** Failed attempts, with what went wrong where the log recorded it. */
  failures: { at: string; reason: string | null }[];
  /**
   * True when the lists were cut short. The page says so rather than letting
   * a reader believe she is seeing everything.
   */
  truncated: boolean;
}
