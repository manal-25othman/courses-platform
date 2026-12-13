'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  api,
  ApiError,
  CreatedAccount,
  GradeLevel,
  ImportPreview,
  ImportRow,
  Me,
  homeFor,
} from '@/lib/api';
import { TeacherHeader } from '@/components/TeacherShell';
import { EmptyState } from '@/components/EmptyState';
import { Icon } from '@/components/Icon';

/** The same rule the API holds a sign-in name to. */
const USERNAME = /^[a-zA-Z0-9._-]{3,50}$/;

type Stage = 'choose' | 'review' | 'done';

/**
 * A row on the review screen.
 *
 * `judged` is the sign-in name the API looked at. Its verdict on whether that
 * name is free is the one thing this screen cannot work out for itself, so it
 * is kept and then dropped the moment she types a different name -- which is
 * better than leaving a warning up about a name she has already changed.
 */
interface Editable extends ImportRow {
  judged: string;
}

/**
 * Adding a whole class from the register the school already keeps.
 *
 * Three screens, in order, and the middle one is the point. A teacher with
 * eighty-seven girls to add is not going to type them, and a feature that
 * creates eighty-seven accounts the moment she picks a file is one she will
 * only ever use once. So: she chooses the file, she is shown every row and
 * what will happen to it, she fixes what she wants to fix, and then she
 * decides.
 */
export default function ImportStudentsPage() {
  const router = useRouter();
  const [me, setMe] = useState<Me | null>(null);
  const [grades, setGrades] = useState<GradeLevel[] | null>(null);
  const [gradeId, setGradeId] = useState('');
  const [newGrade, setNewGrade] = useState('');

  const [stage, setStage] = useState<Stage>('choose');
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [rows, setRows] = useState<Editable[]>([]);
  const [accounts, setAccounts] = useState<CreatedAccount[]>([]);

  const [busy, setBusy] = useState<null | 'preview' | 'commit' | 'grade' | 'file'>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    api
      .get<Me>('/auth/me')
      .then((user) => {
        if (user.role === 'STUDENT' || user.mustChangePassword) {
          router.replace(homeFor(user));
          return;
        }
        setMe(user);
      })
      .catch(() => router.push('/login'));
  }, [router]);

  const loadGrades = useCallback(async () => {
    try {
      const found = await api.get<GradeLevel[]>('/grades');
      setGrades(found);
      // One grade and nothing to choose between: chosen for her.
      setGradeId((current) => current || (found.length === 1 ? found[0].id : ''));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The grades could not be loaded.');
    }
  }, []);

  useEffect(() => {
    if (me) void loadGrades();
  }, [me, loadGrades]);

  /**
   * Whether a row would be created as it now stands.
   *
   * Recomputed here rather than asked of the API again, so that correcting a
   * sign-in name clears its warning as she types. The API checks all of it
   * once more when she confirms -- this is guidance, not the verdict.
   */
  const judged = useMemo(() => {
    const seen = new Map<string, number>();
    for (const row of rows) {
      const key = row.username.trim().toLowerCase();
      if (key) seen.set(key, (seen.get(key) ?? 0) + 1);
    }

    return rows.map((row) => {
      const problems: string[] = [];
      const name = row.fullName.trim();
      const username = row.username.trim();

      if (name === '') problems.push('This row has no name.');
      if (username === '') {
        problems.push('This girl has no sign-in name. Write one.');
      } else if (!USERNAME.test(username)) {
        problems.push('Letters, numbers, dots, dashes and underscores only, three or more.');
      } else if ((seen.get(username.toLowerCase()) ?? 0) > 1) {
        problems.push('Two girls in this list have this sign-in name.');
      } else if (username === row.judged) {
        // Only the API knows what the rest of the school already holds, and
        // only about the name it was shown.
        problems.push(...row.problems);
      }

      return { ...row, problems, ready: problems.length === 0 };
    });
  }, [rows]);

  const ready = judged.filter((row) => row.ready);

  function edit(line: number, field: 'fullName' | 'username', value: string) {
    setRows((current) =>
      current.map((row) => (row.line === line ? { ...row, [field]: value } : row)),
    );
  }

  function drop(line: number) {
    setRows((current) => current.filter((row) => row.line !== line));
  }

  async function addGrade() {
    const name = newGrade.trim();
    if (!name) return;
    setBusy('grade');
    setError(null);
    try {
      const created = await api.post<GradeLevel>('/grades', { name });
      setNewGrade('');
      setGradeId(created.id);
      await loadGrades();
      setNotice(`${created.name} was added.`);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'That grade could not be added.');
    } finally {
      setBusy(null);
    }
  }

  async function downloadTemplate() {
    setBusy('file');
    setError(null);
    try {
      await api.download('/students/import/template', undefined, 'students-template.xlsx');
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The template could not be fetched.');
    } finally {
      setBusy(null);
    }
  }

  async function check() {
    if (!file || !gradeId) return;
    setBusy('preview');
    setError(null);
    setNotice(null);
    try {
      const form = new FormData();
      form.append('gradeLevelId', gradeId);
      form.append('file', file);
      const found = await api.upload<ImportPreview>('/students/import/preview', form);
      setPreview(found);
      setRows(found.rows.map((row) => ({ ...row, judged: row.username })));
      setStage('review');
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'That file could not be read.');
    } finally {
      setBusy(null);
    }
  }

  async function confirm() {
    setBusy('commit');
    setError(null);
    try {
      const { accounts: created } = await api.post<{ accounts: CreatedAccount[] }>(
        '/students/import/commit',
        {
          gradeLevelId: gradeId,
          rows: ready.map((row) => ({
            fullName: row.fullName.trim(),
            className: row.className.trim(),
            username: row.username.trim(),
          })),
        },
      );
      setAccounts(created);
      setStage('done');
    } catch (caught) {
      setError(
        caught instanceof ApiError
          ? caught.message
          : 'Nobody was added. Nothing was changed — try again.',
      );
    } finally {
      setBusy(null);
    }
  }

  async function downloadSheet() {
    setBusy('file');
    setError(null);
    try {
      await api.download('/students/import/sheet', { accounts }, 'student-accounts.xlsx');
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'The sheet could not be built.');
    } finally {
      setBusy(null);
    }
  }

  if (!me) return <main className="page center">Loading…</main>;

  const grade = grades?.find((row) => row.id === gradeId);

  return (
    <>
      <TeacherHeader me={me} />
      <main className="page teacher-page stack">
        <div className="pagehead">
          <h1>Add a class from a file</h1>
          <p className="muted">
            Upload the register you already keep. Nothing is created until you have seen every
            row.
          </p>
        </div>

        <nav className="steps" aria-label="Where you are">
          <span className="step" data-state={stage === 'choose' ? 'working' : 'done'}>
            1. Choose the file
          </span>
          <span
            className="step"
            data-state={stage === 'review' ? 'working' : stage === 'done' ? 'done' : 'locked'}
          >
            2. Check the rows
          </span>
          <span className="step" data-state={stage === 'done' ? 'working' : 'locked'}>
            3. Hand out the passwords
          </span>
        </nav>

        {error && (
          <p className="alert error" role="alert">
            {error}
          </p>
        )}
        {notice && (
          <p className="alert ok" role="status">
            {notice}
          </p>
        )}

        {stage === 'choose' && (
          <>
            <section className="panel">
              <div className="panel-head">
                <h2 className="panel-title">Which grade are they in?</h2>
                <span className="panel-note">
                  {grades ? `${grades.length} grade${grades.length === 1 ? '' : 's'}` : 'Loading…'}
                </span>
              </div>
              <div className="panel-body stack">
                {grades && grades.length === 0 ? (
                  <EmptyState
                    icons={['teacher', 'words', 'progress']}
                    title="No grades yet"
                  >
                    A grade is a year group, and it owns its own curriculum — Grade 4 and Grade 6
                    are two courses, and a girl only ever sees her own. Name the first one below.
                  </EmptyState>
                ) : (
                  <div className="chips" role="group" aria-label="Grade">
                    {grades?.map((row) => (
                      <button
                        key={row.id}
                        type="button"
                        className="chip"
                        aria-pressed={row.id === gradeId}
                        onClick={() => setGradeId(row.id)}
                      >
                        {row.name}
                        <span className="num">{row.students}</span>
                      </button>
                    ))}
                  </div>
                )}

                <div className="row">
                  <div className="field" style={{ flex: '1 1 14rem' }}>
                    <label htmlFor="newGrade">Add a grade</label>
                    <input
                      id="newGrade"
                      value={newGrade}
                      maxLength={60}
                      placeholder="Grade 6"
                      onChange={(event) => setNewGrade(event.target.value)}
                    />
                  </div>
                  <button
                    className="ghost"
                    onClick={() => void addGrade()}
                    disabled={busy !== null || newGrade.trim() === ''}
                  >
                    {busy === 'grade' ? 'Adding…' : 'Add'}
                  </button>
                </div>

                {grade && grade.sections.length > 0 && (
                  <p className="muted">
                    {grade.name} has{' '}
                    <bdi>{grade.sections.map((section) => section.name).join('، ')}</bdi>. Classes
                    named in your file that are not in this list will be added.
                  </p>
                )}
              </div>
            </section>

            <section className="panel">
              <div className="panel-head">
                <h2 className="panel-title">The register</h2>
                <span className="panel-note">.xlsx</span>
              </div>
              <div className="panel-body stack">
                <p className="note-line">
                  Your own file is fine — the columns can be in any order, and the headings can be
                  yours. One column has to be the girls&apos; names. A class column and a sign-in
                  name column are both optional: where there is no sign-in name, one is made from
                  her name and you can change it on the next screen.
                </p>

                <div className="row">
                  <button className="ghost" onClick={() => void downloadTemplate()} disabled={busy !== null}>
                    <Icon name="words" />
                    {busy === 'file' ? 'Fetching…' : 'Download a blank template'}
                  </button>
                </div>

                <div className="field">
                  <label htmlFor="register">Choose your file</label>
                  <input
                    id="register"
                    type="file"
                    accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                    onChange={(event) => {
                      setFile(event.target.files?.[0] ?? null);
                      setError(null);
                    }}
                  />
                </div>
              </div>
              <div className="panel-foot row">
                <button
                  className="primary"
                  onClick={() => void check()}
                  disabled={busy !== null || !file || !gradeId}
                >
                  {busy === 'preview' ? 'Reading…' : 'Check the file'}
                </button>
                {!gradeId && <span className="muted">Choose a grade first.</span>}
              </div>
            </section>
          </>
        )}

        {stage === 'review' && preview && (
          <section className="panel">
            <div className="panel-head">
              <h2 className="panel-title">
                {ready.length} of {judged.length} ready, in {preview.gradeName}
              </h2>
              <span className="panel-note">Nothing has been created yet</span>
            </div>

            <div className="panel-body stack">
              {judged.length - ready.length > 0 && (
                <p className="alert warn">
                  {judged.length - ready.length} row
                  {judged.length - ready.length === 1 ? '' : 's'} cannot be added as they stand.
                  Correct the name or the sign-in name below, or leave them out — the rest will
                  still be added.
                </p>
              )}
              {preview.skipped > 0 && (
                <p className="muted">
                  {preview.skipped === 1
                    ? 'One row in your file held something but no girl, and was passed over.'
                    : `${preview.skipped} rows in your file held something but no girl, and were passed over.`}
                </p>
              )}
              {preview.newClasses.length > 0 && (
                <p className="muted">
                  {/* The whole list is one isolated run, with the separator
                      inside it. Wrapping each name on its own instead leaves
                      the commas in the English sentence, where they are
                      reordered to the wrong end of the names they follow. */}
                  New classes will be added to {preview.gradeName}:{' '}
                  <bdi>{preview.newClasses.join('، ')}</bdi>.
                </p>
              )}
            </div>

            <div className="table-wrap">
              <table className="vocab-table import-rows">
                <thead>
                  <tr>
                    <th scope="col">Row</th>
                    <th scope="col">Name</th>
                    <th scope="col">Class</th>
                    <th scope="col">Sign-in name</th>
                    <th scope="col">State</th>
                    <th scope="col">
                      <span className="sr-only">Leave out</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {judged.map((row) => (
                    <tr key={row.line} data-state={row.ready ? undefined : 'stuck'}>
                      <td className="imp-line">{row.line}</td>
                      <td className="imp-name">
                        <label className="sr-only" htmlFor={`name-${row.line}`}>
                          Name on row {row.line}
                        </label>
                        <input
                          id={`name-${row.line}`}
                          value={row.fullName}
                          maxLength={120}
                          onChange={(event) => edit(row.line, 'fullName', event.target.value)}
                        />
                      </td>
                      <td className="imp-class">
                        {row.className ? <bdi>{row.className}</bdi> : <span className="muted">—</span>}
                      </td>
                      <td className="imp-user">
                        <label className="sr-only" htmlFor={`user-${row.line}`}>
                          Sign-in name on row {row.line}
                        </label>
                        <input
                          id={`user-${row.line}`}
                          value={row.username}
                          maxLength={50}
                          onChange={(event) => edit(row.line, 'username', event.target.value)}
                        />
                      </td>
                      <td>
                        {/* The stack is this div, not the cell. A table cell
                            told to be a flex container stops being a table
                            cell, and the row comes apart around it. */}
                        <div className="imp-state">
                          {row.ready ? (
                            <span className="step" data-state="done">
                              <Icon name="tick" /> Ready
                            </span>
                          ) : (
                            row.problems.map((problem) => (
                              <span key={problem} className="step" data-state="stuck">
                                {problem}
                              </span>
                            ))
                          )}
                          {row.notes.map((note) => (
                            <span key={note} className="muted">
                              {note}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td className="imp-drop">
                        <button
                          className="ghost small"
                          onClick={() => drop(row.line)}
                          aria-label={`Leave out row ${row.line}`}
                        >
                          Leave out
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="panel-foot row">
              <button
                className="primary"
                onClick={() => void confirm()}
                disabled={busy !== null || ready.length === 0}
              >
                {busy === 'commit'
                  ? 'Creating…'
                  : `Create ${ready.length} account${ready.length === 1 ? '' : 's'}`}
              </button>
              <button
                className="ghost"
                onClick={() => {
                  setStage('choose');
                  setPreview(null);
                  setRows([]);
                }}
                disabled={busy !== null}
              >
                Start again
              </button>
            </div>
          </section>
        )}

        {stage === 'done' && (
          <section className="panel" data-testid="import-result">
            <div className="panel-head">
              <h2 className="panel-title">
                {accounts.length} account{accounts.length === 1 ? '' : 's'} created
              </h2>
              <span className="panel-note">Passwords shown once</span>
            </div>

            <div className="panel-body stack">
              <p className="alert warn">
                Download this before you leave the page. The passwords are not stored anywhere
                they can be read again — if one is lost, set a new one for that girl from the
                student list. Each girl chooses her own password the first time she signs in.
              </p>
              <div className="row">
                <button className="primary" onClick={() => void downloadSheet()} disabled={busy !== null}>
                  <Icon name="words" />
                  {busy === 'file' ? 'Building…' : 'Download the sheet'}
                </button>
                <Link className="button-link" href="/students">
                  Go to my students
                </Link>
              </div>
            </div>

            <div className="table-wrap">
              <table className="vocab-table">
                <thead>
                  <tr>
                    <th scope="col">Name</th>
                    <th scope="col">Class</th>
                    <th scope="col">Sign-in name</th>
                    <th scope="col">Temporary password</th>
                  </tr>
                </thead>
                <tbody>
                  {accounts.map((account) => (
                    <tr key={account.username}>
                      <td>
                        <bdi>{account.fullName}</bdi>
                      </td>
                      <td>
                        {account.className ? (
                          <bdi>{account.className}</bdi>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td>
                        <code>{account.username}</code>
                      </td>
                      <td>
                        <code className="temp">{account.password}</code>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </main>
    </>
  );
}
