import { deflateRawSync } from 'node:zlib';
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

describe('a file built to do harm rather than to be read', () => {
  /**
   * Packs one entry whose directory lies about how big it unpacks to.
   *
   * Every size in a zip is just a number someone wrote in the file. A reader
   * that believes the declared size and then inflates the stream anyway has
   * no limit at all, so this builds exactly that file: small enough to upload,
   * declaring a hundred bytes, carrying a stream that is far larger.
   */
  function archiveThatLiesAboutItsSize(unpacked: number): Buffer {
    const packed = deflateRawSync(Buffer.alloc(unpacked, 0x20), { level: 9 });
    const name = Buffer.from('xl/sharedStrings.xml');
    const DECLARED = 100;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(DECLARED, 22);
    local.writeUInt16LE(name.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(DECLARED, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(0, 42);

    const body = Buffer.concat([local, name, packed]);
    const index = Buffer.concat([central, name]);

    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(1, 8);
    end.writeUInt16LE(1, 10);
    end.writeUInt32LE(index.length, 12);
    end.writeUInt32LE(body.length, 16);

    return Buffer.concat([body, index, end]);
  }

  it('stops unpacking at the limit instead of at the size the file claims', () => {
    // Thirty-two megabytes compresses to about thirty kilobytes, so this is a
    // small upload. Believing its declared size and inflating it anyway is how
    // a two megabyte file becomes gigabytes of memory -- and past a certain
    // size Node does not raise something catchable, it ends the process, which
    // would take the platform down for every school on it.
    const hostile = archiveThatLiesAboutItsSize(32 * 1024 * 1024);

    expect(hostile.length).toBeLessThan(1024 * 1024);
    expect(() => readFirstSheet(hostile)).toThrow(SpreadsheetError);
  });

  it('says so plainly rather than leaking what it found', () => {
    const hostile = archiveThatLiesAboutItsSize(32 * 1024 * 1024);

    expect(() => readFirstSheet(hostile)).toThrow(/too large, or damaged/);
  });

  /** Packs one small sheet, honestly, so the sheet's own contents are the test. */
  function archiveHolding(sheetXml: string): Buffer {
    const packed = deflateRawSync(Buffer.from(sheetXml), { level: 9 });
    const name = Buffer.from('xl/worksheets/sheet1.xml');

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(sheetXml.length, 22);
    local.writeUInt16LE(name.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(sheetXml.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(0, 42);

    const body = Buffer.concat([local, name, packed]);
    const index = Buffer.concat([central, name]);

    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(1, 8);
    end.writeUInt16LE(1, 10);
    end.writeUInt32LE(index.length, 12);
    end.writeUInt32LE(body.length, 16);

    return Buffer.concat([body, index, end]);
  }

  it('refuses a cell that claims to sit past the last column there is', () => {
    // Two hundred bytes. The harm is not in the file's size but in the row the
    // reader would build to reach the column the cell names: filling it ends
    // the process, and with it every other school's requests.
    const hostile = archiveHolding(
      '<worksheet><sheetData><row r="1">' +
        '<c r="ZZZZZZZZ1" t="inlineStr"><is><t>x</t></is></c>' +
        '</row></sheetData></worksheet>',
    );

    expect(hostile.length).toBeLessThan(1024);
    expect(() => readFirstSheet(hostile)).toThrow(SpreadsheetError);
  });

  it('still reads a sheet that uses the far end of a real spreadsheet', () => {
    // XFD is the last real column. The limit has to fall outside what a
    // spreadsheet can hold, not inside it.
    const grid = readFirstSheet(
      archiveHolding(
        '<worksheet><sheetData><row r="1">' +
          '<c r="A1" t="inlineStr"><is><t>first</t></is></c>' +
          '<c r="XFD1" t="inlineStr"><is><t>last</t></is></c>' +
          '</row></sheetData></worksheet>',
      ),
    );

    expect(grid[0][0]).toBe('first');
    expect(grid[0][16383]).toBe('last');
  });

  it('leaves a character escape outside Unicode as it was written', () => {
    // String.fromCodePoint throws past the last code point. Thrown here it is
    // not a spreadsheet error, so it would reach the teacher as a blank
    // failure rather than as something she can act on.
    const grid = readFirstSheet(
      archiveHolding(
        '<worksheet><sheetData><row r="1">' +
          '<c r="A1" t="inlineStr"><is><t>&#x110000;</t></is></c>' +
          '</row></sheetData></worksheet>',
      ),
    );

    expect(grid[0][0]).toBe('&#x110000;');
  });
});
