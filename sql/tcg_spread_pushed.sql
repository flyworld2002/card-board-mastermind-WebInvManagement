-- Cards already pushed to inventory pick up the shipping + tax share of cards that were refunded afterwards (applied 2026-12-03).
--
-- While nothing is refunded, every card of an order keeps its own share of the order's shipping + tax (sql/tcg_stage_spread_refund.sql).
-- Staged rows that are not pushed yet are re-priced by themselves when a refund is recorded. Cards that were pushed already
-- keep the cost they were pushed with, so the refunded cards' share has to be added to them by hand, here:
--   tcg_spread_preview(order)   how much is still to be added: the shipping + tax that the pushed cards should carry once the
--                               refunded value (V) is out of the base, minus what was added before (adjustments noted 'spread:')
--   tcg_spread_to_inventory()   adds it to the order's inventory lots in proportion to their cost; logged in tcg_cost_adjustments
--                               so tcg_undo_cost_adjustment (sql/tcg_refund_inventory.sql) restores the old costs.
-- Added extra for the pushed cards (price P) = shipping+tax * P * V / (base * (base - V)).

CREATE OR REPLACE FUNCTION public.tcg_spread_preview(p_order text) RETURNS jsonb
LANGUAGE plpgsql STABLE AS $f$
DECLARE o tcg_orders; pu purchases; v_e numeric; v_base numeric; v_v numeric; v_p numeric; v_target numeric := 0; v_applied numeric; v_lots jsonb;
BEGIN
    SELECT * INTO o FROM tcg_orders WHERE order_number = p_order;
    IF NOT FOUND THEN RETURN jsonb_build_object('remaining', 0); END IF;
    SELECT * INTO pu FROM purchases WHERE reference_id = p_order AND source = 'tcgplayer' ORDER BY created_at DESC LIMIT 1;
    IF NOT FOUND THEN RETURN jsonb_build_object('remaining', 0); END IF;
    v_e := COALESCE(o.shipping, 0) + COALESCE(o.tax, 0);
    SELECT COALESCE(NULLIF(o.subtotal, 0), SUM(unit_price * quantity)) INTO v_base FROM tcg_order_lines WHERE order_number = p_order;
    v_v := _tcg_refunded_value(p_order);
    SELECT COALESCE(SUM(ln.unit_price * s.quantity), 0) INTO v_p
      FROM tcg_staged_lines sl JOIN staging s ON s.id = sl.staging_id JOIN tcg_order_lines ln ON ln.id = sl.line_id
     WHERE sl.order_number = p_order AND s.status = 'processed';
    IF v_e > 0 AND v_v > 0 AND v_base - v_v > 0 THEN v_target := round(v_e * v_p * v_v / (v_base * (v_base - v_v)), 2); END IF;
    SELECT COALESCE(SUM(refund_amount), 0) INTO v_applied FROM tcg_cost_adjustments WHERE order_number = p_order AND note LIKE 'spread:%' AND undone_at IS NULL;
    SELECT COALESCE(jsonb_agg(jsonb_build_object('id', i.id, 'quantity', i.quantity, 'quantity_sold', i.quantity_sold, 'cost_basis', i.cost_basis,
                  'name', cm.name, 'number', cm.card_number) ORDER BY cm.name), '[]'::jsonb)
      INTO v_lots FROM inventory i JOIN card_master cm ON cm.id = i.card_id WHERE i.purchase_id = pu.id;
    RETURN jsonb_build_object('extras', v_e, 'base', v_base, 'refunded_value', v_v, 'pushed_value', v_p, 'target', v_target,
                              'applied', v_applied, 'remaining', CASE WHEN v_target - v_applied >= 0.02 THEN v_target - v_applied ELSE 0 END, 'lots', v_lots);
END $f$;

CREATE OR REPLACE FUNCTION public.tcg_spread_to_inventory(p_order text, p_amount numeric) RETURNS jsonb
LANGUAGE plpgsql AS $f$
DECLARE pv jsonb; pu purchases; adj uuid; tot numeric; v_cents integer; v_used integer := 0; v_rest integer; lot record; n integer := 0; v_total numeric; v_actual numeric;
BEGIN
    pv := tcg_spread_preview(p_order);
    IF p_amount IS NULL OR p_amount <= 0 OR p_amount > (pv->>'remaining')::numeric + 0.005 THEN
        RAISE EXCEPTION 'Amount must be between 0.01 and % (what is still to spread)', pv->>'remaining';
    END IF;
    SELECT * INTO pu FROM purchases WHERE reference_id = p_order AND source = 'tcgplayer' ORDER BY created_at DESC LIMIT 1;
    SELECT SUM(cost_basis * quantity) INTO tot FROM inventory WHERE purchase_id = pu.id AND quantity > 0;
    IF COALESCE(tot, 0) <= 0 THEN RAISE EXCEPTION 'The cards of this order have no cost to add to'; END IF;
    v_cents := round(p_amount * 100);
    -- whole cents per card (in proportion to its cost), then the leftover cents go to the cards with the biggest remainders
    CREATE TEMP TABLE _spread_tmp ON COMMIT DROP AS
        SELECT i.id, i.quantity, i.cost_basis,
               floor(v_cents * i.cost_basis / tot)::integer AS cents,
               (v_cents * i.cost_basis / tot) - floor(v_cents * i.cost_basis / tot) AS frac
          FROM inventory i WHERE i.purchase_id = pu.id AND i.quantity > 0;
    SELECT COALESCE(SUM(cents * quantity), 0) INTO v_used FROM _spread_tmp;
    v_rest := v_cents - v_used;
    FOR lot IN SELECT id, quantity FROM _spread_tmp ORDER BY frac DESC, cost_basis DESC LOOP
        EXIT WHEN v_rest <= 0;
        IF lot.quantity <= v_rest THEN UPDATE _spread_tmp SET cents = cents + 1 WHERE id = lot.id; v_rest := v_rest - lot.quantity; END IF;
    END LOOP;
    SELECT COALESCE(SUM(cents * quantity), 0) / 100.0 INTO v_actual FROM _spread_tmp;
    IF v_actual <= 0 THEN DROP TABLE _spread_tmp; RAISE EXCEPTION 'Too little to add to any card'; END IF;
    INSERT INTO tcg_cost_adjustments (order_number, purchase_id, refund_amount, zeroed_extras, old_total_cost, new_total_cost, old_shipping, old_tax, old_other_cost, note)
    VALUES (p_order, pu.id, v_actual, false, pu.total_cost, pu.total_cost + v_actual, pu.shipping, pu.tax, pu.other_cost, 'spread: shipping/tax of refunded cards')
    RETURNING id INTO adj;
    FOR lot IN SELECT id, cost_basis, cents FROM _spread_tmp WHERE cents > 0 LOOP
        INSERT INTO tcg_cost_adjustment_lots (adjustment_id, inventory_id, old_cost_basis, new_cost_basis) VALUES (adj, lot.id, lot.cost_basis, lot.cost_basis + lot.cents / 100.0);
        UPDATE inventory SET cost_basis = lot.cost_basis + lot.cents / 100.0, updated_at = now() WHERE id = lot.id;
        n := n + 1;
    END LOOP;
    DROP TABLE _spread_tmp;
    SELECT SUM(cost_basis * quantity) INTO v_total FROM inventory WHERE purchase_id = pu.id;
    UPDATE purchases SET total_cost = v_total WHERE id = pu.id;
    UPDATE tcg_cost_adjustments SET new_total_cost = v_total WHERE id = adj;
    RETURN jsonb_build_object('adjustment_id', adj, 'lots', n, 'added', v_actual, 'new_total', v_total);
END $f$;

REVOKE EXECUTE ON FUNCTION public.tcg_spread_preview(text) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.tcg_spread_to_inventory(text, numeric) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tcg_spread_preview(text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.tcg_spread_to_inventory(text, numeric) TO authenticated;
