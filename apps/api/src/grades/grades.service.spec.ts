import { describe, expect, it, beforeEach, vi } from 'vitest';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { GradesService } from './grades.service';
import { AuditService } from '../audit/audit.service';
import { CurrentUser } from '../auth/auth.types';
import type { PrismaService } from '../prisma/prisma.service';

const SCHOOL_A = 'school-a';

const teacher: CurrentUser = {
  sub: 'teacher-1',
  userId: 'teacher-1',
  role: UserRole.TEACHER,
  schoolId: SCHOOL_A,
  mustChangePassword: false,
};

interface Calls {
  school?: string;
  gradeWhere?: unknown;
  gradeCreated?: unknown;
  gradeUpdated?: unknown;
  sectionCreated?: unknown;
  sectionUpdated?: unknown;
  groupedBy: string[][];
}

interface Fixture {
  grades?: Array<{ id: string; name: string; orderIndex: number; status: string; sections: unknown[] }>;
  gradeFound?: { id: string; name: string } | null;
  sectionFound?: { id: string; name: string } | null;
  byGrade?: Array<{ gradeLevelId: string | null; _count: { _all: number } }>;
  bySection?: Array<{ classSectionId: string | null; _count: { _all: number } }>;
  /** Thrown by the next write, to stand in for a database refusal. */
  writeFails?: unknown;
}

function serviceWith(calls: Calls, fixture: Fixture = {}) {
  const tx = {
    gradeLevel: {
      findMany: async (args: { where: unknown }) => {
        calls.gradeWhere = args.where;
        return fixture.grades ?? [];
      },
      findFirst: async () => fixture.gradeFound ?? null,
      create: async (args: { data: unknown }) => {
        if (fixture.writeFails) throw fixture.writeFails;
        calls.gradeCreated = args.data;
        return { id: 'new-grade', ...(args.data as object) };
      },
      update: async (args: { data: unknown }) => {
        if (fixture.writeFails) throw fixture.writeFails;
        calls.gradeUpdated = args.data;
        return { id: 'grade-1', ...(args.data as object) };
      },
    },
    classSection: {
      findFirst: async () => fixture.sectionFound ?? null,
      create: async (args: { data: unknown }) => {
        if (fixture.writeFails) throw fixture.writeFails;
        calls.sectionCreated = args.data;
        return { id: 'new-section', ...(args.data as object) };
      },
      update: async (args: { data: unknown }) => {
        if (fixture.writeFails) throw fixture.writeFails;
        calls.sectionUpdated = args.data;
        return { id: 'section-1', ...(args.data as object) };
      },
    },
    studentProfile: {
      groupBy: async (args: { by: string[] }) => {
        calls.groupedBy.push(args.by);
        return args.by[0] === 'gradeLevelId' ? (fixture.byGrade ?? []) : (fixture.bySection ?? []);
      },
    },
  };

  const prisma = {
    // Everything goes through here: the school passed in is the barrier the
    // database itself enforces, so a test that does not see it is a test of
    // nothing.
    forSchool: async <T>(schoolId: string, work: (t: typeof tx) => Promise<T>) => {
      calls.school = schoolId;
      return work(tx);
    },
  } as unknown as PrismaService;

  return new GradesService(prisma, { record: vi.fn() } as unknown as AuditService);
}

function duplicate() {
  return new Prisma.PrismaClientKnownRequestError('duplicate', {
    code: 'P2002',
    clientVersion: 'test',
  });
}

describe('GradesService', () => {
  let calls: Calls;

  beforeEach(() => {
    calls = { groupedBy: [] };
  });

  it('reads the list inside the school the teacher belongs to', async () => {
    const service = serviceWith(calls);

    await service.list(teacher);

    expect(calls.school).toBe(SCHOOL_A);
    expect(calls.gradeWhere).toEqual({ schoolId: SCHOOL_A });
  });

  it('counts the girls once per grade and once per class, not once per row', async () => {
    const service = serviceWith(calls, {
      grades: [
        {
          id: 'g6',
          name: 'Grade 6',
          orderIndex: 6,
          status: 'ACTIVE',
          sections: [
            { id: '6a', name: 'A', orderIndex: 1, status: 'ACTIVE' },
            { id: '6c', name: 'C', orderIndex: 3, status: 'ACTIVE' },
          ],
        },
      ],
      byGrade: [{ gradeLevelId: 'g6', _count: { _all: 87 } }],
      bySection: [{ classSectionId: '6a', _count: { _all: 28 } }],
    });

    const [grade] = await service.list(teacher);

    expect(grade.students).toBe(87);
    expect(grade.sections.map((s) => s.students)).toEqual([28, 0]);
    // Two grouped queries however many grades there are.
    expect(calls.groupedBy).toEqual([['gradeLevelId'], ['classSectionId']]);
  });

  it('trims the name a teacher types and stamps her own school on it', async () => {
    const service = serviceWith(calls);

    await service.createGrade(teacher, { name: '  Grade 6  ' });

    expect(calls.gradeCreated).toMatchObject({ name: 'Grade 6', schoolId: SCHOOL_A });
  });

  it('tells her the name is taken rather than failing opaquely', async () => {
    const service = serviceWith(calls, { writeFails: duplicate() });

    await expect(service.createGrade(teacher, { name: 'Grade 6' })).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it("will not hang a class off another school's grade", async () => {
    const service = serviceWith(calls, { gradeFound: null });

    await expect(
      service.createSection(teacher, 'a-grade-of-school-b', { name: 'A' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(calls.sectionCreated).toBeUndefined();
  });

  it('puts a new class under the grade it found, in the same school', async () => {
    const service = serviceWith(calls, { gradeFound: { id: 'g6', name: 'Grade 6' } });

    await service.createSection(teacher, 'g6', { name: ' سادس أ ' });

    expect(calls.sectionCreated).toMatchObject({
      name: 'سادس أ',
      gradeLevelId: 'g6',
      schoolId: SCHOOL_A,
    });
  });

  it('renames only what was sent, leaving the rest of the row alone', async () => {
    const service = serviceWith(calls, { gradeFound: { id: 'grade-1', name: 'Grade 6' } });

    await service.rename(teacher, 'grade', 'grade-1', { name: 'Grade Six' });

    expect(calls.gradeUpdated).toEqual({ name: 'Grade Six' });
  });

  it("refuses to rename a class that is not the school's", async () => {
    const service = serviceWith(calls, { sectionFound: null });

    await expect(
      service.rename(teacher, 'section', 'someone-elses', { name: 'A' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(calls.sectionUpdated).toBeUndefined();
  });

  it('refuses an account that belongs to no school', async () => {
    const service = serviceWith(calls);
    const stray: CurrentUser = { ...teacher, schoolId: null };

    await expect(service.list(stray)).rejects.toBeInstanceOf(NotFoundException);
    expect(calls.school).toBeUndefined();
  });
});
