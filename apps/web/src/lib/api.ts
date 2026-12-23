/**
 * Talks to the API.
 *
 * The website holds no rules of its own: it asks the API and shows what comes
 * back. Tokens travel in httpOnly cookies, which this file never reads —
 * `credentials: 'include'` lets the browser attach them (ARCHITECTURE 8.2).
 */
const BASE = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001/api/v1';

/**
 * Turns an API-relative path into one the browser can fetch.
 *
 * A picture's address is stored as this API's own route for it, so a page
 * needs the API's base to load it. Anything already absolute — a picture a
 * teacher linked to rather than uploaded — is left alone.
 */
export function apiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  return BASE.replace(/\/api\/v1$/, '') + path;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** Turns the API's error shape into one readable sentence. */
function readError(body: unknown, status: number): string {
  if (body && typeof body === 'object' && 'message' in body) {
    const message = (body as { message: unknown }).message;
    if (Array.isArray(message)) return message.join(' ');
    if (typeof message === 'string') return message;
  }
  return `Something went wrong (${status}).`;
}

/**
 * One shared renewal attempt.
 *
 * Several requests can fail at the same moment when the short-lived access
 * token expires. Without this they would each try to renew, and because
 * renewing consumes the refresh token, the later ones would look like a stolen
 * token being replayed and end the session. Sharing one attempt avoids that.
 */
let renewal: Promise<boolean> | null = null;

async function renewSession(): Promise<boolean> {
  renewal ??= (async () => {
    try {
      const response = await fetch(`${BASE}/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      return response.ok;
    } catch {
      return false;
    } finally {
      // Cleared on the next tick so requests failing together share this one.
      setTimeout(() => {
        renewal = null;
      }, 0);
    }
  })();

  return renewal;
}

/** Endpoints that must never trigger a renewal attempt. */
const NO_RENEW = ['/auth/login', '/auth/refresh', '/auth/logout'];

async function request<T>(path: string, init: RequestInit = {}, allowRenew = true): Promise<T> {
  // A file goes up as FormData, and the browser writes that request's own
  // Content-Type -- including the boundary marker that says where each part
  // begins. Naming the type here would overwrite it with one that has no
  // boundary, and the upload arrives as something the server cannot take
  // apart.
  const sendingAFile = init.body instanceof FormData;

  const response = await fetch(`${BASE}${path}`, {
    ...init,
    credentials: 'include',
    headers: {
      ...(sendingAFile ? {} : { 'Content-Type': 'application/json' }),
      ...(init.headers ?? {}),
    },
  });

  // The access token is short-lived on purpose. When it expires, renew quietly
  // and repeat the request, so the user is not thrown out mid-task.
  if (response.status === 401 && allowRenew && !NO_RENEW.some((p) => path.startsWith(p))) {
    if (await renewSession()) {
      return request<T>(path, init, false);
    }
  }

  if (response.status === 204) return undefined as T;

  const body = await response.json().catch(() => null);

  if (!response.ok) throw new ApiError(readError(body, response.status), response.status);

  return body as T;
}

/**
 * Sends a file.
 *
 * The Content-Type is left off deliberately. The browser writes it itself for
 * a FormData body, with the boundary marker the server needs to find where
 * each part begins; setting it by hand omits the boundary and the upload
 * arrives unreadable.
 */
async function upload<T>(path: string, form: FormData): Promise<T> {
  return request<T>(path, { method: 'POST', body: form });
}

/**
 * Asks for a file and hands it to the browser to save.
 *
 * Fetched rather than linked, because the request needs the session cookie and
 * the server names the file in a header. A plain link would work for the
 * template and not for the sheet of accounts, which is a POST carrying the
 * passwords, so both go through here and behave the same way.
 */
async function download(path: string, body: unknown, fallbackName: string): Promise<void> {
  const response = await fetch(`${BASE}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'include',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (!response.ok) {
    const failed = await response.json().catch(() => null);
    throw new ApiError(readError(failed, response.status), response.status);
  }

  const blob = await response.blob();
  const address = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = address;
  link.download = nameFromHeader(response.headers.get('Content-Disposition'), fallbackName);
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Released on the next tick: revoking it immediately races the click.
  setTimeout(() => URL.revokeObjectURL(address), 0);
}

/** The filename the server chose, where it gave one. */
function nameFromHeader(header: string | null, fallback: string): string {
  if (!header) return fallback;
  // The RFC 5987 form first, which is the one that can carry Arabic.
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header)?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded);
    } catch {
      // A malformed header is not worth failing a download over.
    }
  }
  return /filename="([^"]+)"/i.exec(header)?.[1] ?? fallback;
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: 'POST', body: body ? JSON.stringify(body) : undefined }),
  patch: <T>(path: string, body: unknown) =>
    request<T>(path, { method: 'PATCH', body: JSON.stringify(body) }),
  del: <T>(path: string) => request<T>(path, { method: 'DELETE' }),
  upload,
  download,
};

/**
 * Who somebody is.
 *
 * PLATFORM_ADMIN operates the platform and belongs to no school. ADMIN is a
 * school's own administrator and belongs to exactly one. The two are separate
 * on purpose — see the note on the enum in the Prisma schema.
 */
export type Role = 'PLATFORM_ADMIN' | 'ADMIN' | 'TEACHER' | 'STUDENT';

export interface Me {
  id: string;
  username: string;
  role: Role;
  schoolId: string | null;
  displayName: string;
  mustChangePassword: boolean;
}

export interface Student {
  id: string;
  fullName: string;
  username: string;
  email: string | null;
  status: 'ACTIVE' | 'DISABLED';
  isDeleted: boolean;
  mustChangePassword: boolean;
  lastLoginAt: string | null;
  createdAt: string;
}

export type ContentStatus = 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';

export interface SectionType {
  key: string;
  displayName: string;
  description: string | null;
  isVocabulary: boolean;
  isPaperBased: boolean;
  /** Which part of progress this kind counts towards: "vocabulary", "grammar", or none. */
  progressComponent?: string | null;
  orderIndex: number;
}

export interface UnitSummary {
  id: string;
  title: string;
  kind: string | null;
  description: string | null;
  orderIndex: number;
  status: ContentStatus;
  _count: { sections: number; vocabularyItems: number };
}

export interface Section {
  id: string;
  typeKey: string;
  title: string | null;
  body: string | null;
  examples?: string[];
  orderIndex: number;
  status: ContentStatus;
  type: SectionType;
  media: { id: string; url: string; altText: string | null }[];
  /** The address the teacher typed, as she typed it. */
  videoUrl?: string | null;
  needsReview?: boolean;
  reviewNotes?: string | null;
}

export interface VocabularyItem {
  id: string;
  wordEn: string;
  meaningAr: string | null;
  partOfSpeech: string | null;
  exampleSentence: string | null;
  orderIndex: number;
  status: ContentStatus;
  /** Pictures and the teacher's own recording of the word. */
  media?: MediaFile[];
  needsReview?: boolean;
  reviewNotes?: string | null;
}

export interface UnitDetail extends Omit<UnitSummary, '_count'> {
  sections: Section[];
  vocabularyItems: VocabularyItem[];
}

// --- The platform, as its operator sees it ---------------------------------

/** How big the platform is. Aggregates, from `platform_totals()`. */
export interface PlatformTotals {
  schools: number;
  schoolsActive: number;
  schoolsDisabled: number;
  teachers: number;
  students: number;
  schoolAdmins: number;
  platformAdmins: number;
}

/** Something about a school an operator may want to act on. */
export type SchoolNeed = 'no_teacher' | 'no_students' | 'no_course' | 'marked_disabled';

/** One school, counted. Carries nothing about any individual person. */
export interface SchoolOverview {
  id: string;
  name: string;
  status: 'ACTIVE' | 'DISABLED';
  createdAt: string;
  teachers: number;
  students: number;
  schoolAdmins: number;
  courses: number;
  needs: SchoolNeed[];
}

export interface PlatformOverview {
  totals: PlatformTotals;
  schools: SchoolOverview[];
}

/**
 * One school, opened.
 *
 * `signInAllowed` is said outright rather than left to be worked out from the
 * status, so a screen never has to guess what closing a school actually does.
 */
export interface SchoolDetail extends SchoolOverview {
  signInAllowed: boolean;
}

/** How far back the sign-in table looks. The figures above it never move. */
export type SignInPeriod = 'today' | '7d' | '30d' | 'all';

/** Which column the sign-in table is ordered by. */
export type SignInSort = 'name' | 'signIns' | 'failed' | 'activeDays' | 'lastSeen';

export interface SignInRow {
  userId: string;
  name: string;
  username: string;
  kind: 'STUDENT' | 'TEACHER';
  grade: string | null;
  /** Times she entered her username and password. Not times she opened it. */
  signIns: number;
  failedAttempts: number;
  activeDays: number;
  lastSeenAt: string | null;
  activeNow: boolean;
  neverSignedIn: boolean;
}

export interface SignInReport {
  schoolId: string;
  schoolName: string;
  period: SignInPeriod;
  since: string | null;
  summary: {
    activeNow: number;
    signedInToday: number;
    neverSignedIn: number;
    people: number;
    readAt: string;
  };
  rows: SignInRow[];
}

export interface SignInTimes {
  userId: string;
  name: string;
  username: string;
  signedInAt: string[];
  failures: { at: string; reason: string | null }[];
  truncated: boolean;
}

/**
 * A school that has just been made, with the way in.
 *
 * The password is here exactly once — it is not stored in a readable form and
 * no later request can return it. Whoever creates the school has to pass it on
 * before leaving the screen.
 */
export interface CreatedSchool {
  school: SchoolDetail;
  firstAdmin: {
    username: string;
    email: string;
    displayName: string;
    temporaryPassword: string;
  };
}

/** The course this school teaches. Its title is data, never a constant. */
export interface Course {
  id: string;
  title: string;
  description: string | null;
  status: ContentStatus;
}

/** What one unit holds, counted for the Curriculum screen. */
export interface UnitContents {
  id: string;
  title: string;
  kind: string | null;
  orderIndex: number;
  status: ContentStatus;
  /** False for material that is offered but does not count towards the course. */
  countsTowardCompletion: boolean;
  vocabulary: { total: number; published: number; missingMeaning: number };
  grammar: { sections: number; published: number; withContent: number };
  /** `asked` is what a student can actually meet: published and not flagged. */
  activity: { total: number; published: number; asked: number };
  assessment: { total: number; published: number; asked: number };
  /**
   * Where the unit test draws from. A unit with no test questions of its own
   * falls back to its practice questions, so a count of zero above does not
   * mean there is no test.
   */
  testPool: { source: 'assessment' | 'activity'; available: number };
  sectionsNeedingReview: number;
  questionsNeedingReview: number;
}

export interface CurriculumOverview {
  course: Course;
  units: UnitContents[];
}

/** One kind of content in a unit: how much is out, ready, or held back. */
export interface ReviewTally {
  published: number;
  /** Drafts nothing is wrong with: publishing the unit would release them. */
  ready: number;
  /** Items the import could not be sure of. Never released by the unit. */
  held: number;
}

/** What publishing a unit would do, read before it is done. */
export interface UnitReview {
  unitId: string;
  unitStatus: ContentStatus;
  /** Whether the signed-in person may press the button at all. */
  canPublish: boolean;
  words: ReviewTally;
  sections: ReviewTally;
  activity: ReviewTally;
  assessment: ReviewTally;
}

/**
 * One question as a student would be shown it.
 *
 * Built by the server's preview route, which strips the answer key before it
 * leaves. There is no field here to hold an answer, on purpose.
 */
export interface PresentedQuestion {
  id: string;
  typeKey: string;
  prompt: string;
  payload: Record<string, unknown>;
  points: number;
}

/** The rules that will govern a unit's test. Read-only. */
export interface AssessmentRules {
  passingScore: number;
  /** What a girl meets right now: null while the test is open, or no limit. */
  maxAttempts: number | null;
  /** The teacher's standing rule, which an opening suspends but does not change. */
  savedMaxAttempts: number | null;
  /** When a temporary opening ends, or null when none is running. */
  attemptsOpenUntil: string | null;
  questionCount: number | null;
  resultPolicy: string;
  /** Whether the test has to be passed before the next unit opens. */
  required: boolean;
}

/**
 * Whether a unit's grammar questions are enough for Grammar Adventure.
 *
 * Counted by the game rather than by the CMS, so `usable` is the number of
 * challenges a round would actually be built from -- not the number of grammar
 * questions the unit holds.
 */
export interface GameReadiness {
  usable: number;
  minimum: number;
  ready: boolean;
  unitPublished: boolean;
  gameActive: boolean;
}

/** Where a signed-in user belongs, by role. */
// --- The school office (Phase: School Admin) -------------------------------

/**
 * One teacher, as her school's administrator sees her.
 *
 * `students` is how many children are in her care — the fact an administrator
 * acts on, and the one that decides whether she can be removed yet.
 */
export interface Teacher {
  id: string;
  displayName: string;
  username: string;
  email: string | null;
  title: string | null;
  status: 'ACTIVE' | 'DISABLED';
  isDeleted: boolean;
  mustChangePassword: boolean;
  lastLoginAt: string | null;
  createdAt: string;
  students: number;
}

/** A teacher who has just been added, with the way in. Shown once. */
export interface CreatedTeacher {
  teacher: Teacher;
  temporaryPassword: string;
}

/** A student, named only as far as an assignment decision needs. */
export interface AssignableStudent {
  id: string;
  fullName: string;
  username: string;
  assignedTeacherId: string | null;
}

/** The school, for the person who runs it. Counts and the gaps she can close. */
export interface SchoolSummary {
  schoolName: string;
  teachers: number;
  teachersSignedIn: number;
  students: number;
  studentsUnassigned: number;
  teachersWithoutStudents: number;
}

export function homeFor(user: Me): string {
  if (user.mustChangePassword) return '/change-password';
  // The platform operator has her own place and none of the teacher screens
  // would work for her: they resolve a school, and she has none.
  if (user.role === 'PLATFORM_ADMIN') return '/admin';
  // The school administrator runs a school rather than teaching a class, so
  // the teacher's dashboard — "this class", "worth a look today" — is the
  // wrong first screen for her. Hers is the school office.
  if (user.role === 'ADMIN') return '/school';
  // A teacher lands on her dashboard; the student list is one of the places
  // she goes from it, not the first thing she is shown.
  return user.role === 'STUDENT' ? '/home' : '/dashboard';
}

// --- Questions (Phase 4 engine, edited here in Phase 5) --------------------

export interface QuestionType {
  key: string;
  displayName: string;
  description: string | null;
  supportsOptionShuffle: boolean;
  isTyped: boolean;
  needsMedia: boolean;
  presentInSource: boolean;
  isActive: boolean;
  orderIndex: number;
}

export type QuestionPurpose = 'ACTIVITY' | 'ASSESSMENT';

export interface MediaFile {
  id: string;
  url: string;
  mimeType?: string;
  altText: string | null;
}

/** A question as the teacher sees it: answer key included. */
export interface Question {
  id: string;
  unitId: string;
  sectionId: string | null;
  typeKey: string;
  prompt: string;
  payload: Record<string, unknown>;
  answerKey: Record<string, unknown>;
  points: number;
  purpose: QuestionPurpose;
  orderIndex: number;
  needsReview: boolean;
  reviewNotes: string | null;
  sourceRef: string | null;
  status: ContentStatus;
  type?: QuestionType;
  media?: MediaFile[];
  section?: { id: string; title: string | null } | null;
}

export interface ReviewSummary {
  total: number;
  needingReview: number;
  published: number;
  readyToPublish: number;
  assessmentTotal: number;
  assessmentPublished: number;
}

export interface Choice {
  id: string;
  text: string;
}

/** The options a choice-style question offers, if it has any. */
export function choicesOf(question: Question): Choice[] {
  const options = question.payload?.options;
  if (!Array.isArray(options)) return [];
  return options
    .filter((o): o is Choice => Boolean(o) && typeof o === 'object' && 'id' in o && 'text' in o)
    .map((o) => ({ id: String(o.id), text: String(o.text) }));
}

/** Which choice is marked correct, or null where the kind works differently. */
export function correctChoiceId(question: Question): string | null {
  const key = question.answerKey?.correctOptionId;
  return typeof key === 'string' ? key : null;
}

/** One row of a matching question, as a teacher writes it. */
export interface Pair {
  id: string;
  left: string;
  right: string;
}

function itemList(value: unknown): { id: string; text: string }[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((i): i is { id: string; text: string } =>
      Boolean(i) && typeof i === 'object' && 'id' in i && 'text' in i)
    .map((i) => ({ id: String(i.id), text: String(i.text) }));
}

/**
 * A matching question read back as pairs.
 *
 * Stored as two columns plus a map between them, because that is what the
 * engine shuffles and marks. A teacher thinks in pairs, so the form works in
 * pairs and this is the join between the two.
 */
export function pairsOf(question: Question): Pair[] {
  const left = itemList(question.payload?.left);
  const right = itemList(question.payload?.right);
  const map = (question.answerKey?.pairs ?? {}) as Record<string, string>;
  const rightById = new Map(right.map((r) => [r.id, r.text]));

  return left.map((l) => ({ id: l.id, left: l.text, right: rightById.get(map[l.id]) ?? '' }));
}

/** A word-ordering question read back as the sentence it makes. */
export function sentenceOf(question: Question): string {
  const tokens = itemList(question.payload?.tokens);
  const order = Array.isArray(question.answerKey?.order)
    ? (question.answerKey.order as string[])
    : tokens.map((t) => t.id);
  const byId = new Map(tokens.map((t) => [t.id, t.text]));

  return order.map((id) => byId.get(id) ?? '').join(' ').trim();
}

// --- Learning (student) ----------------------------------------------------

export interface ComponentProgress {
  total: number;
  done: number;
  percent: number;
  /** Nothing here yet, so this part cannot be finished. */
  empty: boolean;
}

/** How the unit's assessment stands for one student. */
export interface AssessmentState {
  questionCount: number;
  passMarkPercent: number;
  maxAttempts: number | null;
  /** Her teacher's standing rule, which an opening suspends. */
  savedMaxAttempts: number | null;
  /** When her teacher's opening ends, or null when none is running. */
  attemptsOpenUntil: string | null;
  attemptsUsed: number;
  attemptsLeft: number | null;
  bestScorePercent: number | null;
  passed: boolean;
  canStart: boolean;
  blockedBecause:
    | 'no_questions'
    | 'no_attempts_left'
    | 'already_passed'
    | 'vocabulary_incomplete'
    | 'grammar_incomplete'
    | null;
}

export interface UnitProgress {
  unitId: string;
  vocabulary: ComponentProgress;
  grammar: ComponentProgress;
  activity: ComponentProgress;
  assessment: ComponentProgress;
  /** Whether grammar is open to her yet, and if not, why not. */
  grammarLock: SectionLock;
  bestScorePercent: number | null;
  attemptsTaken: number;
  assessmentState: AssessmentState;
  /** False where the teacher has said the test does not decide the unit. */
  assessmentRequired: boolean;
  /** False for Welcome and Grammar Review, which are not part of the course. */
  countsTowardCompletion: boolean;
  overallPercent: number;
  notCounted: string[];
  /** Parts the teacher has not added yet, which hold the unit below 100%. */
  missingContent: string[];
  isComplete: boolean;
}

/** Whether a unit is open to her yet, and what she finishes to reach it. */
export interface UnitLock {
  locked: boolean;
  afterUnitId: string | null;
  afterUnitTitle: string | null;
}

export interface LearnUnitSummary {
  id: string;
  title: string;
  description: string | null;
  orderIndex: number;
  /** The units open one after another: Unit 2 waits for Unit 1. */
  lock: UnitLock;
  progress: UnitProgress;
}

export interface LearnSection {
  id: string;
  typeKey: string;
  title: string | null;
  body: string | null;
  examples: string[];
  orderIndex: number;
  type: SectionType & { progressComponent: string | null };
  media: { id: string; url: string; altText: string | null }[];
  /**
   * A player the API built from the stored address, or nothing.
   *
   * Never markup, and never the teacher's own text — only an address this
   * side puts in an iframe.
   */
  video: { embedUrl: string; provider: string } | null;
  viewed: boolean;
}

export interface LearnWord {
  id: string;
  wordEn: string;
  meaningAr: string | null;
  partOfSpeech: string | null;
  exampleSentence: string | null;
  orderIndex: number;
  /** A recording the teacher made, for a browser with no working voice. */
  teacherAudioUrl: string | null;
  /** A picture the teacher attached to this word. */
  pictureUrl: string | null;
  seen: boolean;
  audioPlayed: boolean;
  /** She has answered the check on this word correctly. */
  checked: boolean;
  learned: boolean;
  /** Read and heard, but not yet checked: the check is waiting for her. */
  checkReady: boolean;
  checkAttempts: number;
}

/** The check on one word, or the reason there cannot be one. */
export type VocabularyCheck =
  | {
      available: true;
      itemId: string;
      wordEn: string;
      options: { id: string; text: string }[];
    }
  | { available: false; itemId: string; wordEn: string; reason: string };

/**
 * One word's state, as the API reports it after she acts on that word.
 *
 * The same fields the unit carries for every word, for the one that changed:
 * enough to redraw her card without asking for the unit again.
 */
export interface WordState {
  id: string;
  seen: boolean;
  audioPlayed: boolean;
  checked: boolean;
  learned: boolean;
  checkReady: boolean;
  checkAttempts: number;
}

/**
 * What came back from a tap on a word.
 *
 * Her screen used to answer every tap by reloading the whole unit and its
 * progress — three requests, the heaviest of them fetching all the words,
 * their pictures and their recordings, to show that one word had changed. The
 * API now says what changed, so the screen patches what it already has.
 */
export interface WordChanged {
  word: WordState;
  progress: UnitProgress;
}

/**
 * What came back from reading a grammar lesson.
 *
 * Same reasoning as a word: the screen asked for the unit's progress straight
 * after recording this, so the API says it in the one answer.
 */
export interface SectionChanged {
  section: { id: string; viewed: boolean };
  progress: UnitProgress;
}

export interface CheckAnswerResult {
  correct: boolean;
  learned: boolean;
  attempts: number;
  /**
   * Absent only in the minutes of a deploy, when a screen from the new build
   * can reach an API still running the old one. The screen falls back to
   * asking, as it always did, rather than showing her a stale card.
   */
  word?: WordState;
  progress?: UnitProgress;
}

export interface LearnUnit {
  id: string;
  title: string;
  description: string | null;
  sections: LearnSection[];
  vocabulary: LearnWord[];
  activity: { questionCount: number };
  assessment: AssessmentState;
}

export interface AttemptQuestion {
  answerId: string;
  typeKey: string;
  prompt: string;
  payload: Record<string, unknown>;
  points: number;
  /** Pictures frozen with the question, part of what she was asked. */
  media?: MediaFile[];
  response: unknown;
  isCorrect?: boolean | null;
  pointsAwarded?: number | null;
  expected?: Record<string, unknown>;
}

export interface Attempt {
  id: string;
  unitId: string;
  purpose: QuestionPurpose;
  status: 'IN_PROGRESS' | 'SUBMITTED';
  startedAt: string;
  submittedAt?: string | null;
  correctCount?: number | null;
  incorrectCount?: number | null;
  pointsAwarded?: number | null;
  pointsAvailable?: number | null;
  scorePercent?: number | null;
  /** The mark she had to reach, frozen with the score. Null for practice. */
  passMarkPercent?: number | null;
  passed?: boolean | null;
  questions: AttemptQuestion[];
}

/** One of her finished tries, as listed on the activity tab. */
export interface AttemptSummary {
  id: string;
  purpose?: QuestionPurpose;
  submittedAt: string | null;
  correctCount: number | null;
  incorrectCount: number | null;
  pointsAwarded: number | null;
  pointsAvailable: number | null;
  scorePercent: number | null;
  passMarkPercent?: number | null;
  passed?: boolean | null;
}

// --- Feedback between a teacher and a student ------------------------------

/**
 * Everything waiting for whoever asked, across all their conversations.
 *
 * `threads` is empty for a student, who has only one.
 */
export interface Inbox {
  unread: number;
  threads: { studentId: string; name: string; unread: number }[];
}

export interface Message {
  id: string;
  body: string;
  createdAt: string;
  readAt: string | null;
  fromMe: boolean;
  senderName: string;
  senderRole: Role;
}

// --- The teacher's view of how her class is doing --------------------------

/** Whether a section is open to her yet, and if not, why not. */
export interface SectionLock {
  locked: boolean;
  reason: 'vocabulary_incomplete' | 'grammar_incomplete' | null;
}

export interface StudentUnitProgress extends UnitProgress {
  title: string;
}

export interface ClassRow {
  studentId: string;
  fullName: string;
  username: string;
  /** Averaged over the units that count towards the course, and no others. */
  overallPercent: number;
  unitsComplete: number;
  unitsCounted: number;
  lastActivityAt: string | null;
  unreadFromStudent: number;
  units: StudentUnitProgress[];
}

export interface ClassOverview {
  units: { id: string; title: string; countsTowardCompletion: boolean }[];
  students: ClassRow[];
}

export interface StudentWordProgress {
  id: string;
  wordEn: string;
  meaningAr: string | null;
  seen: boolean;
  audioPlayed: boolean;
  checked: boolean;
  learned: boolean;
  checkAttempts: number;
}

export interface StudentDetail {
  /** The same course figure the class list shows, from the same server rule. */
  overallPercent: number;
  unitsComplete: number;
  unitsCounted: number;
  studentId: string;
  fullName: string;
  username: string;
  lastLoginAt: string | null;
  lastActivityAt: string | null;
  units: {
    unitId: string;
    title: string;
    progress: UnitProgress;
    attempts: AttemptSummary[];
    words: StudentWordProgress[];
  }[];
}

/** A teacher's own details, as she edits them. */
export interface TeacherProfile {
  displayName: string;
  title: string | null;
  whatsappPhone: string | null;
}

/** Her own teacher, and how to reach her. Null when she has none assigned. */
export interface MyTeacher {
  displayName: string;
  title: string | null;
  /** The address that opens WhatsApp, or null where no number is set. */
  whatsappUrl: string | null;
}

/** One finished paper as the teacher reads it, question by question. */
export interface TeacherAttemptDetail {
  id: string;
  purpose: QuestionPurpose;
  unit: { id: string; title: string };
  student: { id: string; fullName: string };
  submittedAt: string | null;
  correctCount: number | null;
  incorrectCount: number | null;
  pointsAwarded: number | null;
  pointsAvailable: number | null;
  scorePercent: number | null;
  passMarkPercent: number | null;
  passed: boolean | null;
  questions: (AttemptQuestion & { orderIndex: number })[];
}

/** How long ago something happened, in words a person would use. */
export function timeAgo(iso: string | null): string {
  if (!iso) return 'never';

  const then = new Date(iso).getTime();
  const minutes = Math.floor((Date.now() - then) / 60000);

  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;

  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} day${days === 1 ? '' : 's'} ago`;

  return new Date(iso).toLocaleDateString('en-GB');
}

/** A bonus review game, and whether this unit has enough content for it. */
export interface BonusGame {
  key: string;
  displayName: string;
  description: string | null;
  available: boolean;
  itemCount: number;
  minimumItems: number;
  /**
   * Which pool the game draws on, straight from its registry row. The screens
   * need it to say what a game is short of without asking "which game is this
   * again?" — a question that has to be answered afresh for every game added.
   */
  contentPool: string;
}

/** One round of a bonus game. Nothing about it is stored anywhere. */
export interface BonusGameRound {
  gameKey: string;
  unitId: string;
  pairs: { id: string; wordEn: string; meaningAr: string }[];
  questions: { wordEn: string; answer: string; options: string[] }[];
}

/**
 * Grammar Adventure: one journey through a unit's world.
 *
 * Nothing here holds an answer. A checkpoint carries the question as the
 * engine presented it; whether a way opens is decided on the server.
 */
export type CheckpointKind = 'path' | 'bridge' | 'gate' | 'signpost' | 'backpack' | 'final';

export interface AdventureCheckpoint {
  questionId: string;
  kind: CheckpointKind;
  /** The stored question kind, which decides how an answer is taken. */
  typeKey: string;
  prompt: string;
  payload: Record<string, unknown>;
  /** The teacher's own nudge. Shown only after a wrong turn. */
  hint: string | null;
}

export interface AdventureRound {
  gameKey: 'grammar_adventure';
  unitId: string;
  unitTitle: string;
  checkpoints: AdventureCheckpoint[];
}

export interface AdventureAnswer {
  questionId: string;
  correct: boolean;
  hint: string | null;
}

/** A grade a school teaches, with the classes inside it. */
export interface GradeLevel {
  id: string;
  name: string;
  orderIndex: number;
  status: 'ACTIVE' | 'DISABLED';
  students: number;
  sections: ClassSection[];
}

export interface ClassSection {
  id: string;
  name: string;
  orderIndex: number;
  status: 'ACTIVE' | 'DISABLED';
  students: number;
}

/** One row of the register she uploaded, as the API read it. */
export interface ImportRow {
  /** Her row number in her own file. */
  line: number;
  fullName: string;
  className: string;
  username: string;
  /** True when the sign-in name came from her file rather than from the name. */
  usernameFromFile: boolean;
  /** Why this row cannot be created. Empty means it can. */
  problems: string[];
  /** Worth her eye, but not in the way. */
  notes: string[];
  ready: boolean;
}

export interface ImportPreview {
  gradeName: string;
  rows: ImportRow[];
  /** Rows her file had that are not girls: a total, a spacer, a stray note. */
  skipped: number;
  ready: number;
  blocked: number;
  /** Classes her file names that this grade does not have yet. */
  newClasses: string[];
}

/**
 * One account, once.
 *
 * The password is here because it is nowhere else: it was generated, hashed
 * and forgotten, and this reply is the only time it exists in readable form.
 */
export interface CreatedAccount {
  fullName: string;
  className: string;
  username: string;
  password: string;
}
