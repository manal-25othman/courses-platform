import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { MAX_ROWS } from '../roster';

/** The grade the whole upload belongs to, sent alongside the file. */
export class PreviewImportDto {
  @IsUUID()
  gradeLevelId!: string;
}

/**
 * One girl, as the teacher confirmed her.
 *
 * She can correct a name or a sign-in name on the review screen before she
 * confirms, so these arrive as text rather than as a reference to what the
 * preview said. Everything in them is checked again in the service.
 */
export class ImportRowDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  fullName!: string;

  /** Her class inside the grade. Blank where the school has only one. */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  className?: string;

  @IsString()
  @MinLength(3)
  @MaxLength(50)
  @Matches(/^[a-zA-Z0-9._-]+$/, {
    message: 'A sign-in name may contain only letters, numbers, dots, dashes and underscores.',
  })
  username!: string;
}

export class CommitImportDto {
  @IsUUID()
  gradeLevelId!: string;

  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(MAX_ROWS)
  @ValidateNested({ each: true })
  @Type(() => ImportRowDto)
  rows!: ImportRowDto[];
}

/**
 * One account, as the commit handed it back, on its way into a sheet.
 *
 * The password comes back in because it is nowhere else: it was shown once and
 * stored only as a hash. The alternative -- keeping it on the server so the
 * download can fetch it later -- is a table of readable passwords, which is
 * the thing the hashing is for.
 */
export class AccountRowDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  fullName!: string;

  @IsString()
  @MaxLength(60)
  className!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  username!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  password!: string;
}

export class AccountSheetDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(MAX_ROWS)
  @ValidateNested({ each: true })
  @Type(() => AccountRowDto)
  accounts!: AccountRowDto[];
}
