-- Seller photo gallery: only what the seller should see (applied 2026-11-29). Replaces tcg_gallery from
-- sql/tcg_order_photos.sql.
--
-- Fei: the "Missing from the package" list is his own work list, not for the seller, and the condition tags
-- ("Wrong condition", "Waiting on seller") are not for the seller either. So the public function no longer returns
-- 'missing' or 'flags' at all (not just hidden on the page: anyone with the link could otherwise read them).
-- Still returned: order number, order date, each held card's name / number / set / listed condition and its photos
-- ("Received: ..." for a wrong item), and the order photos marked Show to seller.

CREATE OR REPLACE FUNCTION public.tcg_gallery(p_token uuid)
 RETURNS jsonb
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
    SELECT jsonb_build_object(
        'order_number', o.order_number,
        'ordered_on', o.ordered_on,
        'cards', COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                'card_name', h.card_name, 'card_number', h.card_number, 'set', h.set_label,
                'condition', h.condition_raw,
                'received', CASE WHEN 'wrong_item' = ANY (h.flags) THEN NULLIF(btrim(h.note), '') END,
                'photos', (SELECT jsonb_agg(p.path ORDER BY p.created_at) FROM tcg_held_photos p WHERE p.held_id = h.id)
            ) ORDER BY h.created_at)
            FROM tcg_held_cards h
            WHERE h.order_number = o.order_number AND h.status NOT IN ('grading', 'kept') AND EXISTS (SELECT 1 FROM tcg_held_photos p2 WHERE p2.held_id = h.id)
        ), '[]'::jsonb),
        'order_photos', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('path', op.public_path, 'kind', op.kind, 'caption', op.caption) ORDER BY op.created_at)
            FROM tcg_order_photos op
            WHERE op.order_number = o.order_number AND op.show_to_seller AND op.public_path IS NOT NULL
        ), '[]'::jsonb))
    FROM tcg_orders o WHERE o.gallery_token = p_token
$function$;
