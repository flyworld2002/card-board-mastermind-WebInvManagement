-- One Hold flow instead of Hold + Keep (applied 2026-12-03).
--
-- "Keep (no refund)" is now just a hold reason. Two new reasons: 'personal' (keeping it for yourself) and 'no_refund'
-- (arrived wrong but you will not chase the seller). A held card's pile follows its reasons:
--     personal / no_refund among the reasons  -> status 'kept'    = the "No refund needed" pile (off the work list and Grok's list)
--     the only reason is grading              -> status 'grading' = the Grading pile
--     anything else                           -> status 'held'    = On hold (chasing a refund)
-- The trigger below applies that whenever a card's reasons are set or edited. Cards already 'kept' (old Keep) are untouched.
-- Shipping + tax: nothing moves for any of these piles; the card keeps its own share until a refund is recorded
-- (sql/tcg_stage_spread_refund.sql).

CREATE OR REPLACE FUNCTION public._tcg_held_pile() RETURNS trigger
LANGUAGE plpgsql AS $f$
BEGIN
    IF NEW.status IN ('held', 'grading', 'kept') AND NEW.flags IS NOT NULL
       AND (TG_OP = 'INSERT' OR NEW.flags IS DISTINCT FROM OLD.flags) THEN
        IF NEW.flags && ARRAY['personal', 'no_refund']::text[] THEN
            NEW.status := 'kept';
            NEW.keep_reason := CASE WHEN 'personal' = ANY (NEW.flags) THEN 'personal' ELSE 'no_refund' END;
        ELSIF NEW.flags = ARRAY['grading']::text[] THEN
            NEW.status := 'grading'; NEW.keep_reason := NULL;
        ELSIF NEW.flags = ARRAY['kept']::text[] THEN
            NULL;                                                   -- an old Keep: leave as it is
        ELSE
            NEW.status := 'held'; NEW.keep_reason := NULL;
        END IF;
    END IF;
    RETURN NEW;
END $f$;

DROP TRIGGER IF EXISTS tcg_held_pile ON tcg_held_cards;
CREATE TRIGGER tcg_held_pile BEFORE INSERT OR UPDATE OF flags ON tcg_held_cards
    FOR EACH ROW EXECUTE FUNCTION public._tcg_held_pile();

CREATE OR REPLACE FUNCTION public.tcg_hold_cards(p_staging_id uuid, p_qty integer, p_flags text[], p_note text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql AS $f$
DECLARE l tcg_staged_lines; s staging; ln tcg_order_lines; v_kept boolean;
BEGIN
    IF p_qty < 1 THEN RAISE EXCEPTION 'Hold at least 1 card'; END IF;
    IF p_flags IS NULL OR cardinality(p_flags) = 0 THEN RAISE EXCEPTION 'Pick at least one reason'; END IF;
    IF EXISTS (SELECT 1 FROM unnest(p_flags) f WHERE f NOT IN ('wrong_condition', 'wrong_item', 'error', 'grading', 'waiting_seller', 'personal', 'no_refund')) THEN
        RAISE EXCEPTION 'Unknown reason in %', p_flags;
    END IF;
    v_kept := p_flags && ARRAY['personal', 'no_refund']::text[];
    SELECT * INTO l FROM tcg_staged_lines WHERE staging_id = p_staging_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'This staging row did not come from a TCGplayer order'; END IF;
    IF l.ordered_qty - l.short_qty - l.held_qty - l.kept_qty < p_qty THEN RAISE EXCEPTION 'Only % card(s) left on this line', l.ordered_qty - l.short_qty - l.held_qty - l.kept_qty; END IF;
    SELECT * INTO s FROM staging WHERE id = p_staging_id;
    SELECT * INTO ln FROM tcg_order_lines WHERE id = l.line_id;
    INSERT INTO tcg_held_cards (order_number, line_id, staging_id, card_id, card_name, card_number, set_label, condition_raw, unit_cost, flags, note, status)
    SELECT l.order_number, l.line_id, p_staging_id, s.card_id, s.card_name, s.card_number, s.set_name, COALESCE(ln.condition_raw, s.condition), s.price, p_flags, p_note,
           'held'                                                  -- the trigger puts it in the right pile
    FROM generate_series(1, p_qty);
    IF v_kept THEN UPDATE tcg_staged_lines SET kept_qty = kept_qty + p_qty WHERE staging_id = p_staging_id;
    ELSE UPDATE tcg_staged_lines SET held_qty = held_qty + p_qty WHERE staging_id = p_staging_id; END IF;
    PERFORM _tcg_recompute(p_staging_id);
    RETURN (SELECT jsonb_build_object('quantity', s2.quantity, 'status', s2.status, 'short_qty', l2.short_qty, 'held_qty', l2.held_qty, 'kept_qty', l2.kept_qty)
            FROM staging s2 JOIN tcg_staged_lines l2 ON l2.staging_id = s2.id WHERE s2.id = p_staging_id);
END $f$;

-- "Back to on hold" from No refund needed: drop the no-refund reasons (a card with no other reason waits on the seller)
CREATE OR REPLACE FUNCTION public.tcg_unkeep_held(p_held_id uuid) RETURNS void
LANGUAGE plpgsql AS $f$
DECLARE v text[];
BEGIN
    SELECT array_remove(array_remove(flags, 'personal'), 'no_refund') INTO v FROM tcg_held_cards WHERE id = p_held_id AND status = 'kept';
    IF NOT FOUND THEN RAISE EXCEPTION 'That card is not in the no-refund pile'; END IF;
    IF cardinality(v) = 0 THEN v := ARRAY['waiting_seller']::text[]; END IF;
    UPDATE tcg_held_cards SET status = 'held', keep_reason = NULL, flags = v WHERE id = p_held_id;
END $f$;
