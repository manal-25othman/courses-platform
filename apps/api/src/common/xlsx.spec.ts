import { describe, expect, it } from 'vitest';
import { readFirstSheet, writeWorkbook, SpreadsheetError } from './xlsx';
import { WORKBOOK_FROM_ANOTHER_TOOL } from './xlsx.fixture';

describe('reading a register a teacher sends in', () => {
  it('reads a workbook written by another tool', () => {
    const grid = readFirstSheet(WORKBOOK_FROM_ANOTHER_TOOL);

    expect(grid[0]).toEqual(['الفصل', 'اسم الطالبة', 'اسم الدخول المقترح']);
    expect(grid[1]).toEqual(['سادس أ', 'ليان عبدالله', 'layan.abdullah']);
  });

  it('skips an empty first tab and finds the names on the next one', () => {
    // The fixture's first tab is blank. Reading it and reporting "no names
    // found" to a file that plainly has names in it is a refusal a teacher
    // cannot act on.
    expect(readFirstSheet(WORKBOOK_FROM_ANOTHER_TOOL).length).toBeGreaterThan(1);
  });

  it('trims the spaces around a name typed with them', () => {
    const grid = readFirstSheet(WORKBOOK_FROM_ANOTHER_TOOL);

    expect(grid[3]).toEqual(['سادس ب', 'تالية سعد', 'talia.saad']);
  });

  it('keeps an empty middle cell as empty rather than shifting the row left', () => {
    // Row 6 of the fixture has its class and its username set and its name
    // blank. A reader that closes the gap would quietly file the username
    // under "name" and the row would pass validation as a different girl.
    const grid = readFirstSheet(WORKBOOK_FROM_ANOTHER_TOOL);

    expect(grid[4]).toEqual(['سادس ج', '', 'noora.x']);
  });

  it('reads a numeric cell as the digits it shows', () => {
    const grid = readFirstSheet(WORKBOOK_FROM_ANOTHER_TOOL);

    expect(grid[5][2]).toBe('12345');
  });

  it('refuses something that is not a spreadsheet at all', () => {
    expect(() => readFirstSheet(Buffer.from('this is a photograph, honestly'))).toThrow(
      SpreadsheetError,
    );
  });

  it('refuses a truncated file rather than returning half a register', () => {
    const half = WORKBOOK_FROM_ANOTHER_TOOL.subarray(0, 400);

    expect(() => readFirstSheet(half)).toThrow(SpreadsheetError);
  });
});

describe('writing the sheet of accounts a teacher downloads', () => {
  const written = writeWorkbook([
    {
      name: 'سادس أ',
      header: ['اسم الطالبة', 'اسم الدخول', 'كلمة المرور'],
      rows: [
        ['ليان عبدالله', 'layan.abdullah', 'q7m-2kd9'],
        ['ترف "محمد" & <س>', 'turaf.m', '0012345'],
      ],
    },
    { name: 'سادس ب', header: ['اسم الطالبة'], rows: [['تالية سعد']] },
  ]);

  it('comes back out the way it went in', () => {
    expect(readFirstSheet(written)).toEqual([
      ['اسم الطالبة', 'اسم الدخول', 'كلمة المرور'],
      ['ليان عبدالله', 'layan.abdullah', 'q7m-2kd9'],
      ['ترف "محمد" & <س>', 'turaf.m', '0012345'],
    ]);
  });

  it('keeps a password of digits as text, leading zero and all', () => {
    // A spreadsheet shown "0012345" as a number displays 12345, and the girl
    // then cannot sign in. Every cell is written as text for this reason.
    const sheet = readFirstSheet(written);

    expect(sheet[2][2]).toBe('0012345');
  });

  it('writes a real archive, not something only it can open', () => {
    // "PK" is the first two bytes of every zip, and an .xlsx is a zip. A file
    // that fails this does not get as far as Excel's parser.
    expect(written.subarray(0, 2).toString()).toBe('PK');
    expect(written.length).toBeGreaterThan(1000);
  });

  it('refuses to write a workbook with no sheets', () => {
    expect(() => writeWorkbook([])).toThrow(SpreadsheetError);
  });
});
