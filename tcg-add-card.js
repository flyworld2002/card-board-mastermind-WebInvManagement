// tcg-add-card.js
// "Add a card" in Staging Review for a TCGplayer order: the seller put in a card that was not on the order (a freebie).
// Pick the card with the same picker used for linking (search, New version, New card), then quantity, condition and cost
// (default $0.00: a free card carries no share of the shipping/tax). It lands in the order's staging batch as an approved row.
// SQL: sql/tcg_stage_spread.sql (tcg_add_free_card).

import { supabase } from './shared.js';
import { mountCardPicker } from './card-link-picker.js';

const esc = (s) => (s ?? '').toString()
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const CONDITIONS = ['Near Mint', 'Lightly Played', 'Moderately Played', 'Heavily Played', 'Damaged'];

export async function openAddFreeCard(orderNumber, seller, onDone) {
    if (document.getElementById('free-card-modal')) return;
    const overlay = document.createElement('div');
    overlay.id = 'free-card-modal';
    overlay.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.65); display:flex; align-items:center; justify-content:center; z-index:900;';
    overlay.innerHTML = `
        <div style="background:var(--bg); border:1px solid var(--border); border-radius:10px; width:min(820px, 96vw); max-height:92vh; display:flex; flex-direction:column;">
            <div style="display:flex; align-items:center; padding:8px 14px; border-bottom:1px solid var(--border);">
                <strong>Add a card to ${esc(seller || 'this')} order</strong>
                <button class="btn" id="fc-x" style="margin-left:auto;" title="Close (Esc)">✕</button>
            </div>
            <div id="fc-body" style="overflow:auto; padding:12px 18px 18px;"></div>
        </div>`;
    document.body.appendChild(overlay);
    const body = overlay.querySelector('#fc-body');
    const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey); };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
    overlay.querySelector('#fc-x').addEventListener('click', close);

    const pick = () => {
        body.innerHTML = `<p style="font-size:12px; color:var(--text-secondary); margin:0 0 8px;">The seller included a card that was not on the order. Find it, then say how many and what condition.</p><div id="fc-picker"></div>`;
        mountCardPicker(body.querySelector('#fc-picker'), {
            heading: 'Add <strong>a card the seller included</strong>: pick the exact card version',
            linkLabel: 'Choose',
            what: 'the extra card', name: '', number: '', want: { foil_type: 'non_holo' },
            onClose: close,
            onLink: async (variantId) => { await details(variantId); return true; },
        });
    };

    const details = async (variantId) => {
        const { data } = await supabase.from('v_card_variants').select('card_name, set_name, card_number, foil_label, pattern_label, texture_label, material_label, size_label, stamp_label, source_label').eq('variant_id', variantId).maybeSingle();
        const label = data ? `${data.card_name} #${data.card_number} · ${data.set_name} · ${[data.foil_label, data.pattern_label, data.texture_label, data.material_label, data.size_label, data.stamp_label, data.source_label].filter(Boolean).join(' · ') || 'Non-Holo'}` : 'the card';
        body.innerHTML = `
            <div style="font-size:13px; margin-bottom:10px;"><strong>${esc(label)}</strong></div>
            <div style="display:flex; gap:14px; flex-wrap:wrap; align-items:end; font-size:13px;">
                <label>How many<br><input type="number" id="fc-qty" min="1" value="1" style="width:70px;" /></label>
                <label>Condition<br><select id="fc-cond">${CONDITIONS.map(c => `<option>${c}</option>`).join('')}</select></label>
                <label>Cost each $<br><input type="number" id="fc-cost" min="0" step="0.01" value="0.00" style="width:90px;" /></label>
                <label style="flex:1; min-width:180px;">Note<br><input type="text" id="fc-note" placeholder="optional, e.g. free bonus card" style="width:100%;" /></label>
            </div>
            <div style="font-size:11px; color:var(--text-secondary); margin-top:6px;">A free card costs $0 and does not take any of the order's shipping or tax. Put a cost here only if you want it to.</div>
            <div style="display:flex; gap:8px; margin-top:12px;">
                <button class="btn btn-primary" id="fc-add">Add to this order's staging</button>
                <button class="btn" id="fc-back">Choose another card</button>
            </div>
            <div id="fc-err" style="font-size:12px; color:var(--danger); min-height:16px; margin-top:6px;"></div>`;
        body.querySelector('#fc-back').addEventListener('click', pick);
        body.querySelector('#fc-add').addEventListener('click', async (e) => {
            e.target.disabled = true;
            const { error } = await supabase.rpc('tcg_add_free_card', {
                p_order: orderNumber, p_variant_id: variantId, p_qty: Number(body.querySelector('#fc-qty').value),
                p_condition: body.querySelector('#fc-cond').value, p_cost: Number(body.querySelector('#fc-cost').value) || 0,
                p_note: body.querySelector('#fc-note').value.trim() || null });
            if (error) { body.querySelector('#fc-err').textContent = error.message; e.target.disabled = false; return; }
            close();
            await onDone?.();
        });
    };
    pick();
}
