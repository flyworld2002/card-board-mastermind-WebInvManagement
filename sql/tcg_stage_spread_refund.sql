-- Shipping + tax move to the other cards only WHEN THE SELLER REFUNDS (applied 2026-12-03). Replaces the "re-spread when a card
-- is marked Short" rule of sql/tcg_stage_spread.sql.
--
-- Rule: while there is no refund, everything counts: every card (short, held, kept, grading) keeps its own share of the
-- order's shipping + tax, so prices in Staging Review do not move. As soon as a refund is recorded for a card, that refund
-- (capped at the card's price) is taken out of the base the shipping + tax is spread over:
--     rate = (shipping + tax) / (order subtotal - refunded card value)
-- so the cards that are not refunded pick up the refunded card's share. A partial refund counts for its amount only.
-- Refunds counted: money allocated to a missing card (tcg_refund_allocations kind 'short' on the line) and the refund
-- amount of a held/returned card (tcg_held_cards.refund_amount). A refund of the order as a whole counts for nothing here.
-- Only staging rows that are not pushed yet are re-priced; the cards already in inventory are handled in the
-- "Refund -> inventory cost" window (sql/tcg_refund_inventory.sql).

CREATE OR REPLACE FUNCTION public._tcg_refunded_value(p_order text) RETURNS numeric
LANGUAGE sql STABLE AS $f$
    SELECT COALESCE((SELECT SUM(LEAST(w.refunded, w.owed)) FROM v_tcg_short_work w WHERE w.order_number = p_order), 0)
         + COALESCE((SELECT SUM(LEAST(h.refund_amount, COALESCE(ln.unit_price, h.refund_amount)))
                       FROM tcg_held_cards h LEFT JOIN tcg_order_lines ln ON ln.id = h.line_id
                      WHERE h.order_number = p_order AND h.status <> 'released' AND COALESCE(h.refund_amount, 0) > 0), 0)
$f$;

CREATE OR REPLACE FUNCTION public._tcg_respread(p_order text) RETURNS void
LANGUAGE plpgsql AS $f$
DECLARE o tcg_orders; v_base numeric; v_removed numeric; v_rate numeric;
BEGIN
    SELECT * INTO o FROM tcg_orders WHERE order_number = p_order;
    IF NOT FOUND THEN RETURN; END IF;
    SELECT COALESCE(NULLIF(o.subtotal, 0), SUM(unit_price * quantity)) INTO v_base FROM tcg_order_lines WHERE order_number = p_order;
    v_removed := _tcg_refunded_value(p_order);
    IF COALESCE(v_base, 0) - v_removed <= 0 THEN RETURN; END IF;                    -- everything refunded: nothing to spread over
    v_rate := (COALESCE(o.shipping, 0) + COALESCE(o.tax, 0)) / (v_base - v_removed);
    UPDATE staging s SET price = round(ln.unit_price * (1 + v_rate), 2), updated_at = now()
      FROM tcg_staged_lines sl JOIN tcg_order_lines ln ON ln.id = sl.line_id
     WHERE sl.staging_id = s.id AND sl.order_number = p_order AND s.status <> 'processed'
       AND s.price IS DISTINCT FROM round(ln.unit_price * (1 + v_rate), 2);
    UPDATE tcg_held_cards h SET unit_cost = s.price
      FROM staging s WHERE h.staging_id = s.id AND h.order_number = p_order AND h.status IN ('held', 'grading', 'kept')
       AND h.unit_cost IS DISTINCT FROM s.price;
END $f$;

-- any change to refunds re-spreads the order (insert / change / remove of an allocation, a held card's refund or status)
CREATE OR REPLACE FUNCTION public._tcg_respread_trigger() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
    PERFORM _tcg_respread(CASE WHEN TG_OP = 'DELETE' THEN OLD.order_number ELSE NEW.order_number END);
    RETURN NULL;
END $f$;

DROP TRIGGER IF EXISTS tcg_refund_alloc_respread ON tcg_refund_allocations;
CREATE TRIGGER tcg_refund_alloc_respread AFTER INSERT OR UPDATE OR DELETE ON tcg_refund_allocations
    FOR EACH ROW EXECUTE FUNCTION public._tcg_respread_trigger();
DROP TRIGGER IF EXISTS tcg_held_refund_respread ON tcg_held_cards;
CREATE TRIGGER tcg_held_refund_respread AFTER UPDATE OF refund_amount, status ON tcg_held_cards
    FOR EACH ROW EXECUTE FUNCTION public._tcg_respread_trigger();

REVOKE EXECUTE ON FUNCTION public._tcg_refunded_value(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public._tcg_refunded_value(text) TO authenticated;
