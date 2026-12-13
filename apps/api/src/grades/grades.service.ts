import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService, AUDIT_ACTIONS } from '../audit/audit.service';
import { CurrentUser } from '../auth/auth.types';
import { CreateGradeDto, CreateSectionDto, RenameDto } from './dto/grade.dto';

/**
 * The grades a school teaches, and the classes inside them.
 *
 * A grade owns a curriculum: Grade 4 and Grade 6 are two courses, and a girl
 * sees only her own. A class is a grouping inside a grade: 6A, 6B and 6C
 * study the same units and sit the same test, and exist so a teacher can tell
 * three sets of thirty girls apart.
 *
 * Both are optional. A school that teaches one year to one group never
 * defines either, and nothing here is in its way.
 */
@Injectable()
export class GradesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  private schoolOf(actor: CurrentUser): string {
    if (!actor.schoolId) {
      throw new NotFoundException('Your account is not attached to a school.');
    }
    return actor.schoolId;
  }

  /**
   * Every grade, each with its classes and how many girls are in it.
   *
   * The counts come from grouped queries rather than one per row, so a school
   * with six grades costs the same as one with two.
   */
  async list(actor: CurrentUser) {
    const schoolId = this.schoolOf(actor);

    return this.prisma.forSchool(schoolId, async (tx) => {
      const grades = await tx.gradeLevel.findMany({
        where: { schoolId },
        orderBy: { orderIndex: 'asc' },
        include: { sections: { orderBy: { orderIndex: 'asc' } } },
      });

      const [byGrade, bySection] = await Promise.all([
        tx.studentProfile.groupBy({
          by: ['gradeLevelId'],
          where: { gradeLevelId: { not: null }, user: { deletedAt: null } },
          _count: { _all: true },
        }),
        tx.studentProfile.groupBy({
          by: ['classSectionId'],
          where: { classSectionId: { not: null }, user: { deletedAt: null } },
          _count: { _all: true },
        }),
      ]);

      const gradeCount = new Map(byGrade.map((row) => [row.gradeLevelId, row._count._all]));
      const sectionCount = new Map(bySection.map((row) => [row.classSectionId, row._count._all]));

      return grades.map((grade) => ({
        id: grade.id,
        name: grade.name,
        orderIndex: grade.orderIndex,
        status: grade.status,
        students: gradeCount.get(grade.id) ?? 0,
        sections: grade.sections.map((section) => ({
          id: section.id,
          name: section.name,
          orderIndex: section.orderIndex,
          status: section.status,
          students: sectionCount.get(section.id) ?? 0,
        })),
      }));
    });
  }

  async createGrade(actor: CurrentUser, dto: CreateGradeDto) {
    const schoolId = this.schoolOf(actor);
    const name = dto.name.trim();

    const grade = await this.prisma
      .forSchool(schoolId, (tx) =>
        tx.gradeLevel.create({
          data: {
            schoolId,
            name,
            // Appended unless she says where. A teacher adding "Grade 7" after
            // "Grade 6" means it to come after, and asking her for a number
            // she does not care about is a field she will mistype.
            orderIndex: dto.orderIndex ?? Date.now() % 100000,
          },
        }),
      )
      .catch((caught: unknown) => {
        if (this.isDuplicate(caught)) {
          throw new ConflictException(`This school already has a grade called "${name}".`);
        }
        throw caught;
      });

    await this.audit.record({
      action: AUDIT_ACTIONS.GRADE_CREATED,
      schoolId,
      actorUserId: actor.userId,
      targetType: 'grade_level',
      targetId: grade.id,
    });

    return grade;
  }

  async createSection(actor: CurrentUser, gradeLevelId: string, dto: CreateSectionDto) {
    const schoolId = this.schoolOf(actor);
    const name = dto.name.trim();

    const section = await this.prisma
      .forSchool(schoolId, async (tx) => {
        // Looked up inside the scoped transaction, so a grade belonging to
        // another school is not found rather than refused.
        const grade = await tx.gradeLevel.findFirst({
          where: { id: gradeLevelId, schoolId },
        });

        if (!grade) {
          throw new NotFoundException('That grade is not one of yours.');
        }

        return tx.classSection.create({
          data: {
            schoolId,
            gradeLevelId: grade.id,
            name,
            orderIndex: dto.orderIndex ?? Date.now() % 100000,
          },
        });
      })
      .catch((caught: unknown) => {
        if (this.isDuplicate(caught)) {
          throw new ConflictException(`That grade already has a class called "${name}".`);
        }
        throw caught;
      });

    await this.audit.record({
      action: AUDIT_ACTIONS.SECTION_CREATED,
      schoolId,
      actorUserId: actor.userId,
      targetType: 'class_section',
      targetId: section.id,
    });

    return section;
  }

  /**
   * Fixes a mistyped name, or moves a row up or down the list.
   *
   * This is the way out of a typo. Nothing here deletes a grade or a class:
   * a grade owns a curriculum and a year of a girl's progress, and the
   * database refuses to let go of one that owns a course, because blanking
   * that column would quietly hand the course to every girl in the school.
   * Renaming changes the word on the screen and nothing else.
   */
  async rename(actor: CurrentUser, kind: 'grade' | 'section', id: string, dto: RenameDto) {
    const schoolId = this.schoolOf(actor);
    const data = {
      ...(dto.name === undefined ? {} : { name: dto.name.trim() }),
      ...(dto.orderIndex === undefined ? {} : { orderIndex: dto.orderIndex }),
    };

    const changed = await this.prisma
      .forSchool(schoolId, async (tx) => {
        if (kind === 'grade') {
          const found = await tx.gradeLevel.findFirst({ where: { id, schoolId } });
          if (!found) throw new NotFoundException('That grade is not one of yours.');
          return tx.gradeLevel.update({ where: { id }, data });
        }

        const found = await tx.classSection.findFirst({ where: { id, schoolId } });
        if (!found) throw new NotFoundException('That class is not one of yours.');
        return tx.classSection.update({ where: { id }, data });
      })
      .catch((caught: unknown) => {
        if (this.isDuplicate(caught)) {
          throw new ConflictException(`"${dto.name}" is already taken.`);
        }
        throw caught;
      });

    await this.audit.record({
      action: kind === 'grade' ? AUDIT_ACTIONS.GRADE_UPDATED : AUDIT_ACTIONS.SECTION_UPDATED,
      schoolId,
      actorUserId: actor.userId,
      targetType: kind === 'grade' ? 'grade_level' : 'class_section',
      targetId: changed.id,
    });

    return changed;
  }

  private isDuplicate(caught: unknown): boolean {
    return caught instanceof Prisma.PrismaClientKnownRequestError && caught.code === 'P2002';
  }
}
