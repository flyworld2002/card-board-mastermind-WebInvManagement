-- "Put back into this order": reverse a held / grading / kept card (applied 2026-12-03). Replaces the old Release to inventory
-- (tcg_release_held, which made a new row in its own TCGP_HELD_ batch).
--
-- The card always goes back to the SAME ORDER and the order's ORIGINAL staging batch, so it shows next to the order's other
-- cards and is pushed onto the order's own purchase (push_staging_row_to_inventory finds the purchase by order number).
--   * Not refunded and its original staging row is not pushed yet -> reversed in place: the card goes back on that row
--     (quantity +1, the counters go down, prices follow the order's shipping/tax spread again). Same as before it was held.
--   * Otherwise (some refund was received, or the row was already pushed with the other cards) -> a new row in the same batch,
--     cost = the card's landed cost minus what was refunded for it (or the cost you give), condition = the card's condition.
-- The held record is kept as history: status 'released'.

CREATE OR REPLACE FUNCTION public.tcg_put_back_held(p_held_id uuid, p_cost numeric DEFAULT NULL, p_condition text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql AS $f$
DECLARE h tcg_held_cards; s staging; l tcg_staged_lines; v_batch text; v_new uuid; v_cost numeric; v_cond text;
BEGIN
    IF p_condition IS NOT NULL AND p_condition NOT IN ('Near Mint', 'Lightly Played', 'Moderately Played', 'Heavily Played', 'Damaged') THEN
        RAISE EXCEPTION 'Unknown condition %', p_condition;
    END IF;
    IF p_cost IS NOT NULL AND p_cost < 0 THEN RAISE EXCEPTION 'The cost cannot be negative'; END IF;
    SELECT * INTO h FROM tcg_held_cards WHERE id = p_held_id AND status IN ('held', 'grading', 'kept') FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'That card is not on hold'; END IF;
    SELECT * INTO s FROM staging WHERE id = h.staging_id FOR UPDATE;
    SELECT * INTO l FROM tcg_staged_lines WHERE staging_id = h.staging_id FOR UPDATE;

    -- reverse in place
    IF FOUND AND s.id IS NOT NULL AND s.status <> 'processed' AND COALESCE(h.refund_amount, 0) = 0 AND p_cost IS NULL AND p_condition IS NULL THEN
        IF l.kept_qty > 0 AND (h.status = 'kept' OR l.held_qty = 0) THEN UPDATE tcg_staged_lines SET kept_qty = GREATEST(kept_qty - 1, 0) WHERE staging_id = h.staging_id;
        ELSE UPDATE tcg_staged_lines SET held_qty = GREATEST(held_qty - 1, 0) WHERE staging_id = h.staging_id; END IF;
        UPDATE tcg_held_cards SET status = 'released', resolved_at = now() WHERE id = h.id;
        PERFORM _tcg_recompute(h.staging_id);
        RETURN jsonb_build_object('batch_id', s.import_batch, 'staging_id', h.staging_id, 'in_place', true);
    END IF;

    -- a new row in the order's original batch
    v_batch := s.import_batch;
    IF v_batch IS NULL THEN
        SELECT import_batch INTO v_batch FROM staging WHERE order_number = h.order_number AND source = 'tcgplayer' AND import_batch NOT LIKE 'TCGP_HELD_%' ORDER BY created_at LIMIT 1;
    END IF;
    IF v_batch IS NULL THEN v_batch := 'TCGP_' || to_char(now() AT TIME ZONE 'UTC', 'YYYYMMDD_HH24MISS'); END IF;
    v_cost := COALESCE(p_cost, GREATEST(COALESCE(h.unit_cost, s.price, 0) - COALESCE(h.refund_amount, 0), 0));
    v_cond := COALESCE(NULLIF(p_condition, ''), s.condition, 'Near Mint');
    INSERT INTO staging (import_batch, order_number, order_date, source, card_name, set_name, condition, foil_type, foil_pattern, texture,
                         material, size, stamp_type, source_type, quantity, price, card_id, match_status, status, notes, card_number)
    VALUES (v_batch, h.order_number, COALESCE(s.order_date, now()), 'tcgplayer', h.card_name, COALESCE(s.set_name, h.set_label),
            v_cond, s.foil_type, s.foil_pattern, s.texture, s.material, s.size, s.stamp_type, s.source_type,
            1, v_cost, h.card_id,
            CASE WHEN h.card_id IS NOT NULL THEN 'matched' ELSE 'not_found' END,
            CASE WHEN h.card_id IS NOT NULL THEN 'approved' ELSE 'pending' END,
            'Put back from hold (' || array_to_string(h.flags, ', ') || '). Check the condition before pushing.', h.card_number)
    RETURNING id INTO v_new;
    UPDATE tcg_held_cards SET status = 'released', resolved_at = now() WHERE id = h.id;
    RETURN jsonb_build_object('batch_id', v_batch, 'staging_id', v_new, 'in_place', false);
END $f$;

REVOKE EXECUTE ON FUNCTION public.tcg_put_back_held(uuid, numeric, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tcg_put_back_held(uuid, numeric, text) TO authenticated;
