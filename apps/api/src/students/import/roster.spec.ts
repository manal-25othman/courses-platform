import { describe, expect, it } from 'vitest';
import { readRoster } from './roster';
import { usernameFromName, transliterateWord } from './transliterate';

describe('reading the register a teacher sends', () => {
  it('reads the template she was given', () => {
    const { rows } = readRoster([
      ['اسم الطالبة', 'الفصل', 'اسم الدخول (اختياري)'],
      ['ليان عبدالله محمد', 'سادس أ', ''],
      ['ترف سلطان العتيبي', 'سادس أ', 'turaf.sultan'],
    ]);

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      fullName: 'ليان عبدالله محمد',
      className: 'سادس أ',
      username: 'layan.abdullah',
      usernameFromFile: false,
      problems: [],
    });
    expect(rows[1]).toMatchObject({ username: 'turaf.sultan', usernameFromFile: true });
  });

  it('reads a heading that says the same thing in two languages', () => {
    // The template this platform hands out is headed in both, because the
    // teacher is the join between an English screen and an Arabic register.
    const { rows } = readRoster([
      ['Student name / اسم الطالبة', 'Class / الفصل', 'Sign-in name / اسم الدخول (optional)'],
      ['نورة فيصل', 'سادس ب', 'noura.f'],
    ]);

    expect(rows[0]).toMatchObject({
      fullName: 'نورة فيصل',
      className: 'سادس ب',
      username: 'noura.f',
      usernameFromFile: true,
    });
  });

  it('reads a register that opens with a title above the headings', () => {
    // A school register is headed the way a school heads a document: the
    // title first, then the columns. The title holds the word "الصف", so a
    // reader that takes the first row for its headings reads this file as
    // having a class column and nothing else -- and every girl in it
    // disappears. This is the commonest shape a real register arrives in.
    const { rows, skipped } = readRoster([
      ['كشف طالبات الصف السادس — الفصل الدراسي الثاني', '', ''],
      ['الفصل', 'الاسم', 'اسم الدخول'],
      ['سادس أ', 'ليان بنت عبدالله بن ناصر', ''],
      ['سادس ب', 'لمى بنت تركي الغامدي', ''],
    ]);

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      line: 3,
      fullName: 'ليان بنت عبدالله بن ناصر',
      className: 'سادس أ',
      username: 'layan.abdullah',
    });
    expect(skipped).toBe(0);
  });

  it('does not take an empty column for the class', () => {
    // A register often carries a column the school left blank. It repeats
    // perfectly, which is exactly what a class column looks like, so without
    // a guard it wins and every girl comes out with no class at all.
    const { rows } = readRoster([
      ['ليان عبدالله', 'سادس أ', ''],
      ['ترف سلطان', 'سادس أ', ''],
      ['نورة فيصل', 'سادس أ', ''],
      ['جوري سعد', 'سادس أ', ''],
      ['رهف ماجد', 'سادس ب', ''],
      ['لمى تركي', 'سادس ب', ''],
    ]);

    expect(rows[0]).toMatchObject({ fullName: 'ليان عبدالله', className: 'سادس أ' });
    expect(rows[4]).toMatchObject({ fullName: 'رهف ماجد', className: 'سادس ب' });
  });

  it('does not read a line of prose as a heading row', () => {
    // Nothing here is a heading: the first line simply mentions a class. The
    // columns have to be worked out from the cells instead, and the title
    // must not be eaten as though it were a heading row.
    const { rows } = readRoster([
      ['ليان عبدالله', 'سادس أ'],
      ['ترف سلطان', 'سادس أ'],
      ['نورة فيصل', 'سادس أ'],
      ['جوري سعد', 'سادس أ'],
      ['رهف ماجد', 'سادس ب'],
      ['لمى تركي', 'سادس ب'],
    ]);

    expect(rows).toHaveLength(6);
    expect(rows[0]).toMatchObject({ fullName: 'ليان عبدالله', className: 'سادس أ' });
  });

  it('reads her own headings, in her own order', () => {
    // Nobody renames their columns to match a template. The headings here are
    // a real school's: the class first, and "الاسم" for the name.
    const { rows } = readRoster([
      ['الشعبة', 'الاسم', 'username'],
      ['6A', 'نورة فيصل', 'noura.f'],
    ]);

    expect(rows[0]).toMatchObject({
      className: '6A',
      fullName: 'نورة فيصل',
      username: 'noura.f',
    });
  });

  it('reads a bare list of names with no headings at all', () => {
    // The commonest file of all: a column of names, nothing else.
    const { rows } = readRoster([['ليان عبدالله'], ['ترف سلطان'], ['نورة فيصل']]);

    expect(rows.map((row) => row.fullName)).toEqual(['ليان عبدالله', 'ترف سلطان', 'نورة فيصل']);
    expect(rows.every((row) => row.problems.length === 0)).toBe(true);
    expect(rows.every((row) => row.username !== '')).toBe(true);
  });

  it('works out which column is which when there are no headings', () => {
    const { rows } = readRoster([
      ['سادس أ', 'ليان عبدالله', 'layan.a'],
      ['سادس أ', 'ترف سلطان', 'turaf.s'],
      ['سادس أ', 'نورة فيصل', 'noura.f'],
    ]);

    expect(rows[0]).toMatchObject({
      className: 'سادس أ',
      fullName: 'ليان عبدالله',
      username: 'layan.a',
    });
  });

  it('passes over a blank row without calling it a broken girl', () => {
    const { rows, skipped } = readRoster([
      ['اسم الطالبة', 'الفصل'],
      ['ليان عبدالله', 'سادس أ'],
      ['', ''],
      ['ترف سلطان', 'سادس أ'],
    ]);

    // An empty row is invisible to her too, so it is not worth a line in the
    // report. A row that has something in it but no girl is -- below.
    expect(rows).toHaveLength(2);
    expect(skipped).toBe(0);
  });

  it('counts a row that holds something but nobody', () => {
    // A stray class in the margin, a heading repeated halfway down. She is
    // told the arithmetic -- thirty rows, twenty-nine girls -- rather than
    // left to find the difference herself.
    const { rows, skipped } = readRoster([
      ['اسم الطالبة', 'الفصل'],
      ['ليان عبدالله', 'سادس أ'],
      ['', 'سادس ب'],
    ]);

    expect(rows).toHaveLength(1);
    expect(skipped).toBe(1);
  });

  it('gives her the row number in her own file', () => {
    // So that "row 14 has no name" means row 14 of what is on her screen.
    const { rows } = readRoster([
      ['اسم الطالبة'],
      ['ليان عبدالله'],
      ['ترف سلطان'],
    ]);

    expect(rows.map((row) => row.line)).toEqual([2, 3]);
  });

  it('separates two girls whose names suggest the same sign-in name', () => {
    const { rows } = readRoster([
      ['اسم الطالبة'],
      ['ليان محمد'],
      ['ليان محمد العتيبي'],
    ]);

    expect(rows[0].username).not.toBe(rows[1].username);
    expect(rows[1].notes.length).toBeGreaterThan(0);
  });

  it('will not propose a name the school already has', () => {
    const { rows } = readRoster([['اسم الطالبة'], ['ليان محمد']], new Set(['layan.mohammed']));

    expect(rows[0].username).not.toBe('layan.mohammed');
    expect(rows[0].problems).toEqual([]);
  });

  it('blocks a sign-in name she typed that is already taken', () => {
    const { rows } = readRoster(
      [
        ['اسم الطالبة', 'اسم الدخول'],
        ['ليان محمد', 'Layan.Mohammed'],
      ],
      new Set(['layan.mohammed']),
    );

    // Capitals do not make it a different name: a girl typing on a tablet gets
    // a capital whether she wants one or not.
    expect(rows[0].problems).toContain('This sign-in name is already taken.');
  });

  it('blocks a sign-in name with characters a girl cannot type', () => {
    const { rows } = readRoster([
      ['اسم الطالبة', 'اسم الدخول'],
      ['ليان محمد', 'ليان@المدرسة'],
    ]);

    expect(rows[0].problems).toHaveLength(1);
    expect(rows[0].problems[0]).toContain('not allowed');
  });

  it('reports a row with a sign-in name and no girl behind it', () => {
    const { rows } = readRoster([
      ['اسم الطالبة', 'اسم الدخول'],
      ['', 'orphan.name'],
    ]);

    expect(rows[0].problems).toContain('This row has no name.');
  });

  it('asks her to name a girl whose name it cannot render', () => {
    const { rows } = readRoster([['اسم الطالبة'], ['林']]);

    expect(rows[0].problems[0]).toContain('Write one in the file');
  });

  it('finds nothing in an empty sheet, without inventing a row', () => {
    expect(readRoster([]).rows).toEqual([]);
    expect(readRoster([['', ''], ['', '']]).rows).toEqual([]);
  });
});

describe('turning a name into a sign-in name', () => {
  it('writes a name the way the family writes it', () => {
    expect(usernameFromName('ليان عبدالله')).toBe('layan.abdullah');
    expect(usernameFromName('ترف سلطان')).toBe('turaf.sultan');
    expect(usernameFromName('نورة فيصل')).toBe('noura.faisal');
  });

  it('steps over the words that are not part of her name', () => {
    // "ليان بنت سلطان بن العتيبي" is Layan, daughter of Sultan. Taking the
    // first two words literally would make every girl in the school a bint.
    expect(usernameFromName('ليان بنت سلطان بن العتيبي')).toBe('layan.sultan');
  });

  it('joins عبد back to the word it belongs with', () => {
    expect(usernameFromName('ليان عبد الله')).toBe('layan.abdullah');
  });

  it('leaves a name already written in English alone', () => {
    expect(usernameFromName('Sara Khan')).toBe('sara.khan');
  });

  it('falls back to the letters where it does not know the name', () => {
    // Not pretty, and not meant to be: it is typeable, it is the same every
    // time, and the teacher sees it before it is used.
    expect(transliterateWord('زقزوق')).toBe('zqzwq');
  });

  it('reads the definite article as a syllable, not two letters', () => {
    expect(transliterateWord('العتيبي')).toBe('alatyby');
  });

  it('gives nothing back for a name it cannot render at all', () => {
    expect(usernameFromName('林')).toBe('');
    expect(usernameFromName('  ')).toBe('');
  });

  it('reads digits typed on an Arabic keyboard', () => {
    expect(transliterateWord('٦')).toBe('6');
  });
});
