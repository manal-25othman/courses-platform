'use client';

import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import {
  api,
  ApiError,
  homeFor,
  Me,
  SignInPeriod,
  SignInReport,
  SignInRow,
  SignInSort,
  SignInTimes,
} from '@/lib/api';
import { AdminHeader } from '@/components/AdminShell';
import { Icon } from '@/components/Icon';

/**
 * Who has been signing in to one school.
 *
 * Everything here is counted from records the platform already keeps — one
 * entry per sign-in, one per failed attempt, one row per session renewal — so
 * opening this page changes nothing and nothing had to be added to produce it.
 *
 * It is the platform operator's page. The API refuses it to every school role,
 * and this screen turns anybody else away before it asks for anything; neither
 * check is decorative, because an address can be typed.
 *
 * It does not refresh itself. The server runs on a tenth of a processor and a
 * page that reloads on a timer is a page that competes with a classroom for
 * it, so the figures carry the time they were read and a button to read them
 * again.
 */
export default function SignInsPage() {
  const router = useRouter();
  const params = useParams<{ schoolId: string }>();
  const schoolId = params.schoolId;

  const [me, setMe] = useState<Me | null>(null);
  const [report, setReport] = useState<SignInReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);

  const [period, setPeriod] = useState<SignInPeriod>('30d');
  const [sort, setSort] = useState<SignInSort>('lastSeen');
  /** What is typed in the box. */
  const [typed, setTyped] = useState('');
  /** What was last asked for, which is what the table is showing. */
  const [search, setSearch] = useState('');

  const [opened, setOpened] = useState<SignInTimes | null>(null);
  const [openingFor, setOpeningFor] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);

    const query = new URLSearchParams({ period, sort });
    if (search.trim()) query.set('search', search.trim());

    try {
      setReport(
        await api.get<SignInReport>(`/admin/schools/${schoolId}/sign-ins?${query.toString()}`),
      );
      setError(null);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        router.push('/login');
        return;
      }
      if (caught instanceof ApiError && (caught.status === 404 || caught.status === 400)) {
        setMissing(true);
        return;
      }
      setError(
        caught instanceof ApiError && caught.status === 403
          ? 'This is not available to your account.'
          : 'The sign-in record could not be loaded. Check your connection and try again.',
      );
    } finally {
      setLoading(false);
    }
  }, [schoolId, period, sort, search, router]);

  useEffect(() => {
    api
      .get<Me>('/auth/me')
      .then((user) => {
        if (user.role !== 'PLATFORM_ADMIN') {
          router.replace(homeFor(user));
          return;
        }
        setMe(user);
      })
      .catch(() => router.replace('/login'));
  }, [router]);

  useEffect(() => {
    if (me) void load();
  }, [me, load]);

  /**
   * Her sign-in times, fetched when her name is pressed.
   *
   * Only ever one person's, and only when asked: a school's worth of times
   * fetched up front would be the heaviest thing on the page and almost all
   * of it unread.
   */
  async function openTimes(row: SignInRow) {
    if (opened?.userId === row.userId) {
      setOpened(null);
      return;
    }

    setOpeningFor(row.userId);
    setError(null);

    try {
      setOpened(
        await api.get<SignInTimes>(`/admin/schools/${schoolId}/sign-ins/${row.userId}`),
      );
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Her times could not be loaded.');
    } finally {
      setOpeningFor(null);
    }
  }

  async function download() {
    setDownloading(true);
    setError(null);

    const query = new URLSearchParams({ period, sort });
    if (search.trim()) query.set('search', search.trim());

    try {
      await api.download(
        `/admin/schools/${schoolId}/sign-ins/export?${query.toString()}`,
        undefined,
        'sign-ins.xlsx',
      );
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The file could not be prepared.');
    } finally {
      setDownloading(false);
    }
  }

  if (!me) {
    return (
      <main className="page">
        <p className="muted">Loading…</p>
      </main>
    );
  }

  if (missing) {
    return (
      <>
        <AdminHeader me={me} current="/admin/schools" />
        <main className="page stack">
          <div className="pagehead">
            <h1>School not found</h1>
            <p className="muted">It may have been removed, or the address may be wrong.</p>
          </div>
          <Link className="button-link" href="/admin/schools">
            Back to schools
          </Link>
        </main>
      </>
    );
  }

  return (
    <>
      <AdminHeader me={me} current="/admin/schools" />
      <main className="page stack">
        <div className="pagehead">
          <h1>{report ? `Sign-ins — ${report.schoolName}` : 'Sign-ins'}</h1>
          <p className="muted">
            Counted from sign-ins already recorded. Nothing on this page changes anything.
          </p>
          <Link className="button-link ghost" href={`/admin/schools/${schoolId}`}>
            Back to the school
          </Link>
        </div>

        {error && (
          <p className="alert warn" role="alert">
            {error}
          </p>
        )}

        {report && (
          <>
            <section className="panel">
              <div className="panel-head">
                <h2 className="panel-title">Right now</h2>
                <span className="panel-note">
                  Read at {clock(report.summary.readAt)} Riyadh time
                </span>
              </div>
              <div className="panel-body stack">
                <dl className="totals">
                  <Tally
                    label="Here now"
                    value={report.summary.activeNow}
                    note="session renewed in the last 20 minutes"
                  />
                  <Tally
                    label="Signed in today"
                    value={report.summary.signedInToday}
                    note="since midnight in Riyadh"
                  />
                  <Tally
                    label="Never signed in"
                    value={report.summary.neverSignedIn}
                    note={`of ${report.summary.people}`}
                  />
                </dl>

                <div className="schoolact-row">
                  <p className="muted">
                    These three describe now, today and ever. They do not follow the period
                    below.
                  </p>
                  <button className="small" onClick={() => void load()} disabled={loading}>
                    {loading ? 'Reading…' : 'Read again'}
                  </button>
                </div>
              </div>
            </section>

            <section className="panel">
              <div className="panel-head">
                <h2 className="panel-title">Everybody</h2>
                <span className="panel-note">{report.rows.length} shown</span>
              </div>

              <div className="panel-body stack">
                <div className="sieve">
                  <form
                    className="field"
                    onSubmit={(event) => {
                      event.preventDefault();
                      setSearch(typed);
                    }}
                  >
                    <label className="label" htmlFor="find" style={{ display: 'block' }}>
                      Find somebody
                    </label>
                    <input
                      id="find"
                      type="search"
                      value={typed}
                      onChange={(event) => setTyped(event.target.value)}
                      placeholder="Name or sign-in name"
                      maxLength={120}
                    />
                    {/* Submitted, not searched as she types: every search is a
                        request, and a server on a tenth of a processor should
                        not field one per keystroke. */}
                    <button type="submit" hidden>
                      Search
                    </button>
                  </form>

                  <div className="chips" role="group" aria-label="Period">
                    {PERIODS.map(([value, label]) => (
                      <button
                        key={value}
                        className="chip"
                        aria-pressed={period === value}
                        onClick={() => setPeriod(value)}
                      >
                        {label}
                      </button>
                    ))}
                    <button className="chip" onClick={() => void download()} disabled={downloading}>
                      {downloading ? 'Preparing…' : 'Export to Excel'}
                    </button>
                  </div>
                </div>

                <p className="muted">
                  <strong>Sign-ins</strong> counts the times she typed her username and
                  password — not the times she opened the platform. A girl who signs in on
                  Sunday and keeps the tab open all week signs in once.{' '}
                  <strong>Failed attempts</strong> counts attempts on an existing account; a
                  mistyped username that belongs to nobody is not counted against anybody. All
                  times are Riyadh time.
                </p>

                {loading ? (
                  <p className="muted">Loading…</p>
                ) : report.rows.length === 0 ? (
                  <p className="muted">
                    {search ? 'Nobody matches that name.' : 'This school has nobody in it yet.'}
                  </p>
                ) : (
                  <div className="table-wrap">
                    <table className="class-table" data-testid="sign-in-table">
                      <thead>
                        <tr>
                          <th scope="col">{header('name', 'Name', sort, setSort)}</th>
                          <th scope="col">Sign-in name</th>
                          <th scope="col">Role</th>
                          <th scope="col">Grade</th>
                          <th scope="col">{header('signIns', 'Sign-ins', sort, setSort)}</th>
                          <th scope="col">{header('failed', 'Failed', sort, setSort)}</th>
                          <th scope="col">{header('activeDays', 'Active days', sort, setSort)}</th>
                          <th scope="col">{header('lastSeen', 'Last seen', sort, setSort)}</th>
                          <th scope="col">Here now</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.rows.map((row) => (
                          <PersonRows
                            key={row.userId}
                            row={row}
                            times={opened?.userId === row.userId ? opened : null}
                            busy={openingFor === row.userId}
                            onOpen={() => void openTimes(row)}
                          />
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </section>
          </>
        )}
      </main>
    </>
  );
}

const PERIODS: [SignInPeriod, string][] = [
  ['today', 'Today'],
  ['7d', '7 days'],
  ['30d', '30 days'],
  ['all', 'All'],
];

/** A column heading that orders the table by itself when pressed. */
function header(
  column: SignInSort,
  label: string,
  sort: SignInSort,
  choose: (next: SignInSort) => void,
) {
  return (
    <button
      className="sortcol"
      onClick={() => choose(column)}
      aria-label={`Sort by ${label.toLowerCase()}`}
    >
      {label}
      {sort === column && (
        <span className="dir" aria-hidden="true">
          ▼
        </span>
      )}
    </button>
  );
}

/**
 * One person, and her times underneath when her name has been pressed.
 *
 * Two rows rather than a dialog: the times belong to the row they came from,
 * and a reader comparing two girls should not have to close one to see the
 * other.
 */
function PersonRows({
  row,
  times,
  busy,
  onOpen,
}: {
  row: SignInRow;
  times: SignInTimes | null;
  busy: boolean;
  onOpen: () => void;
}) {
  return (
    <>
      <tr data-active={row.activeNow ? 'yes' : undefined}>
        <th scope="row">
          <button className="sortcol" onClick={onOpen} aria-expanded={times !== null}>
            {row.name}
          </button>
        </th>
        <td>{row.username}</td>
        <td>{row.kind === 'TEACHER' ? 'Teacher' : 'Student'}</td>
        <td>{row.grade ?? '—'}</td>
        <td>{row.signIns}</td>
        <td>{row.failedAttempts > 0 ? row.failedAttempts : '—'}</td>
        <td>{row.activeDays}</td>
        <td>
          {row.neverSignedIn ? (
            <span className="muted">Never</span>
          ) : row.lastSeenAt ? (
            stamp(row.lastSeenAt)
          ) : (
            <span className="muted">Not in this period</span>
          )}
        </td>
        <td>
          {row.activeNow ? (
            <span className="chip ok">
              <Icon name="tick" /> Here
            </span>
          ) : (
            <span className="muted">—</span>
          )}
        </td>
      </tr>

      {(times || busy) && (
        <tr className="detail-row">
          <td colSpan={9}>
            {busy ? (
              <p className="muted detail-in">Loading her times…</p>
            ) : !times ? null : (
              <div className="detail-in">
                <p className="muted">
                  {times.signedInAt.length === 0
                    ? `${times.name} has never signed in.`
                    : `${times.name} signed in ${times.signedInAt.length} ${
                        times.signedInAt.length === 1 ? 'time' : 'times'
                      }, newest first.`}
                  {times.truncated && ' Only the most recent are shown.'}
                </p>

                {times.signedInAt.length > 0 && (
                  <ul className="signin-times">
                    {times.signedInAt.map((at) => (
                      <li key={at}>{stamp(at)}</li>
                    ))}
                  </ul>
                )}

                {times.failures.length > 0 && (
                  <>
                    <p className="muted">
                      Failed attempts on this account: {times.failures.length}.
                    </p>
                    <ul className="signin-times">
                      {times.failures.map((failure, index) => (
                        <li key={`${failure.at}-${index}`}>
                          {stamp(failure.at)}
                          {failure.reason && <span className="muted"> — {reason(failure.reason)}</span>}
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

/**
 * One figure, in the shape `.totals` already draws elsewhere in this area.
 *
 * No class of its own: `.tally` is taken by the little progress bars on a
 * girl's home screen, and borrowing the name would have laid their rules over
 * this. The note goes under the number because every one of these three needs
 * a word about what it counts, and a figure nobody can interpret is worse
 * than no figure.
 */
function Tally({ label, value, note }: { label: string; value: number; note?: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
      {note && <dd className="muted signin-note">{note}</dd>}
    </div>
  );
}

/** Why an attempt failed, in words rather than in the log's own shorthand. */
function reason(code: string): string {
  switch (code) {
    case 'wrong_password':
      return 'wrong password';
    case 'disabled':
      return 'the account was disabled';
    case 'deleted':
      return 'the account had been removed';
    case 'school_disabled':
      return 'the school was closed';
    case 'unknown_user':
      return 'no such sign-in name';
    case 'ambiguous_username':
      return 'the sign-in name was not unique';
    default:
      return code.replace(/_/g, ' ');
  }
}

/** A date and time in Riyadh, which is the only zone this page speaks. */
function stamp(iso: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Riyadh',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(iso));
}

/** Just the time, for the line that says how old these figures are. */
function clock(iso: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Riyadh',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(iso));
}
