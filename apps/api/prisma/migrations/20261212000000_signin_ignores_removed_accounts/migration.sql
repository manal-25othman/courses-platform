-- Signing in stops seeing removed accounts.
--
-- A girl who leaves must not take her username with her. The unique index
-- already says so: it is partial (WHERE deleted_at IS NULL), so the database
-- is happy to give her name to somebody else once she is gone. Its own
-- comment states the intent in those words.
--
-- The sign-in lookup never learned the same rule. It matches on the username
-- alone and returns up to two rows, and the API reads two rows as "I cannot
-- tell these apart" and refuses the sign-in:
--
--   const user = candidates.length === 1 ? candidates[0] : null;
--
-- So the moment a name is genuinely reused, BOTH the removed account and the
-- living girl answer to it, and the living girl cannot sign in at all. The
-- account is created, the password is right, and the door stays shut.
--
-- Nothing is reusing a name today, because the application's own check
-- (assertUsernameFree) refuses a name a removed account holds — which is why
-- this has never bitten, and also why the intent above has never been true in
-- practice. This migration is the half that has to land FIRST: once the lookup
-- ignores removed accounts, freeing the name in the application is safe. In
-- the other order it is a lock-out.
--
-- Safe on its own, and safe to run before anything else changes: a removed
-- account is refused a few lines later in the API anyway (auth.service.ts:82),
-- so this removes a row that could never have signed in. It narrows what the
-- function returns and widens nothing.
--
-- One thing it does cost. That refusal records an audit entry saying the
-- attempt failed because the account was deleted; with the row gone from the
-- lookup, the same attempt records the ordinary "no such username" instead.
-- Nobody signing in can tell the difference — the message was deliberately
-- identical either way — so the loss is one word of detail in the audit log,
-- traded for a girl being able to sign in at all.

CREATE OR REPLACE FUNCTION auth_find_users_by_username(
  p_username text,
  p_school_id uuid DEFAULT NULL
)
RETURNS SETOF "users"
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT * FROM "users"
  WHERE lower(username) = lower(btrim(p_username))
    AND deleted_at IS NULL
    AND (p_school_id IS NULL OR school_id = p_school_id)
  LIMIT 2;
$$;

-- The signature has not changed, so the grants survive CREATE OR REPLACE.
-- Restated anyway: a function the application cannot execute is an outage.
REVOKE ALL ON FUNCTION auth_find_users_by_username(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_find_users_by_username(text, uuid) TO app_user;
