import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  StreamableFile,
} from '@nestjs/common';
import { UserRole, UserStatus } from '@prisma/client';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CurrentUser as Actor } from '../auth/auth.types';
import { AdminService } from './admin.service';
import { SignInsService } from './sign-ins.service';
import { CreatedSchool, PlatformOverview, SchoolDetail } from './admin.types';
import { SignInReport, SignInTimes } from './sign-ins.types';
import { CreateSchoolDto, RenameSchoolDto } from './dto/school.dto';
import { SignInQueryDto } from './dto/sign-ins.dto';

/**
 * The platform operator's own endpoints.
 *
 * `PLATFORM_ADMIN` and nothing else. The role is declared on the class, so a
 * route added here later is closed to every school role by default rather
 * than by somebody remembering to say so.
 *
 * Nothing in this module is reachable by a teacher or a school administrator,
 * and nothing in the teacher modules becomes reachable by a platform
 * operator: those declare `@Roles(TEACHER, ADMIN)` and PLATFORM_ADMIN is
 * neither.
 *
 * Disabling a school does not close this door on it. The operator is the one
 * person who must still be able to see and reopen a school she has closed, so
 * none of these routes consult the school's status.
 */
@Roles(UserRole.PLATFORM_ADMIN)
@Controller('admin')
export class AdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly signIns: SignInsService,
  ) {}

  /** How big the platform is, and one row per school. Aggregates only. */
  @Get('overview')
  async overview(@CurrentUser() actor: Actor): Promise<PlatformOverview> {
    return this.admin.overview(actor);
  }

  /** One school, in the same shape as its row in the overview. */
  @Get('schools/:schoolId')
  async school(
    @CurrentUser() actor: Actor,
    @Param('schoolId', ParseUUIDPipe) schoolId: string,
  ): Promise<SchoolDetail> {
    return this.admin.school(actor, schoolId);
  }

  /**
   * Who has been signing in to this school, and who has not.
   *
   * Read-only: it counts sign-ins already recorded and sessions already
   * renewed, and writes nothing. The order of the two route declarations
   * matters — the spreadsheet's path ends in a word, so it has to be
   * declared before the path that reads a trailing segment as an id, or an
   * export would be looked up as somebody's account.
   */
  @Get('schools/:schoolId/sign-ins')
  async signInReport(
    @CurrentUser() actor: Actor,
    @Param('schoolId', ParseUUIDPipe) schoolId: string,
    @Query() query: SignInQueryDto,
  ): Promise<SignInReport> {
    return this.signIns.report(actor, schoolId, query.period, query.search, query.sort);
  }

  /** The same table as a spreadsheet, for a reader who wants it in hand. */
  @Get('schools/:schoolId/sign-ins/export')
  @Header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  @Header(
    'Content-Disposition',
    "attachment; filename=\"sign-ins.xlsx\"; filename*=UTF-8''%D8%B3%D8%AC%D9%84-%D8%A7%D9%84%D8%AF%D8%AE%D9%88%D9%84.xlsx",
  )
  async signInExport(
    @CurrentUser() actor: Actor,
    @Param('schoolId', ParseUUIDPipe) schoolId: string,
    @Query() query: SignInQueryDto,
  ): Promise<StreamableFile> {
    const file = await this.signIns.workbook(
      actor,
      schoolId,
      query.period,
      query.search,
      query.sort,
    );

    return new StreamableFile(file);
  }

  /** One person's sign-in times, opened from her name in the table. */
  @Get('schools/:schoolId/sign-ins/:userId')
  async signInTimes(
    @CurrentUser() actor: Actor,
    @Param('schoolId', ParseUUIDPipe) schoolId: string,
    @Param('userId', ParseUUIDPipe) userId: string,
  ): Promise<SignInTimes> {
    return this.signIns.times(actor, schoolId, userId);
  }

  /**
   * A school and its first administrator, in one step.
   *
   * The response carries a generated password, which is the one moment in the
   * whole API where a plaintext credential crosses the wire outward. It exists
   * because somebody has to be able to sign in first, and it is never
   * retrievable again — only its hash is kept.
   */
  @Post('schools')
  async createSchool(
    @CurrentUser() actor: Actor,
    @Body() dto: CreateSchoolDto,
  ): Promise<CreatedSchool> {
    return this.admin.createSchool(actor, dto);
  }

  @Patch('schools/:schoolId')
  async renameSchool(
    @CurrentUser() actor: Actor,
    @Param('schoolId', ParseUUIDPipe) schoolId: string,
    @Body() dto: RenameSchoolDto,
  ): Promise<SchoolDetail> {
    return this.admin.renameSchool(actor, schoolId, dto.name);
  }

  /**
   * Closing and reopening a school.
   *
   * Two routes rather than one with a body, because these are the two things
   * an operator means to do and each is worth confirming on its own.
   */
  @Post('schools/:schoolId/disable')
  async disableSchool(
    @CurrentUser() actor: Actor,
    @Param('schoolId', ParseUUIDPipe) schoolId: string,
  ): Promise<SchoolDetail> {
    return this.admin.setSchoolStatus(actor, schoolId, UserStatus.DISABLED);
  }

  @Post('schools/:schoolId/enable')
  async enableSchool(
    @CurrentUser() actor: Actor,
    @Param('schoolId', ParseUUIDPipe) schoolId: string,
  ): Promise<SchoolDetail> {
    return this.admin.setSchoolStatus(actor, schoolId, UserStatus.ACTIVE);
  }
}
