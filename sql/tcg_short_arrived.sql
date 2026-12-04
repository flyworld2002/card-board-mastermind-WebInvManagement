-- "It arrived": a card that was marked missing (Short) showed up after all (applied 2026-12-04).
--
-- Same idea as tcg_put_back_held: it goes back to the SAME order and the order's ORIGINAL staging batch.
--   * its staging row is not pushed yet and nothing was refunded for it -> in place: the missing count goes down and the row gets
--     the card back (same cost, prices follow the order's shipping/tax spread as before).
--   * otherwise (the row was pushed with the other cards, or a refund was received) -> a new row in the same batch,
--     cost = the row's cost minus what was refunded per missing card (never below 0).
-- Either way the line's missing count goes down by the quantity that arrived, so it leaves the Missing cards list when none are left.

CREATE OR REPLACE FUNCTION public.tcg_short_arrived(p_staging_id uuid, p_qty integer DEFAULT 1) RETURNS jsonb
LANGUAGE plpgsql AS $f$
DECLARE l tcg_staged_lines; s staging; v_ref numeric; v_unit_ref numeric; v_new uuid; v_cost numeric;
BEGIN
    IF p_qty IS NULL OR p_qty < 1 THEN RAISE EXCEPTION 'At least 1 card'; END IF;
    SELECT * INTO l FROM tcg_staged_lines WHERE staging_id = p_staging_id FOR UPDATE;
    IF NOT FOUND OR l.short_qty < 1 THEN RAISE EXCEPTION 'No missing cards on that line'; END IF;
    IF p_qty > l.short_qty THEN RAISE EXCEPTION 'Only % card(s) are marked missing on this line', l.short_qty; END IF;
    SELECT * INTO s FROM staging WHERE id = p_staging_id FOR UPDATE;
    SELECT COALESCE(SUM(a.amount), 0) INTO v_ref FROM tcg_refund_allocations a WHERE a.line_id = l.line_id AND a.kind = 'short';

    IF s.status <> 'processed' AND v_ref = 0 THEN
        UPDATE tcg_staged_lines SET short_qty = short_qty - p_qty,
               short_resolved_at = CASE WHEN short_qty - p_qty = 0 THEN NULL ELSE short_resolved_at END,
               short_resolution  = CASE WHEN short_qty - p_qty = 0 THEN NULL ELSE short_resolution END
         WHERE staging_id = p_staging_id;
        PERFORM _tcg_recompute(p_staging_id);
        RETURN jsonb_build_object('batch_id', s.import_batch, 'staging_id', p_staging_id, 'in_place', true);
    END IF;

    v_unit_ref := v_ref / l.short_qty;
    v_cost := GREATEST(s.price - v_unit_ref, 0);
    INSERT INTO staging (import_batch, order_number, order_date, source, card_name, set_name, condition, foil_type, foil_pattern, texture,
                         material, size, stamp_type, source_type, quantity, price, card_id, match_status, status, notes, card_number)
    VALUES (s.import_batch, s.order_number, s.order_date, 'tcgplayer', s.card_name, s.set_name, s.condition, s.foil_type, s.foil_pattern, s.texture,
            s.material, s.size, s.stamp_type, s.source_type, p_qty, v_cost, s.card_id,
            CASE WHEN s.card_id IS NOT NULL THEN 'matched' ELSE 'not_found' END,
            CASE WHEN s.card_id IS NOT NULL THEN 'approved' ELSE 'pending' END,
            'Arrived after it was marked missing. Check the condition before pushing.', s.card_number)
    RETURNING id INTO v_new;
    UPDATE tcg_staged_lines SET short_qty = short_qty - p_qty,
           short_resolved_at = CASE WHEN short_qty - p_qty = 0 THEN NULL ELSE short_resolved_at END,
           short_resolution  = CASE WHEN short_qty - p_qty = 0 THEN NULL ELSE short_resolution END
     WHERE staging_id = p_staging_id;
    RETURN jsonb_build_object('batch_id', s.import_batch, 'staging_id', v_new, 'in_place', false);
END $f$;

REVOKE EXECUTE ON FUNCTION public.tcg_short_arrived(uuid, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tcg_short_arrived(uuid, integer) TO authenticated;
