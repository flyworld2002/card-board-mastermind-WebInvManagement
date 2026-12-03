-- Refresh a staged order from its order lines' CURRENT card links (applied 2026-12-03).
--
-- An order opened in Staging Review before all its cards were linked keeps the card/version it was staged with. Linking a
-- product afterwards already updates the rows of other orders, but a link changed later (a different version, a new
-- stamped version...) does not reach rows staged earlier. tcg_resync_staging(order) copies the line's linked card and
-- version (foil, pattern, texture, material, size, stamp, source) onto every staging row of that order that is not pushed yet.
-- Rows that are not linked, and rows already pushed, are left alone. Quantity, cost and condition are not touched.

CREATE OR REPLACE FUNCTION public.tcg_resync_staging(p_order text) RETURNS jsonb
LANGUAGE plpgsql AS $f$
DECLARE n integer;
BEGIN
    UPDATE staging s SET card_id = l.card_id, match_status = 'matched',
           status = CASE WHEN s.status = 'pending' THEN 'approved' ELSE s.status END,
           foil_type = v.foil_type, foil_pattern = v.foil_pattern, texture = v.texture, material = v.material,
           size = v.size, stamp_type = v.stamp_type, source_type = v.source_type, updated_at = now()
      FROM tcg_staged_lines sl
      JOIN tcg_order_lines l ON l.id = sl.line_id
      JOIN card_variants v ON v.id = l.variant_id
     WHERE sl.staging_id = s.id AND sl.order_number = p_order AND s.status <> 'processed'
       AND l.match_status = 'matched'
       AND (s.card_id IS DISTINCT FROM l.card_id OR s.match_status <> 'matched'
            OR s.foil_type IS DISTINCT FROM v.foil_type OR s.foil_pattern IS DISTINCT FROM v.foil_pattern
            OR s.texture IS DISTINCT FROM v.texture OR s.material IS DISTINCT FROM v.material OR s.size IS DISTINCT FROM v.size
            OR s.stamp_type IS DISTINCT FROM v.stamp_type OR s.source_type IS DISTINCT FROM v.source_type);
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN jsonb_build_object('updated', n);
END $f$;

REVOKE EXECUTE ON FUNCTION public.tcg_resync_staging(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tcg_resync_staging(text) TO authenticated;
