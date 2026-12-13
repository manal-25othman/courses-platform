import { inflateRawSync } from 'node:zlib';

/**
 * Reading and writing the one spreadsheet shape this platform needs.
 *
 * A teacher's register arrives as the file her school already keeps, which is
 * an .xlsx, and the accounts go back to her the same way. That is the whole
 * requirement: a grid of text, read from a file she filled in, and written to
 * a file she opens.
 *
 * Written by hand rather than taken from a library, for one reason. The
 * obvious library pulls in a hundred and fifty packages, among them a zip
 * reader carrying a path-traversal advisory -- the class of bug where an
 * archive names a file outside the folder it is being unpacked into, and the
 * unpacker obliges. The file being read here is uploaded by whoever reaches
 * the endpoint, and the records beside it are eighty-seven children's. Nothing
 * below writes to disk at all, so there is no path to traverse: the archive is
 * read in memory, two parts of it are inflated, and the rest is ignored.
 *
 * Deliberately narrow. It reads strings out of cells and writes strings into
 * them. Formulas, dates, number formats, merged cells, several sheets,
 * pictures and charts are all either flattened to their text or dropped, and a
 * file that needs any of them is the wrong file for this job.
 */

/** A sheet as a grid of trimmed strings, row-major, ragged rows allowed. */
export type Grid = string[][];

/**
 * The largest file this will unpack, and the most parts it will look at.
 *
 * A few hundred girls' names is tens of kilobytes. The limits are far above
 * anything real and exist only so that a small archive claiming to expand into
 * a gigabyte is refused before the memory is asked for, which is the other
 * thing a zip reader has to be careful about.
 *
 * The size an entry declares cannot be trusted: it is a number in the file,
 * written by whoever made the file, and nothing obliges it to match what the
 * compressed bytes actually expand to. So the limit is given to the inflater
 * itself, which stops as soon as the output passes it. Without that, a two
 * megabyte upload declaring a hundred bytes can expand to two gigabytes, and
 * Node does not raise an error that can be caught at that size -- it stops
 * the whole process, which takes the platform down for everyone.
 */
const MAX_UNPACKED_BYTES = 16 * 1024 * 1024;
const MAX_ENTRIES = 512;

/**
 * The last column a spreadsheet has, which is XFD -- the 16,384th.
 *
 * A cell reference is letters, and nothing in the file stops it being nine of
 * them. "ZZZZZZZZ" is column two hundred billion, and a row padded out to meet
 * it ends the process before it ends the request. No program that writes
 * spreadsheets produces a reference past this one.
 */
const MAX_COLUMNS = 16384;

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

interface ZipEntry {
  name: string;
  compression: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

export class SpreadsheetError extends Error {}

/**
 * Lists what an .xlsx holds, from its central directory.
 *
 * A zip is read from its end: the last record points at the index, and the
 * index points at each file. Reading it from the front instead -- walking the
 * local headers -- is what produces readers that disagree with the writer
 * about which copy of a name is real.
 */
function readDirectory(buffer: Buffer): ZipEntry[] {
  // The end record is last, unless the archive carries a comment, which may be
  // up to 64 KiB. Scanning back over that window is how it is found.
  const from = Math.max(0, buffer.length - 0x10000 - 22);
  let eocd = -1;
  for (let at = buffer.length - 22; at >= from; at -= 1) {
    if (buffer.readUInt32LE(at) === EOCD_SIGNATURE) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) {
    throw new SpreadsheetError('That file is not a spreadsheet.');
  }

  const count = buffer.readUInt16LE(eocd + 10);
  let at = buffer.readUInt32LE(eocd + 16);
  if (count > MAX_ENTRIES || at >= buffer.length) {
    throw new SpreadsheetError('That spreadsheet is not one this can read.');
  }

  const entries: ZipEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > buffer.length || buffer.readUInt32LE(at) !== CENTRAL_SIGNATURE) {
      throw new SpreadsheetError('That spreadsheet is damaged.');
    }
    const nameLength = buffer.readUInt16LE(at + 28);
    const extraLength = buffer.readUInt16LE(at + 30);
    const commentLength = buffer.readUInt16LE(at + 32);
    entries.push({
      name: buffer.toString('utf8', at + 46, at + 46 + nameLength),
      compression: buffer.readUInt16LE(at + 10),
      compressedSize: buffer.readUInt32LE(at + 20),
      uncompressedSize: buffer.readUInt32LE(at + 24),
      localHeaderOffset: buffer.readUInt32LE(at + 42),
    });
    at += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/** Inflates one entry, as text. */
function readEntry(buffer: Buffer, entry: ZipEntry): string {
  if (entry.uncompressedSize > MAX_UNPACKED_BYTES) {
    throw new SpreadsheetError('That spreadsheet is too large.');
  }
  if (entry.compressedSize > MAX_UNPACKED_BYTES) {
    throw new SpreadsheetError('That spreadsheet is too large.');
  }

  const at = entry.localHeaderOffset;
  if (at + 30 > buffer.length || buffer.readUInt32LE(at) !== LOCAL_SIGNATURE) {
    throw new SpreadsheetError('That spreadsheet is damaged.');
  }
  // The local header repeats the name and carries its own extra field, which
  // is routinely a different length from the one in the index, so the data
  // offset has to be computed from the local header and not from the index.
  const start = at + 30 + buffer.readUInt16LE(at + 26) + buffer.readUInt16LE(at + 28);
  const end = start + entry.compressedSize;
  if (end > buffer.length) {
    throw new SpreadsheetError('That spreadsheet is damaged.');
  }

  const data = buffer.subarray(start, end);
  if (entry.compression === 0) return data.toString('utf8');
  if (entry.compression !== 8) {
    throw new SpreadsheetError('That spreadsheet is not one this can read.');
  }

  try {
    // maxOutputLength is the guard that matters: it is checked against the
    // bytes as they come out, not against what the file claims they will be.
    return inflateRawSync(data, { maxOutputLength: MAX_UNPACKED_BYTES }).toString('utf8');
  } catch {
    // Either it ran past the limit or the stream is not valid deflate. Both
    // mean the same thing to the teacher holding the file.
    throw new SpreadsheetError('That spreadsheet is too large, or damaged.');
  }
}

/** Turns the five XML entities and numeric escapes back into their characters. */
function unescapeXml(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos);/g, (whole, name: string) => {
    if (name === 'amp') return '&';
    if (name === 'lt') return '<';
    if (name === 'gt') return '>';
    if (name === 'quot') return '"';
    if (name === 'apos') return "'";
    const code = name.startsWith('#x') ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    // Past the last code point Unicode has, fromCodePoint throws rather than
    // returning anything, and the escape is left as it was written instead.
    return Number.isInteger(code) && code >= 0 && code <= 0x10ffff
      ? String.fromCodePoint(code)
      : whole;
  });
}

/** Every `<t>` inside a fragment, joined. A styled cell is split across runs. */
function textOf(fragment: string): string {
  const parts = fragment.match(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g) ?? [];
  return parts
    .map((part) => unescapeXml(part.replace(/^<t(?:\s[^>]*)?>/, '').replace(/<\/t>$/, '')))
    .join('');
}

/** "C" is the third column, "AB" the twenty-eighth. */
function columnOf(reference: string): number {
  const letters = /^([A-Z]+)/.exec(reference.toUpperCase())?.[1] ?? 'A';
  let index = 0;
  for (const letter of letters) {
    index = index * 26 + (letter.charCodeAt(0) - 64);
    if (index > MAX_COLUMNS) {
      throw new SpreadsheetError('That spreadsheet is damaged.');
    }
  }
  return index - 1;
}

function parseSheet(xml: string, sharedStrings: string[]): Grid {
  const grid: Grid = [];

  for (const rowXml of xml.match(/<row[\s\S]*?(?:\/>|<\/row>)/g) ?? []) {
    const row: string[] = [];
    for (const cellXml of rowXml.match(/<c[\s\S]*?(?:\/>|<\/c>)/g) ?? []) {
      const reference = /\sr="([A-Z]+\d+)"/.exec(cellXml)?.[1];
      const type = /\st="(\w+)"/.exec(cellXml)?.[1] ?? 'n';

      let value = '';
      if (type === 's') {
        // A shared string: the cell holds an index into the workbook's table.
        const index = Number(/<v>([\s\S]*?)<\/v>/.exec(cellXml)?.[1] ?? '');
        value = sharedStrings[index] ?? '';
      } else if (type === 'inlineStr') {
        value = textOf(cellXml);
      } else {
        // A number, a date serial, or a formula's cached result: whatever is
        // in the cell, as the file spells it. A register holds text, so this
        // is here to keep a stray numeric cell from reading as empty rather
        // than to make sense of it.
        value = unescapeXml(/<v>([\s\S]*?)<\/v>/.exec(cellXml)?.[1] ?? '');
      }

      const column = reference ? columnOf(reference) : row.length;
      while (row.length < column) row.push('');
      row[column] = value.trim();
    }
    grid.push(row);
  }

  return grid;
}

/**
 * The first sheet in an .xlsx that has anything on it.
 *
 * Not simply the first sheet. A register is as likely to arrive with the names
 * on the second tab and an empty "Sheet1" in front of it as not, and answering
 * "no names found" to a file that plainly has names in it is the kind of
 * refusal a teacher cannot act on.
 */
export function readFirstSheet(file: Buffer): Grid {
  const entries = readDirectory(file);

  const sharedEntry = entries.find((entry) => entry.name === 'xl/sharedStrings.xml');
  const sharedStrings = sharedEntry
    ? (readEntry(file, sharedEntry).match(/<si>[\s\S]*?<\/si>/g) ?? []).map(textOf)
    : [];

  const sheets = entries
    .filter((entry) => /^xl\/worksheets\/[^/]+\.xml$/.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));

  if (sheets.length === 0) {
    throw new SpreadsheetError('That file is not a spreadsheet.');
  }

  for (const sheet of sheets) {
    const grid = parseSheet(readEntry(file, sheet), sharedStrings).filter((row) =>
      row.some((cell) => cell !== ''),
    );
    if (grid.length > 0) return grid;
  }

  return [];
}

// --- Writing -----------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let value = i;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[i] = value;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let crc = -1;
  for (const byte of data) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ -1) >>> 0;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    // Characters a spreadsheet file may not contain at all. A name never has
    // one; a pasted cell sometimes does, and one of them makes the whole file
    // unopenable, which looks to the teacher like the platform is broken.
    // eslint-disable-next-line no-control-regex -- the point of the line
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
}

/** One file inside the archive, stored rather than compressed. */
interface Part {
  name: string;
  body: Buffer;
}

/**
 * Packs the parts into a zip, uncompressed.
 *
 * Compression is left out on purpose: a register is a few kilobytes either
 * way, and a stored entry is a length and a checksum, with no second format to
 * get wrong. The fewer moving parts between the names and the teacher's
 * screen, the better.
 */
function pack(parts: Part[]): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;

  for (const part of parts) {
    const name = Buffer.from(part.name, 'utf8');
    const crc = crc32(part.body);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIGNATURE, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // names are UTF-8
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(part.body.length, 18);
    local.writeUInt32LE(part.body.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, part.body);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(CENTRAL_SIGNATURE, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(0, 10);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(part.body.length, 20);
    entry.writeUInt32LE(part.body.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, name);

    offset += 30 + name.length + part.body.length;
  }

  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(EOCD_SIGNATURE, 0);
  end.writeUInt16LE(parts.length, 8);
  end.writeUInt16LE(parts.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, directory, end]);
}

export interface SheetToWrite {
  /** The tab's name, as it appears at the bottom of the window. */
  name: string;
  /** The first row, shown in bold and frozen so it stays while she scrolls. */
  header: string[];
  rows: string[][];
  /** Column widths in characters. Arabic names need more room than "A". */
  widths?: number[];
}

function sheetXml(sheet: SheetToWrite): string {
  const all = [sheet.header, ...sheet.rows];
  const widths = (sheet.widths ?? sheet.header.map(() => 24))
    .map((width, index) => `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`)
    .join('');

  const rows = all
    .map((row, rowIndex) => {
      const style = rowIndex === 0 ? ' s="1"' : '';
      const cells = row
        .map((cell, columnIndex) => {
          const reference = `${columnName(columnIndex)}${rowIndex + 1}`;
          // Inline strings throughout, so there is no shared-string table to
          // keep in step with the cells that point into it. Every value this
          // writes is a name, a username or a password: text, even when it
          // happens to be all digits, and a password written as a number is a
          // password Excel will reformat.
          return `<c r="${reference}"${style} t="inlineStr"><is><t xml:space="preserve">${escapeXml(cell)}</t></is></c>`;
        })
        .join('');
      return `<row r="${rowIndex + 1}">${cells}</row>`;
    })
    .join('');

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0" rightToLeft="1"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${widths}</cols><sheetData>${rows}</sheetData></worksheet>`;
}

function columnName(index: number): string {
  let name = '';
  let remaining = index;
  do {
    name = String.fromCharCode(65 + (remaining % 26)) + name;
    remaining = Math.floor(remaining / 26) - 1;
  } while (remaining >= 0);
  return name;
}

/**
 * Writes a workbook of one sheet per entry.
 *
 * Right-to-left by default, because every sheet this platform hands back has
 * Arabic names in its first column and a teacher should not have to reverse
 * the view to read her own register.
 */
export function writeWorkbook(sheets: SheetToWrite[]): Buffer {
  if (sheets.length === 0) {
    throw new SpreadsheetError('A workbook needs at least one sheet.');
  }

  const parts: Part[] = [
    {
      name: '[Content_Types].xml',
      body: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets
          .map(
            (_, index) =>
              `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
          )
          .join('')}</Types>`,
        'utf8',
      ),
    },
    {
      name: '_rels/.rels',
      body: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
        'utf8',
      ),
    },
    {
      name: 'xl/workbook.xml',
      body: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets
          .map(
            (sheet, index) =>
              `<sheet name="${escapeXml(sheet.name).slice(0, 31)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`,
          )
          .join('')}</sheets></workbook>`,
        'utf8',
      ),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      body: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets
          .map(
            (_, index) =>
              `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`,
          )
          .join('')}<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
        'utf8',
      ),
    },
    {
      // Two formats: the default, and a bold one for the header row.
      name: 'xl/styles.xml',
      body: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
        'utf8',
      ),
    },
    ...sheets.map((sheet, index) => ({
      name: `xl/worksheets/sheet${index + 1}.xml`,
      body: Buffer.from(sheetXml(sheet), 'utf8'),
    })),
  ];

  return pack(parts);
}
