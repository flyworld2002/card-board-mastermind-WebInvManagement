-- Refunds received OUTSIDE TCGplayer, e.g. the seller refunded through PayPal (applied 2026-12-02).
--
-- TCGplayer's order pages never show these, and the daily grab rewrites tcg_orders.refund_total / tcg_order_refunds from
-- those pages, so they live in their own table the grab never touches. The Incoming order detail's
-- "Refund -> inventory cost" window adds them (amount, how it was paid, date, note) and counts them with TCGplayer's
-- refund when it works out how much is left to apply to the inventory cost (sql/tcg_refund_inventory.sql).

CREATE TABLE IF NOT EXISTS tcg_external_refunds (
    id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    order_number  text NOT NULL REFERENCES tcg_orders(order_number) ON DELETE CASCADE,
    amount        numeric NOT NULL CHECK (amount > 0),
    method        text NOT NULL DEFAULT 'paypal' CHECK (method IN ('paypal', 'venmo', 'check', 'cash', 'other')),
    received_on   date NOT NULL DEFAULT current_date,
    note          text,
    applies_to    text NOT NULL DEFAULT 'inventory' CHECK (applies_to IN ('inventory', 'none')),   -- 'none': the refund was for a card that is not in inventory (e.g. returned), so no inventory cost changes
    created_at    timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE tcg_external_refunds ADD COLUMN IF NOT EXISTS applies_to text NOT NULL DEFAULT 'inventory' CHECK (applies_to IN ('inventory', 'none'));
CREATE INDEX IF NOT EXISTS tcg_external_refunds_order_idx ON tcg_external_refunds (order_number);

ALTER TABLE tcg_external_refunds ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.tcg_external_refunds'::regclass AND polname = 'authenticated only') THEN
        CREATE POLICY "authenticated only" ON public.tcg_external_refunds FOR ALL USING (auth.role() = 'authenticated'::text);
    END IF;
END $$;
