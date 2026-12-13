import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CurrentUser as Actor } from '../auth/auth.types';
import { GradesService } from './grades.service';
import { CreateGradeDto, CreateSectionDto, RenameDto } from './dto/grade.dto';

/**
 * The grades a school teaches, and the classes inside them.
 *
 * All of it is staff-only. A girl is never shown the list: she is in one
 * grade and one class, and the platform already knows which.
 */
@Controller('grades')
export class GradesController {
  constructor(private readonly grades: GradesService) {}

  @Roles(UserRole.TEACHER, UserRole.ADMIN)
  @Get()
  async list(@CurrentUser() actor: Actor) {
    return this.grades.list(actor);
  }

  @Roles(UserRole.TEACHER, UserRole.ADMIN)
  @Post()
  async createGrade(@CurrentUser() actor: Actor, @Body() dto: CreateGradeDto) {
    return this.grades.createGrade(actor, dto);
  }

  @Roles(UserRole.TEACHER, UserRole.ADMIN)
  @Patch(':id')
  async renameGrade(
    @CurrentUser() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RenameDto,
  ) {
    return this.grades.rename(actor, 'grade', id, dto);
  }

  @Roles(UserRole.TEACHER, UserRole.ADMIN)
  @Post(':id/sections')
  async createSection(
    @CurrentUser() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateSectionDto,
  ) {
    return this.grades.createSection(actor, id, dto);
  }

  /**
   * Renaming a class.
   *
   * Nested under `sections/` rather than under its grade, because a class id
   * is enough to find it and asking the caller for the grade as well invites
   * a mismatched pair.
   */
  @Roles(UserRole.TEACHER, UserRole.ADMIN)
  @Patch('sections/:sectionId')
  async renameSection(
    @CurrentUser() actor: Actor,
    @Param('sectionId', ParseUUIDPipe) sectionId: string,
    @Body() dto: RenameDto,
  ) {
    return this.grades.rename(actor, 'section', sectionId, dto);
  }
}
