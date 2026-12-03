-- Shipping + tax follow the cards that really arrived, and freebies (applied 2026-12-03). Builds on sql/tcg_stage.sql.
--
-- 1. stage_tcg_order spreads an order's shipping + tax over ALL the cards ordered (price x (1 + rate)). When a card turns
--    out to be MISSING (short), its share of the shipping would otherwise vanish from the cost of the cards you keep.
--    _tcg_respread(order) recomputes the rate over the cards that arrived: shipping + tax / (subtotal - short cards)
--    and re-prices the order's staging rows that are not pushed yet. It runs at the end of _tcg_recompute, which every
--    Short / Hold / Keep step already calls, so Staging Review's price column is always the cost with shipping + tax.
--    Held cards keep their share while held (they may be released later); their unit_cost follows the new price.
--    New orders only: rows already pushed to inventory are never touched; older staged orders keep their prices
--    until you next mark Short / Hold / Keep on them.
-- 2. tcg_add_free_card(order, variant, qty, condition, cost, note): the seller included a card that was not on the order.
--    It is added to that order's staging batch at $0 (or the cost you give) and skipped by the re-spread (no shipping share).

CREATE OR REPLACE FUNCTION public._tcg_respread(p_order text) RETURNS void
LANGUAGE plpgsql AS $f$
DECLARE o tcg_orders; v_base numeric; v_short numeric; v_rate numeric;
BEGIN
    SELECT * INTO o FROM tcg_orders WHERE order_number = p_order;
    IF NOT FOUND THEN RETURN; END IF;
    SELECT COALESCE(NULLIF(o.subtotal, 0), SUM(unit_price * quantity)) INTO v_base FROM tcg_order_lines WHERE order_number = p_order;
    SELECT COALESCE(SUM(ln.unit_price * sl.short_qty), 0) INTO v_short
      FROM tcg_staged_lines sl JOIN tcg_order_lines ln ON ln.id = sl.line_id WHERE sl.order_number = p_order;
    IF COALESCE(v_base, 0) - v_short <= 0 THEN RETURN; END IF;                       -- everything is short: nothing to spread over
    v_rate := (COALESCE(o.shipping, 0) + COALESCE(o.tax, 0)) / (v_base - v_short);
    UPDATE staging s SET price = round(ln.unit_price * (1 + v_rate), 2), updated_at = now()
      FROM tcg_staged_lines sl JOIN tcg_order_lines ln ON ln.id = sl.line_id
     WHERE sl.staging_id = s.id AND sl.order_number = p_order AND s.status <> 'processed'
       AND s.price IS DISTINCT FROM round(ln.unit_price * (1 + v_rate), 2);
    UPDATE tcg_held_cards h SET unit_cost = s.price
      FROM staging s WHERE h.staging_id = s.id AND h.order_number = p_order AND h.status IN ('held', 'grading')
       AND h.unit_cost IS DISTINCT FROM s.price;
END $f$;

-- same function as before, plus the re-spread at the end
CREATE OR REPLACE FUNCTION public._tcg_recompute(p_staging_id uuid) RETURNS void
LANGUAGE plpgsql AS $f$
DECLARE l tcg_staged_lines; s staging; q integer;
BEGIN
    SELECT * INTO l FROM tcg_staged_lines WHERE staging_id = p_staging_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'This staging row did not come from a TCGplayer order'; END IF;
    SELECT * INTO s FROM staging WHERE id = p_staging_id FOR UPDATE;
    IF s.status = 'processed' THEN RAISE EXCEPTION 'Already pushed to inventory, cannot change it here'; END IF;
    q := l.ordered_qty - l.short_qty - l.held_qty - l.kept_qty;
    IF q < 0 THEN RAISE EXCEPTION 'Short + held + kept (%) is more than the % ordered', l.short_qty + l.held_qty + l.kept_qty, l.ordered_qty; END IF;
    UPDATE staging SET quantity = GREATEST(q, 0),
        status = CASE WHEN q = 0 THEN 'skipped'
                      WHEN s.status = 'skipped' THEN (CASE WHEN s.card_id IS NOT NULL AND s.match_status = 'matched' THEN 'approved' ELSE 'pending' END)
                      ELSE s.status END,
        updated_at = now()
    WHERE id = p_staging_id;
    PERFORM _tcg_respread(l.order_number);
END $f$;

CREATE OR REPLACE FUNCTION public.tcg_add_free_card(p_order text, p_variant_id uuid, p_qty integer, p_condition text DEFAULT 'Near Mint',
                                                    p_cost numeric DEFAULT 0, p_note text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql AS $f$
DECLARE o tcg_orders; v card_variants; cm card_master; cs card_sets; v_batch text; v_id uuid;
BEGIN
    SELECT * INTO o FROM tcg_orders WHERE order_number = p_order;
    IF NOT FOUND THEN RAISE EXCEPTION 'Order % not found', p_order; END IF;
    IF p_qty IS NULL OR p_qty < 1 THEN RAISE EXCEPTION 'Add at least 1 card'; END IF;
    IF p_cost IS NULL OR p_cost < 0 THEN RAISE EXCEPTION 'The cost cannot be negative'; END IF;
    IF p_condition NOT IN ('Near Mint', 'Lightly Played', 'Moderately Played', 'Heavily Played', 'Damaged') THEN RAISE EXCEPTION 'Unknown condition %', p_condition; END IF;
    SELECT import_batch INTO v_batch FROM staging WHERE order_number = p_order AND source = 'tcgplayer' ORDER BY created_at LIMIT 1;
    IF v_batch IS NULL THEN RAISE EXCEPTION 'Open this order in Staging Review first, then add the card'; END IF;
    SELECT * INTO v FROM card_variants WHERE id = p_variant_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'Card version not found'; END IF;
    SELECT * INTO cm FROM card_master WHERE id = v.card_id;
    SELECT * INTO cs FROM card_sets WHERE id = cm.set_id;
    INSERT INTO staging (import_batch, order_number, order_date, source, card_name, set_name, condition, foil_type, foil_pattern, texture, material, size, stamp_type, source_type,
                         quantity, price, card_id, match_status, status, notes, card_number)
    VALUES (v_batch, p_order, o.ordered_on::timestamptz, 'tcgplayer', cm.name, cs.name, p_condition, v.foil_type, v.foil_pattern, v.texture, v.material, v.size, v.stamp_type, v.source_type,
            p_qty, p_cost, cm.id, 'matched', 'approved',
            'Added by hand: ' || COALESCE(NULLIF(btrim(p_note), ''), 'extra card from the seller (not on the order)') || ' | ' || cm.name || ' #' || cm.card_number,
            NULLIF(ltrim(COALESCE(cm.card_number, ''), '0'), ''))
    RETURNING id INTO v_id;
    INSERT INTO tcg_staged_lines (staging_id, order_number, line_id, ordered_qty) VALUES (v_id, p_order, NULL, p_qty);
    RETURN jsonb_build_object('staging_id', v_id, 'batch_id', v_batch);
END $f$;

REVOKE EXECUTE ON FUNCTION public._tcg_respread(text) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.tcg_add_free_card(text, uuid, integer, text, numeric, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public._tcg_respread(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.tcg_add_free_card(text, uuid, integer, text, numeric, text) TO authenticated;
