-- BFS-51 R5: app_glob_matches treats `**` as "any directories" only when it is a whole path
-- segment, as the Rust matcher (globset, literal_separator) does. Elsewhere, as in `a**` or `?**`,
-- `**` is `*`: it matches inside one segment and never crosses `/`. Before this fix the SQL twin
-- let such a pattern cross `/`, so a claim like `a**` blocked `ab/c` on Postgres and not in memory.
CREATE OR REPLACE FUNCTION app_glob_matches(
  p_pattern text,
  p_abs_path text
) RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_norm_pat text;
  v_norm_path text;
  v_rx text := '^';
  v_i integer := 1;
  v_len integer;
  v_ch text;
  v_next text;
  v_brace_depth integer := 0;
  v_in_class boolean := false;
BEGIN
  v_norm_pat := CASE WHEN left(p_pattern, 1) = '/' THEN p_pattern ELSE '/' || p_pattern END;
  v_norm_path := CASE WHEN left(p_abs_path, 1) = '/' THEN p_abs_path ELSE '/' || p_abs_path END;

  IF right(v_norm_pat, 3) = '/**'
     AND position('{' IN left(v_norm_pat, length(v_norm_pat) - 3)) = 0
     AND position('*' IN left(v_norm_pat, length(v_norm_pat) - 3)) = 0
     AND position('?' IN left(v_norm_pat, length(v_norm_pat) - 3)) = 0
     AND position('[' IN left(v_norm_pat, length(v_norm_pat) - 3)) = 0 THEN
    IF v_norm_path = left(v_norm_pat, length(v_norm_pat) - 3)
       OR left(v_norm_path, length(v_norm_pat) - 2) = left(v_norm_pat, length(v_norm_pat) - 2) THEN
      RETURN true;
    END IF;
  END IF;

  v_len := length(v_norm_pat);
  WHILE v_i <= v_len LOOP
    v_ch := substr(v_norm_pat, v_i, 1);
    v_next := CASE WHEN v_i < v_len THEN substr(v_norm_pat, v_i + 1, 1) ELSE '' END;

    IF v_in_class THEN
      IF v_ch = ']' THEN
        v_in_class := false;
        v_rx := v_rx || ']';
      ELSIF v_ch = '\' AND v_i < v_len THEN
        v_rx := v_rx || '\' || v_next;
        v_i := v_i + 1;
      ELSE
        v_rx := v_rx || v_ch;
      END IF;
      v_i := v_i + 1;
    ELSIF v_ch = '\' AND v_i < v_len THEN
      v_rx := v_rx || '\' || v_next;
      v_i := v_i + 2;
    ELSIF v_ch = '[' THEN
      v_in_class := true;
      IF v_next = '!' OR v_next = '^' THEN
        v_rx := v_rx || '[^/';
        v_i := v_i + 2;
      ELSE
        v_rx := v_rx || '[';
        v_i := v_i + 1;
      END IF;
    ELSIF v_ch = '{' THEN
      v_brace_depth := v_brace_depth + 1;
      v_rx := v_rx || '(';
      v_i := v_i + 1;
    ELSIF v_ch = '}' AND v_brace_depth > 0 THEN
      v_brace_depth := v_brace_depth - 1;
      v_rx := v_rx || ')';
      v_i := v_i + 1;
    ELSIF v_ch = ',' AND v_brace_depth > 0 THEN
      v_rx := v_rx || '|';
      v_i := v_i + 1;
    ELSIF v_ch = '*' AND v_next = '*' THEN
      IF substr(v_norm_pat, v_i - 1, 1) <> '/'
         OR (v_i + 2 <= v_len AND substr(v_norm_pat, v_i + 2, 1) <> '/') THEN
        -- Not a whole segment (`a**`, `**a`): the same as `*`.
        v_rx := v_rx || '[^/]*';
        v_i := v_i + 2;
      ELSIF v_i + 2 <= v_len THEN
        v_rx := v_rx || '(?:.*/)?';
        v_i := v_i + 3;
      ELSE
        v_rx := v_rx || '.*';
        v_i := v_i + 2;
      END IF;
    ELSIF v_ch = '*' THEN
      v_rx := v_rx || '[^/]*';
      v_i := v_i + 1;
    ELSIF v_ch = '?' THEN
      v_rx := v_rx || '[^/]';
      v_i := v_i + 1;
    ELSIF v_ch IN ('.', '+', '(', ')', '{', '}', '^', '$', '|', '\') THEN
      v_rx := v_rx || '\' || v_ch;
      v_i := v_i + 1;
    ELSE
      v_rx := v_rx || v_ch;
      v_i := v_i + 1;
    END IF;
  END LOOP;
  v_rx := v_rx || '$';
  RETURN v_norm_path ~ v_rx;
END;
$$;


-- BFS-51 R5: a symlink target with more than one trailing '/' (`a//`) holds an empty segment, which
-- the Rust check refuses. The SQL twin stripped every trailing '/' and accepted it; it now strips one.
CREATE OR REPLACE FUNCTION app_is_valid_rel_symlink(
  p_link_rel_path text,
  p_target text
) RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_depth integer := 0;
  v_seg text;
  v_parent text;
  v_clean_target text;
  v_seen_normal boolean := false;
  v_seg_count integer := 0;
BEGIN
  IF p_target IS NULL OR p_target = '' OR left(p_target, 1) = '/' THEN
    RETURN false;
  END IF;

  v_clean_target := regexp_replace(p_target, '/$', '');
  IF v_clean_target = '' THEN
    RETURN false;
  END IF;

  IF position('/' IN p_link_rel_path) > 0 THEN
    v_parent := regexp_replace(p_link_rel_path, '/[^/]+$', '');
    FOREACH v_seg IN ARRAY string_to_array(v_parent, '/')
    LOOP
      IF v_seg <> '' AND v_seg <> '.' THEN
        v_depth := v_depth + 1;
      END IF;
    END LOOP;
  END IF;

  FOREACH v_seg IN ARRAY string_to_array(v_clean_target, '/')
  LOOP
    IF v_seg = '' OR v_seg = '.' THEN
      RETURN false;
    ELSIF v_seg = '..' THEN
      IF v_seen_normal OR v_depth <= 0 THEN
        RETURN false;
      END IF;
      v_depth := v_depth - 1;
    ELSE
      v_seen_normal := true;
      v_depth := v_depth + 1;
    END IF;
    v_seg_count := v_seg_count + 1;
  END LOOP;

  RETURN v_seg_count > 0;
END;
$$;
