import { IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

/**
 * A grade a school teaches: "Grade 6", "الصف السادس", "Year 4".
 *
 * The name is whatever the school calls it, in whatever language, because it
 * is the word a teacher will look for in a menu.
 */
export class CreateGradeDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  name!: string;

  /** Where it sits in the list. Left out, it goes at the end. */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100000)
  orderIndex?: number;
}

/** A class inside a grade: 6A, 6B, 6C -- or "سادس أ". */
export class CreateSectionDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  name!: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100000)
  orderIndex?: number;
}

/**
 * Fixes a name or moves a row.
 *
 * Both fields are optional so the two can be changed apart; a request with
 * neither changes nothing and is answered as such.
 */
export class RenameDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  name?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100000)
  orderIndex?: number;
}
