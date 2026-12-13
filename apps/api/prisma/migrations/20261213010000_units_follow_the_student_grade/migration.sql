-- A girl sees her own grade's curriculum, and the database is what says so.
--
-- The learning API has eighteen entry points that reach a unit: some by unit
-- id, others through a word, a section or an attempt. Guarding each one in
-- code would work until somebody adds the nineteenth, and the failure is not
-- an error message — it is a Grade 4 girl opening Grade 6's test by guessing
-- an id. So the rule is put where it cannot be forgotten.
--
-- It goes on `courses` alone, because everything else already follows a
-- course: units are visible through an EXISTS over courses, and sections,
-- vocabulary, questions and media are visible through units. The inner lookup
-- is itself filtered, so narrowing courses narrows all of them at once. That
-- was the existing design's own comment, and this leans on it.
--
-- RESTRICTIVE, not permissive. Permissive policies are ORed together, so a
-- new permissive one would widen rather than narrow -- the opposite of what
-- is wanted. The table already carries a restrictive `owner_only_delete`, so
-- this is the house pattern rather than a new idea.
--
-- Three ways to pass, and each is deliberate:
--
--   current_grade_level_id() IS NULL   nobody set a grade for this
--                                      transaction: a teacher, an
--                                      administrator, the importer. They see
--                                      every course their school owns, as
--                                      before.
--
--   grade_level_id IS NULL             the course predates grades. A school
--                                      mid-migration still has one, and every
--                                      girl in it must keep seeing it, or the
--                                      lesson she was in the middle of
--                                      vanishes.
--
--   grade_level_id = current_...()     the ordinary case.
--
-- The setting is read with the same NULLIF guard as the school one: a
-- transaction-local setting is reset to '' rather than cleared, and ''::uuid
-- raises instead of returning NULL.

CREATE OR REPLACE FUNCTION current_grade_level_id()
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
  SELECT nullif(current_setting('app.current_grade_level_id', true), '')::uuid;
$$;

DROP POLICY IF EXISTS grade_isolation ON "courses";
CREATE POLICY grade_isolation ON "courses" AS RESTRICTIVE
  USING (
    current_grade_level_id() IS NULL
    OR grade_level_id IS NULL
    OR grade_level_id = current_grade_level_id()
  );
