-- Grades, and the classes inside them.
--
-- Two dimensions, deliberately not one. A GRADE owns a curriculum: Grade 4
-- and Grade 6 are two courses, and a girl sees only her own. A CLASS is a
-- grouping inside a grade: 6A, 6B and 6C study the same units, sit the same
-- test and are measured the same way, and exist so a teacher can tell three
-- sets of thirty girls apart. Collapsing them into one table would have given
-- every class its own curriculum, which is the opposite of what a class is.
--
-- EVERY new column is nullable, and that is the whole safety argument. A
-- school that has never defined a grade carries null in all of them and
-- behaves exactly as it did before this ran: the learning layer reads "her
-- grade is null, so the school's one course is hers", which is the rule it
-- already followed. That is what makes this safe to apply under a school
-- already teaching real girls.
--
-- Two composite foreign keys do work that code would otherwise have to
-- remember:
--
--   courses (grade_level_id, owner_school_id) -> grade_levels (id, school_id)
--     a course cannot be given a grade belonging to another school.
--
--   student_profiles (class_section_id, grade_level_id)
--     -> class_sections (id, grade_level_id)
--     a girl cannot be put in 6B while her grade says Grade 4.
--
-- Both are MATCH SIMPLE, so a null on either side skips the check -- which is
-- wanted for "a grade with no classes yet" and unwanted for "a class with no
-- grade". The CHECK at the end closes that second gap.
--
-- Deletes RESTRICT rather than the usual SET NULL. Blanking the column on
-- every girl in a deleted grade would be silent, and a girl whose grade has
-- quietly become null sees another grade's units the next time she opens the
-- app. Refusing the delete makes somebody move her first.

-- AlterTable
ALTER TABLE "courses" ADD COLUMN     "grade_level_id" UUID;

-- AlterTable
ALTER TABLE "student_profiles" ADD COLUMN     "class_section_id" UUID,
ADD COLUMN     "grade_level_id" UUID;

-- CreateTable
CREATE TABLE "grade_levels" (
    "id" UUID NOT NULL,
    "school_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "order_index" INTEGER NOT NULL,
    "status" "user_status" NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "grade_levels_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "class_sections" (
    "id" UUID NOT NULL,
    "school_id" UUID NOT NULL,
    "grade_level_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "order_index" INTEGER NOT NULL,
    "status" "user_status" NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "class_sections_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "grade_levels_school_id_order_index_idx" ON "grade_levels"("school_id", "order_index");

-- CreateIndex
CREATE UNIQUE INDEX "grade_levels_school_id_name_key" ON "grade_levels"("school_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "grade_levels_id_school_id_key" ON "grade_levels"("id", "school_id");

-- CreateIndex
CREATE INDEX "class_sections_school_id_idx" ON "class_sections"("school_id");

-- CreateIndex
CREATE UNIQUE INDEX "class_sections_grade_level_id_name_key" ON "class_sections"("grade_level_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "class_sections_id_grade_level_id_key" ON "class_sections"("id", "grade_level_id");

-- CreateIndex
CREATE INDEX "courses_grade_level_id_idx" ON "courses"("grade_level_id");

-- CreateIndex
CREATE INDEX "student_profiles_grade_level_id_idx" ON "student_profiles"("grade_level_id");

-- CreateIndex
CREATE INDEX "student_profiles_class_section_id_idx" ON "student_profiles"("class_section_id");

-- AddForeignKey
ALTER TABLE "grade_levels" ADD CONSTRAINT "grade_levels_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "class_sections" ADD CONSTRAINT "class_sections_school_id_fkey" FOREIGN KEY ("school_id") REFERENCES "schools"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "class_sections" ADD CONSTRAINT "class_sections_grade_level_id_fkey" FOREIGN KEY ("grade_level_id") REFERENCES "grade_levels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_grade_level_id_fkey" FOREIGN KEY ("grade_level_id") REFERENCES "grade_levels"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_class_section_id_grade_level_id_fkey" FOREIGN KEY ("class_section_id", "grade_level_id") REFERENCES "class_sections"("id", "grade_level_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "courses" ADD CONSTRAINT "courses_grade_level_id_owner_school_id_fkey" FOREIGN KEY ("grade_level_id", "owner_school_id") REFERENCES "grade_levels"("id", "school_id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- --- Row-level security -----------------------------------------------------
-- Both tables carry school_id, so the policy is the direct one rather than the
-- EXISTS form student_profiles uses. FORCE so the table's owner is not exempt
-- either: the isolation suite asserts that every tenant table has both.

ALTER TABLE "grade_levels" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "grade_levels" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "grade_levels";
CREATE POLICY tenant_isolation ON "grade_levels"
  USING (school_id = current_school_id())
  WITH CHECK (school_id = current_school_id());

ALTER TABLE "class_sections" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "class_sections" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON "class_sections";
CREATE POLICY tenant_isolation ON "class_sections"
  USING (school_id = current_school_id())
  WITH CHECK (school_id = current_school_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON "grade_levels" TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON "class_sections" TO app_user;

-- --- A class without a grade is not a thing ---------------------------------
-- The composite key above is MATCH SIMPLE, so it says nothing when
-- grade_level_id is null. Without this, a girl could hold a class and no
-- grade, and the learning layer would read her as "no grade, so the school's
-- one course" while her teacher saw her listed under 6B.

ALTER TABLE "student_profiles"
  ADD CONSTRAINT "student_profiles_class_needs_grade"
  CHECK ("class_section_id" IS NULL OR "grade_level_id" IS NOT NULL);
