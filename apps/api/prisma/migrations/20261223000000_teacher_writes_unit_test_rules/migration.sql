-- Lets a teacher set a rule for one unit's test.
--
-- The settings write policies were narrowed on 2026-08-31 to `scope = 'SCHOOL'`
-- for a good reason: the rule before it let any school change a GLOBAL value,
-- so one school could have moved the passing score for every school on the
-- platform. Nothing wrote settings at the time, so confining writes to a
-- school's own row cost nothing.
--
-- It costs something now. The teacher's test rules -- how many tries a girl
-- gets, a test opened for a lesson, a test that no longer has to be passed --
-- belong to ONE unit, not to the whole school: opening Unit 3's test for this
-- afternoon must not open every other test with it. A UNIT row is what the
-- settings chain resolves for a unit, and writing one was refused by the
-- policy, so the teacher's Save would have failed against the database.
--
-- So UNIT rows are allowed, and only ever for units of the school doing the
-- writing: the unit is checked through its course's owner, the same way the
-- units policy checks itself. GLOBAL stays unwritable by the application,
-- which is the part of the 2026-08-31 rule that matters.

DROP POLICY IF EXISTS settings_insert ON "settings";

CREATE POLICY settings_insert ON "settings"
  FOR INSERT
  WITH CHECK (
    (scope = 'SCHOOL' AND scope_id = current_school_id())
    OR (
      scope = 'UNIT'
      AND EXISTS (
        SELECT 1
        FROM "units" u
        JOIN "courses" c ON c.id = u.course_id
        WHERE u.id = "settings".scope_id
          AND c.owner_school_id = current_school_id()
      )
    )
  );

DROP POLICY IF EXISTS settings_update ON "settings";

CREATE POLICY settings_update ON "settings"
  FOR UPDATE
  USING (
    (scope = 'SCHOOL' AND scope_id = current_school_id())
    OR (
      scope = 'UNIT'
      AND EXISTS (
        SELECT 1
        FROM "units" u
        JOIN "courses" c ON c.id = u.course_id
        WHERE u.id = "settings".scope_id
          AND c.owner_school_id = current_school_id()
      )
    )
  )
  WITH CHECK (
    (scope = 'SCHOOL' AND scope_id = current_school_id())
    OR (
      scope = 'UNIT'
      AND EXISTS (
        SELECT 1
        FROM "units" u
        JOIN "courses" c ON c.id = u.course_id
        WHERE u.id = "settings".scope_id
          AND c.owner_school_id = current_school_id()
      )
    )
  );
