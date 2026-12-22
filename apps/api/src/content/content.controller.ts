import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { Response } from 'express';
import { UserRole } from '@prisma/client';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CurrentUser as Actor } from '../auth/auth.types';
import { ContentService } from './content.service';
import { GamesService } from '../learning/games.service';
import {
  CreateSectionDto,
  CreateUnitDto,
  CreateVocabularyDto,
  SetStatusDto,
  UpdateAssessmentRulesDto,
  UpdateSectionDto,
  UpdateUnitDto,
  UpdateVocabularyDto,
  UploadImageDto,
} from './dto/content.dto';

const TEACHER = [UserRole.TEACHER, UserRole.ADMIN];
const EVERYONE = [UserRole.TEACHER, UserRole.ADMIN, UserRole.STUDENT];

/**
 * The curriculum.
 *
 * Reading is open to students, but they only ever receive published content:
 * the service filters by status according to the caller's role, so draft
 * material a teacher is still preparing is never returned to a student.
 */
@Controller('content')
export class ContentController {
  constructor(
    private readonly content: ContentService,
    /** Borrowed, so the game reports its own readiness. */
    private readonly games: GamesService,
  ) {}

  /** The kinds of section this curriculum uses. */
  @Roles(...EVERYONE)
  @Get('section-types')
  async sectionTypes() {
    return this.content.listSectionTypes();
  }

  @Roles(...EVERYONE)
  @Get('units')
  async listUnits(@CurrentUser() actor: Actor, @Query('grade') grade?: string) {
    return this.content.listUnits(actor, grade);
  }

  /** The course this school works in. Its title is data, never a constant. */
  @Roles(...EVERYONE)
  @Get('course')
  async course(@CurrentUser() actor: Actor, @Query('grade') grade?: string) {
    return this.content.currentCourse(actor, grade);
  }

  /** The course and what each unit holds, for the teacher's Curriculum screen. */
  @Roles(...TEACHER)
  @Get('overview')
  async overview(@CurrentUser() actor: Actor, @Query('grade') grade?: string) {
    return this.content.curriculumOverview(actor, grade);
  }

  /** The pass mark and attempt limit that will govern this unit's test. */
  @Roles(...TEACHER)
  @Get('units/:id/assessment-rules')
  async assessmentRules(@CurrentUser() actor: Actor, @Param('id', ParseUUIDPipe) id: string) {
    return this.content.assessmentRules(actor, id);
  }

  /**
   * How many tries this unit's test allows, and opening it for a while.
   *
   * The teacher's own to set (teacher, 2026-12-22): a standing limit, and an
   * opening that suspends it until a moment she picks and then gives it back
   * without her having to remember.
   */
  @Roles(...TEACHER)
  @Patch('units/:id/assessment-rules')
  async setAssessmentRules(
    @CurrentUser() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: UpdateAssessmentRulesDto,
  ) {
    return this.content.setAssessmentRules(actor, id, body);
  }

  /**
   * Whether this unit's grammar questions are enough for Grammar Adventure.
   *
   * Teacher-only, and answered by the game itself rather than by this service,
   * so the number here is the number the game plays with.
   */
  @Roles(...TEACHER)
  @Get('units/:id/game-readiness')
  async gameReadiness(@CurrentUser() actor: Actor, @Param('id', ParseUUIDPipe) id: string) {
    return this.games.adventureReadiness(actor, id);
  }

  @Roles(...EVERYONE)
  @Get('units/:id')
  async getUnit(@CurrentUser() actor: Actor, @Param('id', ParseUUIDPipe) id: string) {
    return this.content.getUnit(actor, id);
  }

  @Roles(...TEACHER)
  @Post('units')
  async createUnit(
    @CurrentUser() actor: Actor,
    @Body() dto: CreateUnitDto,
    @Query('grade') grade?: string,
  ) {
    return this.content.createUnit(actor, dto, grade);
  }

  @Roles(...TEACHER)
  @Patch('units/:id')
  async updateUnit(
    @CurrentUser() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateUnitDto,
  ) {
    return this.content.updateUnit(actor, id, dto);
  }

  @Roles(...TEACHER)
  @Post('units/:id/status')
  @HttpCode(HttpStatus.OK)
  async setUnitStatus(
    @CurrentUser() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetStatusDto,
  ) {
    return this.content.setUnitStatus(actor, id, dto.status);
  }

  /** What publishing this unit would do: counts of ready, held-back and published items. */
  @Roles(...TEACHER)
  @Get('units/:id/review')
  async unitReview(@CurrentUser() actor: Actor, @Param('id', ParseUUIDPipe) id: string) {
    return this.content.unitReview(actor, id);
  }

  /** Approves a unit and everything inside it, after the teacher has reviewed it. */
  @Roles(...TEACHER)
  @Post('units/:id/publish')
  @HttpCode(HttpStatus.OK)
  async publishUnit(@CurrentUser() actor: Actor, @Param('id', ParseUUIDPipe) id: string) {
    return this.content.publishUnitTree(actor, id);
  }

  @Roles(...TEACHER)
  @Delete('units/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteUnit(@CurrentUser() actor: Actor, @Param('id', ParseUUIDPipe) id: string) {
    await this.content.deleteUnit(actor, id);
  }

  // --- Sections ------------------------------------------------------------

  @Roles(...TEACHER)
  @Post('units/:id/sections')
  async createSection(
    @CurrentUser() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateSectionDto,
  ) {
    return this.content.createSection(actor, id, dto);
  }

  @Roles(...TEACHER)
  @Patch('sections/:id')
  async updateSection(
    @CurrentUser() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSectionDto,
  ) {
    return this.content.updateSection(actor, id, dto);
  }

  @Roles(...TEACHER)
  @Post('sections/:id/status')
  @HttpCode(HttpStatus.OK)
  async setSectionStatus(
    @CurrentUser() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetStatusDto,
  ) {
    return this.content.setSectionStatus(actor, id, dto.status);
  }

  @Roles(...TEACHER)
  @Delete('sections/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteSection(@CurrentUser() actor: Actor, @Param('id', ParseUUIDPipe) id: string) {
    await this.content.deleteSection(actor, id);
  }

  // --- Pictures ------------------------------------------------------------

  @Roles(...TEACHER)
  @Post('sections/:id/images')
  async addSectionImage(
    @CurrentUser() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UploadImageDto,
  ) {
    return this.content.addSectionImage(actor, id, dto);
  }

  /** A picture that belongs to one question. */
  @Roles(...TEACHER)
  @Post('questions/:id/images')
  async addQuestionImage(
    @CurrentUser() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UploadImageDto,
  ) {
    return this.content.addQuestionImage(actor, id, dto);
  }

  /** A picture or a recording that belongs to one word. */
  @Roles(...TEACHER)
  @Post('vocabulary/:id/media')
  async addWordMedia(
    @CurrentUser() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UploadImageDto,
  ) {
    return this.content.addWordMedia(actor, id, dto);
  }

  /**
   * Serves a file.
   *
   * Students may fetch one too, which is how a grammar page shows its image
   * and how a word plays its recording — the service only returns files
   * hanging off something they are allowed to see. The headers are deliberate:
   * the browser is told exactly what the file is and never to guess, and to
   * display it rather than treat it as a page.
   *
   * `images/:id` is the address every file stored before Phase 6 carries, so
   * it keeps working; `media/:id` is what new ones use, because a recording is
   * not a picture.
   */
  @Roles(...EVERYONE)
  @Get(['media/:id', 'images/:id'])
  async getMedia(
    @CurrentUser() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Res() response: Response,
  ) {
    const file = await this.content.getMedia(actor, id);

    response.setHeader('Content-Type', file.mimeType);
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Disposition', 'inline');
    response.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    response.setHeader('Cache-Control', 'private, max-age=300');
    response.send(file.data);
  }

  @Roles(...TEACHER)
  @Delete(['media/:id', 'images/:id'])
  @HttpCode(HttpStatus.NO_CONTENT)
  async removeMedia(@CurrentUser() actor: Actor, @Param('id', ParseUUIDPipe) id: string) {
    await this.content.removeMedia(actor, id);
  }

  // --- Vocabulary ----------------------------------------------------------

  @Roles(...TEACHER)
  @Post('units/:id/vocabulary')
  async addVocabulary(
    @CurrentUser() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateVocabularyDto,
  ) {
    return this.content.addVocabulary(actor, id, dto);
  }

  @Roles(...TEACHER)
  @Patch('vocabulary/:id')
  async updateVocabulary(
    @CurrentUser() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateVocabularyDto,
  ) {
    return this.content.updateVocabulary(actor, id, dto);
  }

  @Roles(...TEACHER)
  @Post('vocabulary/:id/status')
  @HttpCode(HttpStatus.OK)
  async setVocabularyStatus(
    @CurrentUser() actor: Actor,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SetStatusDto,
  ) {
    return this.content.setVocabularyStatus(actor, id, dto.status);
  }

  @Roles(...TEACHER)
  @Delete('vocabulary/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteVocabulary(@CurrentUser() actor: Actor, @Param('id', ParseUUIDPipe) id: string) {
    await this.content.deleteVocabulary(actor, id);
  }
}
