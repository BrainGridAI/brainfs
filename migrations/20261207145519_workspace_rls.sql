-- BrainFS opt-in workspace row-level security (`withRls: true` / `brainfs migrate --with-rls`).
--
-- This file only defines `app_ensure_brainfs_rls(p_caller_role)`. The migration runner
-- calls it with the migrating login after it applies this file, and again on every later
-- migrate once the ledger row `20261207145519_workspace_rls` exists, so RLS stays on.
--
-- Requires Postgres 16+ (`GRANT ... WITH INHERIT FALSE, SET TRUE`). Creates or verifies:
--   brainfs_app    NOLOGIN NOINHERIT NOBYPASSRLS: the active tenant role of every store RPC
--   brainfs_admin  NOLOGIN NOINHERIT (BYPASSRLS when a superuser migrates): owns the tenant
--                  tables, fs_blobs, fs_blob_pins, and the SECURITY DEFINER blob helpers

CREATE OR REPLACE FUNCTION app_ensure_brainfs_rls(p_caller_role text DEFAULT current_user)
RETURNS boolean
LANGUAGE plpgsql
AS $$
DECLARE
  v_schema text := current_schema();
  v_ns oid;
  v_prev_role text := pg_catalog.current_setting('role');
  v_caller_super boolean;
  v_caller_createrole boolean;
  v_admin_oid oid;
  v_app_oid oid;
  v_admin_bypass boolean;
  v_vector_schema text;
  v_search_path text;
  v_role text;
  v_seq text;
  v_rec record;
  v_expr text := '(workspace_id = NULLIF(current_setting(''app.workspace_id''::text, true), ''''::text))';
  v_glob record;
  -- The tenant tables (K1). _brainfs_assert_rls_consistent() in 20261207145518_workspace_rpcs.sql
  -- holds the same list; tests/unit/rls-table-lists.test.ts fails when the two differ.
  v_tenant_tables text[] := ARRAY[
    'fs_workspaces', 'fs_workspace_blobs', 'fs_files', 'fs_commits',
    'fs_commit_changes', 'fs_path_claims', 'fs_gateway_sessions', 'fs_chunks',
    'fs_path_tombstones'
  ];
BEGIN
  IF pg_catalog.current_setting('server_version_num')::int < 160000 THEN
    RAISE EXCEPTION 'brainfs: withRls requires Postgres 16 or newer (found %)',
      pg_catalog.current_setting('server_version')
      USING ERRCODE = '0A000';
  END IF;

  SELECT oid INTO v_ns FROM pg_catalog.pg_namespace WHERE nspname = v_schema;
  SELECT r.rolsuper, r.rolcreaterole INTO v_caller_super, v_caller_createrole
  FROM pg_catalog.pg_roles r WHERE r.rolname = p_caller_role;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'brainfs: migration role % does not exist', p_caller_role USING ERRCODE = '42704';
  END IF;

  -- 1. Roles.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'brainfs_admin')
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'brainfs_app') THEN
    IF NOT (v_caller_super OR v_caller_createrole) THEN
      RAISE EXCEPTION USING
        ERRCODE = '42501',
        MESSAGE = format('brainfs: withRls needs the brainfs_admin and brainfs_app roles, and role %s cannot create them. ', p_caller_role) || format(
                'Ask a database administrator to run: '
                'CREATE ROLE brainfs_admin NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS; '
                'CREATE ROLE brainfs_app NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS; '
                'GRANT brainfs_admin TO %1$I WITH INHERIT FALSE, SET TRUE; '
                'GRANT brainfs_app TO %1$I WITH INHERIT FALSE, SET TRUE;',
                p_caller_role);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'brainfs_admin') THEN
      CREATE ROLE brainfs_admin NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'brainfs_app') THEN
      CREATE ROLE brainfs_app NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
    END IF;
  END IF;
  FOR v_rec IN
    SELECT r.rolname
    FROM pg_catalog.pg_roles r
    WHERE (r.rolname = 'brainfs_app' AND (r.rolsuper OR r.rolbypassrls OR r.rolcanlogin))
       OR (r.rolname = 'brainfs_admin' AND (r.rolsuper OR r.rolcanlogin))
  LOOP
    RAISE EXCEPTION USING
      ERRCODE = '42501',
      MESSAGE = format('brainfs: role %s has SUPERUSER, LOGIN or (brainfs_app only) BYPASSRLS and would bypass workspace isolation. ', v_rec.rolname) || format('Run: ALTER ROLE %I NOSUPERUSER NOLOGIN%s;', v_rec.rolname, CASE WHEN v_rec.rolname = 'brainfs_app' THEN ' NOBYPASSRLS' ELSE '' END);
  END LOOP;
  IF v_caller_super THEN
    ALTER ROLE brainfs_admin BYPASSRLS;
  END IF;
  SELECT oid, rolbypassrls INTO v_admin_oid, v_admin_bypass FROM pg_catalog.pg_roles WHERE rolname = 'brainfs_admin';
  SELECT oid INTO v_app_oid FROM pg_catalog.pg_roles WHERE rolname = 'brainfs_app';

  -- 2. Memberships: the migrating login may SET ROLE to both roles but never inherits them.
  IF NOT pg_catalog.pg_has_role(p_caller_role, 'brainfs_admin', 'SET') THEN
    BEGIN
      EXECUTE format('GRANT brainfs_admin TO %I WITH INHERIT FALSE, SET TRUE', p_caller_role);
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION USING
        ERRCODE = '42501',
        MESSAGE = format('brainfs: role %s cannot assume brainfs_admin. ', p_caller_role) || format('Ask a database administrator to run: GRANT brainfs_admin TO %I WITH INHERIT FALSE, SET TRUE;', p_caller_role);
    END;
  END IF;
  IF NOT pg_catalog.pg_has_role(p_caller_role, 'brainfs_app', 'SET') THEN
    BEGIN
      EXECUTE format('GRANT brainfs_app TO %I WITH INHERIT FALSE, SET TRUE', p_caller_role);
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION USING
        ERRCODE = '42501',
        MESSAGE = format('brainfs: role %s cannot assume brainfs_app. ', p_caller_role) || format('Ask a database administrator to run: GRANT brainfs_app TO %I WITH INHERIT FALSE, SET TRUE;', p_caller_role);
    END;
  END IF;

  -- A login, or brainfs_app itself, that inherits brainfs_admin (directly or through any
  -- chain of inheriting grants) would hold the owner's privileges: it could read fs_blobs and,
  -- when the tables are NO FORCE, every workspace's rows. USAGE follows every inheriting grant.
  FOR v_rec IN
    SELECT m.oid, m.rolname,
           (SELECT pg_catalog.string_agg(
                     format('REVOKE %I FROM %I;', g.rolname, m.rolname), ' ' ORDER BY g.rolname)
              FROM pg_catalog.pg_auth_members am
              JOIN pg_catalog.pg_roles g ON g.oid = am.roleid
             WHERE am.member = m.oid AND am.inherit_option
               AND pg_catalog.pg_has_role(g.oid, v_admin_oid, 'USAGE')) AS fix
    FROM pg_catalog.pg_roles m
    WHERE (m.rolcanlogin OR m.oid = v_app_oid) AND NOT m.rolsuper AND m.oid <> v_admin_oid
      AND pg_catalog.pg_has_role(m.oid, v_admin_oid, 'USAGE')
  LOOP
    RAISE EXCEPTION USING
      ERRCODE = '42501',
      MESSAGE = format('brainfs: role %s inherits brainfs_admin, directly or through a group role, and would bypass workspace isolation. ', v_rec.rolname)
        || format('Run: %s', v_rec.fix)
        || CASE WHEN v_rec.oid = v_app_oid THEN ''
                ELSE format(' GRANT brainfs_admin TO %I WITH INHERIT FALSE, SET TRUE;', v_rec.rolname) END;
  END LOOP;

  -- 3. Schema access.
  IF NOT pg_catalog.has_schema_privilege('brainfs_admin', v_ns, 'USAGE')
     OR NOT pg_catalog.has_schema_privilege('brainfs_admin', v_ns, 'CREATE') THEN
    BEGIN
      EXECUTE format('GRANT USAGE, CREATE ON SCHEMA %I TO brainfs_admin', v_schema);
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION USING
        ERRCODE = '42501',
        MESSAGE = format('brainfs: brainfs_admin lacks USAGE and CREATE on schema %s. ', v_schema) || format('Ask a database administrator to run: GRANT USAGE, CREATE ON SCHEMA %I TO brainfs_admin;', v_schema);
    END;
  END IF;
  IF NOT pg_catalog.has_schema_privilege('brainfs_app', v_ns, 'USAGE') THEN
    BEGIN
      EXECUTE format('GRANT USAGE ON SCHEMA %I TO brainfs_app', v_schema);
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE EXCEPTION USING
        ERRCODE = '42501',
        MESSAGE = format('brainfs: brainfs_app lacks USAGE on schema %s. ', v_schema) || format('Ask a database administrator to run: GRANT USAGE ON SCHEMA %I TO brainfs_app;', v_schema);
    END;
  END IF;

  -- 4. Ownership: tables and BrainFS functions move to brainfs_admin.
  FOR v_rec IN
    SELECT c.relname
    FROM pg_catalog.pg_class c
    WHERE c.relnamespace = v_ns
      AND c.relkind IN ('r', 'p')
      AND c.relname = ANY(v_tenant_tables || ARRAY['fs_blobs', 'fs_blob_pins', 'fs_schema_migrations'])
      AND c.relowner <> v_admin_oid
  LOOP
    EXECUTE format('ALTER TABLE %I.%I OWNER TO brainfs_admin', v_schema, v_rec.relname);
  END LOOP;

  FOR v_rec IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_catalog.pg_proc p
    WHERE p.pronamespace = v_ns
      AND (p.proname LIKE 'app\_%' OR p.proname LIKE '\_brainfs\_%')
      AND p.proowner <> v_admin_oid
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend d
        WHERE d.classid = 'pg_catalog.pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'
      )
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO brainfs_admin', v_rec.sig);
  END LOOP;

  -- 5. Everything below runs as the owner.
  PERFORM pg_catalog.set_config('role', 'brainfs_admin', true);

  -- 5a. Inline-SQL gate: replace the inlined `SELECT true` with a version that raises. The
  -- replacement invalidates every cached plan of an inline statement, so a store that cached
  -- "RLS off" fails closed (SQLSTATE 55000) on its next inline statement, whatever its role,
  -- and retries on the RPC path. EXECUTE stays with PUBLIC so every role gets that error,
  -- not 42501. A repeated migrate leaves an already replaced gate alone.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang
    WHERE p.pronamespace = v_ns AND p.proname = '_brainfs_inline_mode' AND p.pronargs = 0
      AND l.lanname = 'plpgsql'
  ) THEN
    EXECUTE format($gate$
CREATE OR REPLACE FUNCTION %I._brainfs_inline_mode()
RETURNS boolean
LANGUAGE plpgsql
STABLE
AS $body$
BEGIN
  RAISE EXCEPTION 'brainfs_inline_sql_off: row-level security is on; this store switches to the RLS path'
    USING ERRCODE = '55000';
END
$body$
$gate$, v_schema);
  END IF;
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I._brainfs_inline_mode() TO PUBLIC', v_schema);

  -- 5b. RLS-mode marker of the commit RPCs: `SELECT true` sends every commit through the
  -- workspace context and the _brainfs_definer_* helpers. The replacement also invalidates
  -- cached plans that inlined `SELECT false`.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
    WHERE p.pronamespace = v_ns AND p.proname = '_brainfs_rls_on' AND p.pronargs = 0
      AND p.prosrc ~ '^\s*SELECT\s+true\s*$'
  ) THEN
    EXECUTE format($mode$
CREATE OR REPLACE FUNCTION %I._brainfs_rls_on()
RETURNS boolean
LANGUAGE sql
STABLE
AS $body$ SELECT true $body$
$mode$, v_schema);
  END IF;
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I._brainfs_rls_on() TO PUBLIC', v_schema);

  SELECT n.nspname INTO v_vector_schema
  FROM pg_catalog.pg_extension e
  JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
  WHERE e.extname = 'vector';
  v_search_path := 'pg_catalog, ' || quote_ident(v_schema);
  IF v_vector_schema IS NOT NULL AND v_vector_schema <> v_schema AND v_vector_schema <> 'pg_catalog' THEN
    v_search_path := v_search_path || ', ' || quote_ident(v_vector_schema);
  END IF;
  v_search_path := v_search_path || ', pg_temp';

  FOR v_rec IN
    SELECT p.oid::regprocedure AS sig, p.proname, p.prosecdef, p.proconfig,
           COALESCE(p.proacl, acldefault('f', p.proowner)) AS proacl
    FROM pg_catalog.pg_proc p
    WHERE p.pronamespace = v_ns
      AND (p.proname LIKE '\_brainfs\_definer\_%' OR p.proname = '_brainfs_assert_rls_consistent')
  LOOP
    IF NOT v_rec.prosecdef OR v_rec.proconfig IS DISTINCT FROM ARRAY['search_path=' || v_search_path] THEN
      EXECUTE format('ALTER FUNCTION %s SECURITY DEFINER SET search_path = %s', v_rec.sig, v_search_path);
    END IF;
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_rec.sig);
    FOR v_role IN
      SELECT DISTINCT r.rolname
      FROM aclexplode(v_rec.proacl) a
      JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE r.rolname NOT IN ('brainfs_app', 'brainfs_admin')
    LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', v_rec.sig, v_role);
    END LOOP;
    IF v_rec.proname = '_brainfs_assert_rls_consistent' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO PUBLIC', v_rec.sig);
    ELSE
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO brainfs_app, brainfs_admin', v_rec.sig);
    END IF;
  END LOOP;

  -- 6. Migration ledger: every role may read it (it holds only version names, and the RPC
  -- guard and a later migrate by another login must see the RLS row); only logins that ran
  -- migrate may append to it. A table ALTER runs only when the state differs, so a repeated
  -- migrate takes no ACCESS EXCLUSIVE lock.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_class c WHERE c.relnamespace = v_ns AND c.relname = 'fs_schema_migrations'
             AND (c.relrowsecurity OR c.relforcerowsecurity)) THEN
    EXECUTE format('ALTER TABLE %I.fs_schema_migrations NO FORCE ROW LEVEL SECURITY', v_schema);
    EXECUTE format('ALTER TABLE %I.fs_schema_migrations DISABLE ROW LEVEL SECURITY', v_schema);
  END IF;
  EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE %I.fs_schema_migrations FROM PUBLIC', v_schema);
  EXECUTE format('GRANT SELECT ON TABLE %I.fs_schema_migrations TO PUBLIC', v_schema);
  EXECUTE format('GRANT SELECT, INSERT ON TABLE %I.fs_schema_migrations TO %I', v_schema, p_caller_role);

  -- 7. Tenant tables.
  FOR v_rec IN
    SELECT c.oid, c.relname, c.relrowsecurity, c.relforcerowsecurity
    FROM pg_catalog.pg_class c
    WHERE c.relnamespace = v_ns AND c.relkind IN ('r', 'p') AND c.relname = ANY(v_tenant_tables)
  LOOP
    -- Every ALTER and policy change runs only when the state differs: each one takes an
    -- ACCESS EXCLUSIVE lock, and migrate runs at every boot.
    IF NOT v_rec.relrowsecurity THEN
      EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', v_schema, v_rec.relname);
    END IF;
    IF v_admin_bypass AND NOT v_rec.relforcerowsecurity THEN
      EXECUTE format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY', v_schema, v_rec.relname);
    ELSIF NOT v_admin_bypass AND v_rec.relforcerowsecurity THEN
      EXECUTE format('ALTER TABLE %I.%I NO FORCE ROW LEVEL SECURITY', v_schema, v_rec.relname);
    END IF;
    -- The permissive policy grants a row of the active workspace. The restrictive policy with
    -- the same test is ANDed with every permissive policy, so another permissive policy on the
    -- table (for example one a host added with USING (true)) cannot widen access.
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy pol
      WHERE pol.polrelid = v_rec.oid AND pol.polname = 'brainfs_workspace_isolation'
        AND pol.polpermissive AND pol.polcmd = '*' AND pol.polroles = ARRAY[0::oid]
        AND pg_catalog.pg_get_expr(pol.polqual, pol.polrelid) = v_expr
        AND pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid) = v_expr
    ) THEN
      EXECUTE format('DROP POLICY IF EXISTS brainfs_workspace_isolation ON %I.%I', v_schema, v_rec.relname);
      EXECUTE format(
        'CREATE POLICY brainfs_workspace_isolation ON %I.%I '
        'USING (workspace_id = NULLIF(pg_catalog.current_setting(''app.workspace_id'', true), '''')) '
        'WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting(''app.workspace_id'', true), ''''))',
        v_schema, v_rec.relname);
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy pol
      WHERE pol.polrelid = v_rec.oid AND pol.polname = 'brainfs_workspace_isolation_strict'
        AND NOT pol.polpermissive AND pol.polcmd = '*' AND pol.polroles = ARRAY[0::oid]
        AND pg_catalog.pg_get_expr(pol.polqual, pol.polrelid) = v_expr
        AND pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid) = v_expr
    ) THEN
      EXECUTE format('DROP POLICY IF EXISTS brainfs_workspace_isolation_strict ON %I.%I', v_schema, v_rec.relname);
      EXECUTE format(
        'CREATE POLICY brainfs_workspace_isolation_strict ON %I.%I AS RESTRICTIVE '
        'USING (workspace_id = NULLIF(pg_catalog.current_setting(''app.workspace_id'', true), '''')) '
        'WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting(''app.workspace_id'', true), ''''))',
        v_schema, v_rec.relname);
    END IF;
    EXECUTE format('REVOKE ALL ON TABLE %I.%I FROM PUBLIC', v_schema, v_rec.relname);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I.%I TO brainfs_app', v_schema, v_rec.relname);
    IF p_caller_role <> 'brainfs_admin' THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I.%I TO %I', v_schema, v_rec.relname, p_caller_role);
    END IF;

    FOR v_seq IN
      SELECT s.relname
      FROM pg_catalog.pg_depend d
      JOIN pg_catalog.pg_class s ON s.oid = d.objid AND s.relkind = 'S'
      WHERE d.refobjid = v_rec.oid AND d.classid = 'pg_catalog.pg_class'::regclass AND d.deptype IN ('a', 'i')
    LOOP
      EXECUTE format('REVOKE ALL ON SEQUENCE %I.%I FROM PUBLIC', v_schema, v_seq);
      EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %I.%I TO brainfs_app', v_schema, v_seq);
      IF p_caller_role <> 'brainfs_admin' THEN
        EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %I.%I TO %I', v_schema, v_seq, p_caller_role);
      END IF;
    END LOOP;
  END LOOP;

  -- 8. Global blobs and blob pins: no row-level security (content deduplicates across
  -- workspaces, and a pin scope spans workspaces), and no role other than brainfs_admin keeps
  -- any table or column privilege. Only the _brainfs_definer_* helpers reach them.
  FOR v_glob IN
    SELECT c.oid, c.relname, c.relrowsecurity, c.relforcerowsecurity
    FROM pg_catalog.pg_class c
    WHERE c.relnamespace = v_ns AND c.relkind IN ('r', 'p') AND c.relname IN ('fs_blobs', 'fs_blob_pins')
  LOOP
    IF v_glob.relforcerowsecurity THEN
      EXECUTE format('ALTER TABLE %I.%I NO FORCE ROW LEVEL SECURITY', v_schema, v_glob.relname);
    END IF;
    IF v_glob.relrowsecurity THEN
      EXECUTE format('ALTER TABLE %I.%I DISABLE ROW LEVEL SECURITY', v_schema, v_glob.relname);
    END IF;
    EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I.%I FROM PUBLIC', v_schema, v_glob.relname);
    FOR v_role IN
      SELECT DISTINCT r.rolname
      FROM pg_catalog.pg_class c
      CROSS JOIN LATERAL (
        SELECT a.grantee FROM aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
        UNION
        SELECT ca.grantee
        FROM pg_catalog.pg_attribute att
        CROSS JOIN LATERAL aclexplode(att.attacl) ca
        WHERE att.attrelid = c.oid AND att.attnum > 0 AND NOT att.attisdropped AND att.attacl IS NOT NULL
      ) g
      JOIN pg_catalog.pg_roles r ON r.oid = g.grantee
      WHERE c.oid = v_glob.oid AND r.rolname <> 'brainfs_admin'
    LOOP
      -- A table-level REVOKE also removes every column-level grant of that role.
      EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I.%I FROM %I', v_schema, v_glob.relname, v_role);
    END LOOP;
  END LOOP;

  PERFORM pg_catalog.set_config('role', v_prev_role, true);
  RETURN true;
END;
$$;
