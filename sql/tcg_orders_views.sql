-- TCGplayer order tracker views (applied 2026-11-26). Both run with the caller's rights
-- (security_invoker) so the table policies in tcg_orders.sql still apply.

-- Cards on order, per variant: bought and NOT IN INVENTORY YET (updated 2026-11-30, Fei: "received" does not matter,
-- a card counts until it is pushed into inventory, so nothing can be bought twice while an order sits in Staging Review).
-- Counted until the line's Staging Review row is pushed (processed) or skipped. Orders the old importer already put in
-- the system (received_by 'auto_system') and cancelled orders never count. Only lines matched to an exact variant count.
CREATE OR REPLACE VIEW v_tcg_on_order WITH (security_invoker = true) AS
SELECT l.variant_id,
       SUM(l.quantity)::integer AS on_order_qty,
       COUNT(DISTINCT o.order_number)::integer AS order_count,
       MIN(o.est_delivery) AS next_est_delivery,
       ARRAY_AGG(DISTINCT o.order_number) AS order_numbers
FROM tcg_order_lines l
JOIN tcg_orders o ON o.order_number = l.order_number
WHERE o.status <> 'cancelled' AND l.variant_id IS NOT NULL
  AND COALESCE(o.received_by, '') <> 'auto_system'
  AND NOT EXISTS (SELECT 1 FROM tcg_staged_lines sl JOIN staging s ON s.id = sl.staging_id
                  WHERE sl.line_id = l.id AND s.status IN ('processed', 'skipped'))
GROUP BY l.variant_id;

-- Orders that need a look. Ages count from the order date (TCGplayer shows no ship date).
--   no_tracking_14d   shipped without tracking and ordered 14+ days ago
--   not_confirmed_7d  "Shipping Not Confirmed" and ordered 7+ days ago
--   past_estimate     the estimated delivery date (carrier's if known, else TCGplayer's) has passed and the order is still open
--   carrier_delivered the carrier says it was delivered but it is not marked received (updated 2026-11-26)
CREATE OR REPLACE VIEW v_tcg_order_alerts WITH (security_invoker = true) AS
WITH t AS (SELECT (now() AT TIME ZONE 'America/New_York')::date AS today)
SELECT o.order_number, a.alert_type, a.days
FROM tcg_orders o CROSS JOIN t
CROSS JOIN LATERAL (VALUES
    ('no_tracking_14d',  CASE WHEN o.status = 'shipped_no_tracking' AND t.today - o.ordered_on >= 14 THEN t.today - o.ordered_on END),
    ('not_confirmed_7d', CASE WHEN o.status = 'not_shipped' AND t.today - o.ordered_on >= 7 THEN t.today - o.ordered_on END),
    ('past_estimate',    CASE WHEN o.status <> 'cancelled' AND COALESCE(o.carrier_est_delivery, o.est_delivery) < t.today THEN t.today - COALESCE(o.carrier_est_delivery, o.est_delivery) END),
    ('carrier_delivered', CASE WHEN o.carrier_delivered_on IS NOT NULL THEN t.today - o.carrier_delivered_on END)
) AS a(alert_type, days)
WHERE o.received_at IS NULL AND o.status <> 'cancelled' AND a.days IS NOT NULL;
