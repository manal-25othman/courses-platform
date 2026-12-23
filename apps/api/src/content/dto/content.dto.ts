import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { ContentStatus } from '@prisma/client';

export class CreateUnitDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  title!: string;

  /** e.g. "Welcome" or "Grammar Review", to mark material that is not a themed unit. */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  kind?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;
}

export class UpdateUnitDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  kind?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  orderIndex?: number;
}

export class CreateSectionDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  typeKey!: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20000)
  body?: string;
}

export class UpdateSectionDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20000)
  body?: string;

  /**
   * Worked examples, one per entry.
   *
   * Kept apart from the explanation because a grammar page reads as a rule
   * followed by examples of it, and the two are shown differently.
   */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @MaxLength(500, { each: true })
  @ArrayMaxSize(20)
  examples?: string[];

  /**
   * A video explanation, as an address.
   *
   * Only an address is accepted, and only from a host the settings store
   * allows; the player is built from its parts in the API. An empty string
   * clears it.
   */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  videoUrl?: string;

  /** Cleared by a teacher once she has confirmed what the note asks about. */
  @IsOptional()
  @IsBoolean()
  needsReview?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  orderIndex?: number;
}

/** A picture the teacher uploads for a section. */
export class UploadImageDto {
  /** The file itself, base64, as the browser read it. */
  @IsString()
  @IsNotEmpty()
  data!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  mimeType!: string;

  /** What the picture shows, for a student using a screen reader. */
  @IsOptional()
  @IsString()
  @MaxLength(300)
  altText?: string;
}

export class CreateVocabularyDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  wordEn!: string;

  /** The Arabic meaning. Present for every word in the supplied material. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  meaningAr?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  partOfSpeech?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  exampleSentence?: string;
}

export class UpdateVocabularyDto extends CreateVocabularyDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  declare wordEn: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  orderIndex?: number;
}

/** Moves content between draft and published (SRS 37.7). */
export class SetStatusDto {
  @IsEnum(ContentStatus)
  status!: ContentStatus;
}

export class ReorderDto {
  @IsInt()
  @Min(0)
  @Type(() => Number)
  orderIndex!: number;
}

export class ListContentQuery {
  /** Students only ever see published content; the teacher can see drafts. */
  @IsOptional()
  @IsBoolean()
  @Type(() => Boolean)
  includeDrafts?: boolean;
}

/**
 * What a teacher may change about a unit's test.
 *
 * Both fields are optional and mean different things when absent and when
 * null: absent leaves the rule alone, null clears it — no limit at all for
 * the attempts, no opening running for the moment.
 */
export class UpdateAssessmentRulesDto {
  /**
   * Tries allowed, or null for no limit.
   *
   * A hundred at the teacher's request (teacher, 2026-12-23). The ceiling is
   * only there so a slip of the keyboard cannot set a number that means
   * nothing — a girl who has sat one test a hundred times has a problem no
   * limit is going to solve — and anything beyond a number she would actually
   * count is better said by leaving the field empty, which means no limit at
   * all rather than a very large one.
   */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(1)
  @Max(100)
  maxAttempts?: number | null;

  /**
   * When a temporary opening ends, as an ISO moment, or null to end it now.
   *
   * It is checked against the clock in the service rather than here, because
   * "in the future" is a fact about when the request arrives, and a message
   * about a time that has already passed is worth more than a rejected field.
   */
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsISO8601()
  attemptsOpenUntil?: string | null;

  /**
   * Whether the test has to be passed to finish the unit.
   *
   * No null here, unlike the two above: a limit can be absent, but a test
   * either stands between her and the next unit or it does not. Leaving the
   * field out keeps whatever the unit already says.
   */
  @IsOptional()
  @IsBoolean()
  required?: boolean;
}
