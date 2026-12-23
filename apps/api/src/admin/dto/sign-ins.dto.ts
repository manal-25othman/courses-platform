import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { SignInPeriod, SignInSort } from '../sign-ins.types';

const PERIODS: SignInPeriod[] = ['today', '7d', '30d', 'all'];
const SORTS: SignInSort[] = ['name', 'signIns', 'failed', 'activeDays', 'lastSeen'];

/**
 * What the sign-in page is asking for.
 *
 * All three are optional and all three have a default, so the page works
 * before a reader has chosen anything. The period and the column are checked
 * against a list rather than passed through: both end up deciding part of a
 * query, and a list is what makes that safe to say out loud.
 */
export class SignInQueryDto {
  @IsOptional()
  @IsIn(PERIODS)
  period?: SignInPeriod;

  /**
   * A name or username to look for. Long enough for the longest full name the
   * register holds, and no longer — nothing is served by a search term the
   * size of a page.
   */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  search?: string;

  @IsOptional()
  @IsIn(SORTS)
  sort?: SignInSort;
}
