import { Grid } from '../../common/xlsx';
import { usernameKey } from '../../common/username';
import { distinctUsername, usernameFromName } from './transliterate';

/**
 * Making sense of the register a teacher actually sends.
 *
 * There is a template, and some teachers will use it. The rest will send the
 * file the school already keeps: the columns in a different order, a title
 * across the top, her own headings, or no headings at all and just a list of
 * names. Refusing those is refusing the job -- the point of the feature is
 * that she does not retype eighty-seven names, and "please reformat your file
 * and try again" is retyping eighty-seven names.
 *
 * So this reads the shape of the sheet rather than demanding one. What it
 * cannot work out, it says so about, row by row, and the teacher sees every
 * row before anything is created.
 */

/** A username a girl can be given: the same rule the create form uses. */
const USERNAME = /^[a-zA-Z0-9._-]{3,50}$/;

export const MAX_ROWS = 500;

/**
 * How long a cell may be and still be read as a heading, and how many lines
 * of preamble may sit above the heading row.
 *
 * "Student name / اسم الطالبة" is twenty-odd characters once its spaces are
 * taken out; a title across the top of a register is far longer. Two lines of
 * preamble covers a title and a term beneath it.
 */
const MAX_HEADING_SHAPE = 40;
const MAX_PREAMBLE_ROWS = 2;

/** Headings that name each column, in both languages and the usual variants. */
const HEADINGS: Record<'className' | 'fullName' | 'username', string[]> = {
  className: ['الفصل', 'الشعبة', 'الشعبه', 'الصف', 'class', 'section', 'group'],
  fullName: [
    'الاسم',
    'اسمالطالبة',
    'اسمالطالبه',
    'اسمالطالب',
    'الاسمالرباعي',
    'الاسمالكامل',
    'اسم',
    'name',
    'fullname',
    'studentname',
    'student',
  ],
  username: [
    'اسمالدخول',
    'اسمالمستخدم',
    'اسمالدخولالمقترح',
    'المستخدم',
    'username',
    'user',
    'login',
    'userid',
  ],
};

/**
 * Headings compare without spaces or case: "Full Name" is "fullname".
 *
 * A note in brackets goes too. The template's own username column is headed
 * "اسم الدخول (اختياري)" -- "sign-in name (optional)" -- because a teacher
 * needs telling that she may leave it blank, and without this the template
 * this platform hands out is a file it cannot read back.
 */
function headingShape(cell: string): string {
  return cell
    .toLowerCase()
    .replace(/[(（][^)）]*[)）]/g, '')
    .replace(/[\s_:：*‏‎]+/g, '');
}

interface Columns {
  className: number;
  fullName: number;
  username: number;
}

/**
 * Which column is which, from the headings if there are any.
 *
 * Returns nothing when the first row is not a heading row, which is as common
 * as not: a register exported from a school system frequently starts straight
 * in on the names.
 */
function columnsFromHeadings(row: string[]): Columns | null {
  const found: Columns = { className: -1, fullName: -1, username: -1 };

  row.forEach((cell, index) => {
    const shape = headingShape(cell);
    // A heading is a label, not a sentence. Without this, the title a school
    // writes across the top of its register -- "كشف طالبات الصف السادس" --
    // counts as a class heading, because it contains the word "الصف".
    if (shape.length > MAX_HEADING_SHAPE) return;

    // Matched by containment rather than equality, so a column headed in both
    // languages -- "Student name / اسم الطالبة", which is how the template
    // this platform hands out is headed -- is understood.
    //
    // The order is the whole correctness of it. "اسم الدخول" contains "اسم",
    // and "username" contains "name", so the narrower meaning has to be tried
    // first or every sign-in column would be read as a name column.
    for (const key of ['username', 'className', 'fullName'] as const) {
      if (found[key] === -1 && HEADINGS[key].some((word) => shape.includes(word))) {
        found[key] = index;
        return;
      }
    }
  });

  // One matched word is not a heading row. A row of real headings says where
  // the names are, or else says both which class and which sign-in name --
  // anything less is a line of prose with a word in common.
  const isHeadingRow =
    found.fullName >= 0 || (found.className >= 0 && found.username >= 0);

  return isHeadingRow ? found : null;
}

/**
 * Finds the heading row, which is not always the first row.
 *
 * A register as often as not opens with a title, sometimes a second line
 * giving the term or the teacher, and only then the headings. Looking only at
 * the first row means reading such a file as having no headings at all, and
 * then reading its title as a girl.
 */
function findHeadings(rows: Grid): { columns: Columns; at: number } | null {
  const depth = Math.min(rows.length, MAX_PREAMBLE_ROWS + 1);
  for (let at = 0; at < depth; at += 1) {
    const columns = columnsFromHeadings(rows[at]);
    if (columns) return { columns, at };
  }
  return null;
}

/**
 * Which column is which, from what the cells hold.
 *
 * A full name has a space in it and is written in letters; a username has no
 * space and is written in the narrow set a username may use; a class is short
 * and repeats. Guessed in that order because the name is the one column the
 * import cannot do without, so it is the one worth being surest about.
 */
function columnsFromContent(rows: Grid): Columns {
  const width = Math.max(...rows.map((row) => row.length), 1);
  const column = (index: number) => rows.map((row) => row[index] ?? '').filter((cell) => cell !== '');

  const scores = Array.from({ length: width }, (_, index) => {
    const cells = column(index);
    if (cells.length === 0) return { index, name: 0, username: 0, distinct: 0 };
    return {
      index,
      name: cells.filter((cell) => /\s/.test(cell) && /\p{L}/u.test(cell)).length / cells.length,
      username: cells.filter((cell) => USERNAME.test(cell)).length / cells.length,
      distinct: new Set(cells).size / cells.length,
    };
  });

  // Where two columns both look like names -- "سادس أ" has a space and
  // letters in it just as a name does -- the one that varies is the name. A
  // class is the same word thirty times over.
  const nameColumn = [...scores].sort((a, b) => b.name - a.name || b.distinct - a.distinct)[0];
  const usernameColumn = [...scores]
    .filter((score) => score.index !== nameColumn.index && score.username > 0.8)
    .sort((a, b) => b.username - a.username)[0];
  // A class repeats: thirty girls, one class. The least varied column left.
  //
  // An empty column is not the least varied one; it is no column at all. It
  // scores zero on everything, which would otherwise win this outright and
  // leave every girl with no class.
  const classColumn = [...scores]
    .filter(
      (score) =>
        score.distinct > 0 &&
        score.index !== nameColumn.index &&
        score.index !== usernameColumn?.index,
    )
    .sort((a, b) => a.distinct - b.distinct)[0];

  return {
    fullName: nameColumn.name > 0 ? nameColumn.index : 0,
    username: usernameColumn?.index ?? -1,
    className: classColumn && classColumn.distinct < 0.5 ? classColumn.index : -1,
  };
}

/** One girl, as her row in the file reads once it has been understood. */
export interface RosterRow {
  /** Her row number in the teacher's own file, so she can go and look at it. */
  line: number;
  fullName: string;
  className: string;
  username: string;
  /** True when the username came from the file rather than from her name. */
  usernameFromFile: boolean;
  /** Why this row cannot be created. Empty means it can. */
  problems: string[];
  /** Worth her eye, but not in the way. */
  notes: string[];
}

export interface Roster {
  rows: RosterRow[];
  /** Rows the file had that are not girls: a title, a total, a blank. */
  skipped: number;
}

/**
 * Reads a grid as a register.
 *
 * `reserved` is every username already spoken for -- in the school, and as
 * this goes along, in the file itself -- in the form usernames are compared
 * in. Passing the school's names in is what stops the preview from proposing
 * one that the commit would then refuse.
 */
export function readRoster(grid: Grid, reserved: Set<string> = new Set()): Roster {
  const nonEmpty = grid.filter((row) => row.some((cell) => cell !== ''));
  if (nonEmpty.length === 0) {
    return { rows: [], skipped: 0 };
  }

  const headings = findHeadings(nonEmpty);
  const body = headings ? nonEmpty.slice(headings.at + 1) : nonEmpty;
  const columns = headings ? headings.columns : columnsFromContent(body);

  const taken = new Set(reserved);
  const rows: RosterRow[] = [];
  let skipped = 0;

  body.forEach((row, index) => {
    // The line number in her file, counting whatever stood above the names.
    const line = index + 1 + (headings ? headings.at + 1 : 0);
    const fullName = (row[columns.fullName] ?? '').trim();
    const className = columns.className >= 0 ? (row[columns.className] ?? '').trim() : '';
    const given = columns.username >= 0 ? (row[columns.username] ?? '').trim() : '';

    if (fullName === '' && given === '') {
      // A spacer, a total, or a stray note in the margin. Counted so she can
      // see the arithmetic, not reported as a broken row.
      skipped += 1;
      return;
    }

    const problems: string[] = [];
    const notes: string[] = [];

    if (fullName === '') {
      problems.push('This row has no name.');
    } else if (fullName.length > 120) {
      problems.push('This name is too long to store.');
    }

    let username = given;
    if (given !== '') {
      if (!USERNAME.test(given)) {
        problems.push(
          'This sign-in name has characters that are not allowed. Use letters, numbers, dots, dashes and underscores.',
        );
      } else if (taken.has(usernameKey(given))) {
        problems.push('This sign-in name is already taken.');
      } else {
        taken.add(usernameKey(given));
      }
    } else if (fullName !== '') {
      const suggestion = distinctUsername(usernameFromName(fullName), taken);
      if (suggestion === '') {
        problems.push('No sign-in name could be made from this name. Write one in the file.');
      } else {
        username = suggestion;
        if (/\d$/.test(suggestion)) {
          notes.push('Another girl suggested the same sign-in name, so this one ends in a number.');
        }
      }
    }

    rows.push({
      line,
      fullName,
      className,
      username,
      usernameFromFile: given !== '',
      problems,
      notes,
    });
  });

  return { rows, skipped };
}
