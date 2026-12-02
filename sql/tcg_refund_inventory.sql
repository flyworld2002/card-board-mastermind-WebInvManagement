-- Apply a TCGplayer refund to the inventory cost of that order's cards (2026-12-02).
--
-- When an order was refunded AFTER its cards were imported to inventory (e.g. TCGplayer refunded the whole order),
-- the cards' cost must come down or profit is understated. The Incoming order detail has "Refund -> inventory cost":
-- it lists the order's inventory lots, proposes new costs (a full refund = $0), and calls tcg_apply_refund_to_inventory.
-- Every run is logged per lot so tcg_undo_cost_adjustment can restore the old costs.
--
-- How profit gets its cost: v_inventory_landed = inventory.cost_basis + a share of the purchase's shipping + tax +
-- other_cost, and v_sales reads it, so changing cost_basis (and the purchase extras for a full refund) fixes the
-- profit of both the cards in stock and the ones already sold. Nothing on eBay, no price and no sale amount changes.

CREATE TABLE IF NOT EXISTS tcg_cost_adjustments (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    order_number   text NOT NULL REFERENCES tcg_orders(order_number) ON DELETE CASCADE,
    purchase_id    uuid NOT NULL,
    applied_at     timestamptz NOT NULL DEFAULT now(),
    refund_amount  numeric NOT NULL,                    -- what the refund was worth
    zeroed_extras  boolean NOT NULL DEFAULT false,      -- shipping/tax/other of the purchase set to 0 too
    old_total_cost numeric, new_total_cost numeric,
    old_shipping numeric, old_tax numeric, old_other_cost numeric,
    note           text,
    undone_at      timestamptz
);
CREATE TABLE IF NOT EXISTS tcg_cost_adjustment_lots (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    adjustment_id  uuid NOT NULL REFERENCES tcg_cost_adjustments(id) ON DELETE CASCADE,
    inventory_id   uuid NOT NULL,
    old_cost_basis numeric NOT NULL,
    new_cost_basis numeric NOT NULL
);
CREATE INDEX IF NOT EXISTS tcg_cost_adj_order_idx ON tcg_cost_adjustments (order_number, applied_at DESC);
CREATE INDEX IF NOT EXISTS tcg_cost_adj_lots_idx ON tcg_cost_adjustment_lots (adjustment_id);

ALTER TABLE tcg_cost_adjustments ENABLE ROW LEVEL SECURITY;
ALTER TABLE tcg_cost_adjustment_lots ENABLE ROW LEVEL SECURITY;
DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['tcg_cost_adjustments', 'tcg_cost_adjustment_lots'] LOOP
        IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = ('public.' || t)::regclass AND polname = 'authenticated only') THEN
            EXECUTE format('CREATE POLICY "authenticated only" ON public.%I FOR ALL USING (auth.role() = ''authenticated''::text)', t);
        END IF;
    END LOOP;
END $$;

-- p_lots: [{"inventory_id": "...", "new_cost": 0}, ...]. Only lots of this order's purchase, and a cost can only go down.
CREATE OR REPLACE FUNCTION public.tcg_apply_refund_to_inventory(p_order text, p_lots jsonb, p_refund numeric, p_zero_extras boolean DEFAULT false, p_note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql AS $f$
DECLARE pu purchases; adj uuid; lot record; inv inventory; n integer := 0; v_new_total numeric;
BEGIN
    SELECT * INTO pu FROM purchases WHERE reference_id = p_order AND source = 'tcgplayer' ORDER BY created_at DESC LIMIT 1;
    IF NOT FOUND THEN RAISE EXCEPTION 'This order has no purchase in inventory yet'; END IF;
    IF p_refund IS NULL OR p_refund <= 0 THEN RAISE EXCEPTION 'The refund amount must be more than 0'; END IF;
    IF jsonb_typeof(p_lots) <> 'array' OR jsonb_array_length(p_lots) = 0 THEN RAISE EXCEPTION 'Pick at least one inventory lot'; END IF;
    v_new_total := GREATEST(COALESCE(pu.total_cost, 0) - p_refund, 0);
    INSERT INTO tcg_cost_adjustments (order_number, purchase_id, refund_amount, zeroed_extras, old_total_cost, new_total_cost, old_shipping, old_tax, old_other_cost, note)
    VALUES (p_order, pu.id, p_refund, p_zero_extras, pu.total_cost, v_new_total, pu.shipping, pu.tax, pu.other_cost, p_note) RETURNING id INTO adj;
    FOR lot IN SELECT (e->>'inventory_id')::uuid AS inventory_id, (e->>'new_cost')::numeric AS new_cost FROM jsonb_array_elements(p_lots) e LOOP
        SELECT * INTO inv FROM inventory WHERE id = lot.inventory_id FOR UPDATE;
        IF NOT FOUND OR inv.purchase_id <> pu.id THEN RAISE EXCEPTION 'A lot does not belong to this order'; END IF;
        IF lot.new_cost IS NULL OR lot.new_cost < 0 OR lot.new_cost > inv.cost_basis THEN
            RAISE EXCEPTION 'The new cost must be between 0 and the current cost (%)', inv.cost_basis;
        END IF;
        INSERT INTO tcg_cost_adjustment_lots (adjustment_id, inventory_id, old_cost_basis, new_cost_basis) VALUES (adj, inv.id, inv.cost_basis, lot.new_cost);
        UPDATE inventory SET cost_basis = lot.new_cost, updated_at = now() WHERE id = inv.id;
        n := n + 1;
    END LOOP;
    UPDATE purchases SET total_cost = v_new_total,
           shipping = CASE WHEN p_zero_extras THEN 0 ELSE shipping END, tax = CASE WHEN p_zero_extras THEN 0 ELSE tax END,
           other_cost = CASE WHEN p_zero_extras THEN 0 ELSE other_cost END
    WHERE id = pu.id;
    RETURN jsonb_build_object('adjustment_id', adj, 'lots', n, 'old_total', pu.total_cost, 'new_total', v_new_total);
END $f$;

CREATE OR REPLACE FUNCTION public.tcg_undo_cost_adjustment(p_id uuid) RETURNS jsonb
LANGUAGE plpgsql AS $f$
DECLARE a tcg_cost_adjustments; n integer;
BEGIN
    SELECT * INTO a FROM tcg_cost_adjustments WHERE id = p_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Adjustment not found'; END IF;
    IF a.undone_at IS NOT NULL THEN RAISE EXCEPTION 'This adjustment was already undone'; END IF;
    UPDATE inventory i SET cost_basis = l.old_cost_basis, updated_at = now()
    FROM tcg_cost_adjustment_lots l WHERE l.adjustment_id = a.id AND i.id = l.inventory_id;
    GET DIAGNOSTICS n = ROW_COUNT;
    UPDATE purchases SET total_cost = a.old_total_cost, shipping = a.old_shipping, tax = a.old_tax, other_cost = a.old_other_cost WHERE id = a.purchase_id;
    UPDATE tcg_cost_adjustments SET undone_at = now() WHERE id = a.id;
    RETURN jsonb_build_object('lots', n);
END $f$;

REVOKE EXECUTE ON FUNCTION public.tcg_apply_refund_to_inventory(text, jsonb, numeric, boolean, text) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.tcg_undo_cost_adjustment(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.tcg_apply_refund_to_inventory(text, jsonb, numeric, boolean, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.tcg_undo_cost_adjustment(uuid) TO authenticated;
