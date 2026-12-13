import { KNOWN_NAMES } from './arabic-names';

/**
 * Turning a girl's name into something she can type at a sign-in box.
 *
 * Her name is Arabic and the username field is not. Somebody has to bridge
 * that, and until now it was the teacher: eighty-seven names, by hand, each
 * one a chance to produce two accounts that differ by a letter.
 *
 * The result is not a translation and is not meant to be read as one. It is an
 * identifier -- short, lower-case, typeable on an English keyboard, and the
 * same every time the same name goes in. Where there is a choice between the
 * spelling a person would write and the spelling that comes out the same way
 * twice, this takes the second. "عبدالله" comes out "abdallah" and not
 * "abdullah", which is not how anyone writes it, and does not matter: she will
 * read it off a sheet and type it.
 *
 * A teacher who wants a particular username writes it in her file, and nothing
 * here touches it.
 */

/** Marks and lengthening that carry no sound of their own. */
const DIACRITICS = /[ؐ-ًؚ-ٰٟۖ-ۭـ]/g;

const LETTERS: Record<string, string> = {
  // The alif family, all of it just "a".
  ا: 'a',
  أ: 'a',
  إ: 'a',
  آ: 'a',
  ٱ: 'a',
  ى: 'a',
  ب: 'b',
  ت: 't',
  ة: 'a',
  ث: 'th',
  ج: 'j',
  ح: 'h',
  خ: 'kh',
  د: 'd',
  ذ: 'dh',
  ر: 'r',
  ز: 'z',
  س: 's',
  ش: 'sh',
  ص: 's',
  ض: 'd',
  ط: 't',
  ظ: 'z',
  // Ayn has no English sound. Written as "a", because dropping it turns
  // "عبدالله" into "bdallah" and nobody would believe that was their name.
  ع: 'a',
  غ: 'gh',
  ف: 'f',
  ق: 'q',
  ك: 'k',
  ل: 'l',
  م: 'm',
  ن: 'n',
  ه: 'h',
  و: 'w',
  ي: 'y',
  // Hamza carried on a letter keeps the carrier's sound; standing alone it
  // goes, since an apostrophe is not allowed in a username.
  ؤ: 'w',
  ئ: 'y',
  ء: '',
  // Persian and Urdu letters, in case a name arrives written with them.
  پ: 'p',
  چ: 'ch',
  ژ: 'zh',
  گ: 'g',
  ک: 'k',
  ی: 'y',
  ے: 'y',
  // Arabic-Indic digits, which a register typed on an Arabic keyboard has.
  '٠': '0',
  '١': '1',
  '٢': '2',
  '٣': '3',
  '٤': '4',
  '٥': '5',
  '٦': '6',
  '٧': '7',
  '٨': '8',
  '٩': '9',
};

/**
 * Words that are part of how a name is written rather than part of the name.
 *
 * A register in this region spells a name out in full -- "ليان بنت سلطان بن
 * الشيباني العتيبي" -- and the two words that identify her are the first and
 * her father's. Taking the first two words literally would give "layan.bint",
 * and every girl in the school would be a bint.
 */
const CONNECTORS = new Set(['بنت', 'بن', 'ابن', 'ابنة', 'آل', 'ال', 'bint', 'bin', 'ibn']);

/**
 * The form two spellings of the same name are compared in.
 *
 * The same name is written several ways: with or without the marks above the
 * alif, ending in ة or ه, ending in ى or ي. None of those change the name, and
 * listing every variant of every name in the list below would be a list three
 * times as long that still missed one.
 */
function normalizeArabic(word: string): string {
  return word
    .replace(DIACRITICS, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي');
}

/** The known names, keyed the way a name is compared rather than written. */
const KNOWN_BY_SHAPE = new Map(
  Object.entries(KNOWN_NAMES).map(([arabic, latin]) => [normalizeArabic(arabic), latin]),
);

/** One word, as letters that can go in a username. */
export function transliterateWord(word: string): string {
  const bare = word.replace(DIACRITICS, '');

  // The name as it is actually written, where this is a name it knows. Every
  // other branch below produces a consonant skeleton, which is typeable but
  // not readable, so a hit here is always the better answer.
  const known = KNOWN_BY_SHAPE.get(normalizeArabic(word));
  if (known) return known;

  // A name already written in Latin letters is left as it is; a register often
  // holds a mix of the two.
  if (/^[A-Za-z][A-Za-z0-9'’-]*$/.test(bare)) {
    return bare.toLowerCase().replace(/[^a-z0-9]/g, '');
  }

  // The definite article, which is a syllable rather than two letters of the
  // name: "العتيبي" is al-otaibi, not alaataybi.
  const body = bare.length > 3 && bare.startsWith('ال') ? `al${bare.slice(2)}` : bare;

  let out = '';
  for (const character of body) {
    out += LETTERS[character] ?? (/[a-zA-Z0-9]/.test(character) ? character.toLowerCase() : '');
  }
  return out.replace(/[^a-z0-9]/g, '');
}

/**
 * The username a name suggests: her own name and her father's, joined.
 *
 * Her own name alone is not enough -- four girls in one class are called
 * ليان -- and the whole name is too long to type. The first two words that
 * mean anything are the two that tell them apart, which is also how the school
 * itself refers to them.
 */
export function usernameFromName(fullName: string): string {
  const words = fullName
    .split(/[\s\u00a0]+/)
    .map((word) => word.trim())
    .filter((word) => word.length > 0 && !CONNECTORS.has(word.replace(DIACRITICS, '')));

  // "عبدالله" is one word, but a register as often writes it as two. Joined
  // back together before anything else looks at it, because "عبد" on its own
  // means nothing and the half left over would become her father's name.
  const joined: string[] = [];
  for (let at = 0; at < words.length; at += 1) {
    if (normalizeArabic(words[at]) === 'عبد' && at + 1 < words.length) {
      joined.push(words[at] + words[at + 1]);
      at += 1;
    } else {
      joined.push(words[at]);
    }
  }

  const parts: string[] = [];
  for (const word of joined) {
    const piece = transliterateWord(word);
    if (piece.length >= 2) parts.push(piece);
    if (parts.length === 2) break;
  }

  const stem = parts.join('.');

  // Nothing came through: a name written in a script this does not know, or
  // one that is only punctuation. The row is handed back for the teacher to
  // name herself rather than given something invented.
  return stem.length >= 3 ? stem : '';
}

/**
 * Settles on a username nobody else in the school has.
 *
 * `taken` holds what is already spoken for, in the lower-case form the
 * platform compares names in, and is added to as it goes, so two girls in the
 * same upload cannot be handed the same name.
 */
export function distinctUsername(stem: string, taken: Set<string>): string {
  if (stem === '') return '';

  if (!taken.has(stem)) {
    taken.add(stem);
    return stem;
  }

  // A number, and only as a last resort. A class where half the usernames end
  // in a digit is a class where the sheet gets read out wrong.
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${stem}${suffix}`;
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }

  return '';
}
