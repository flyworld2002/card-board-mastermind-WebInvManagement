// refund-inventory.js
// "Refund -> inventory cost" window (Incoming order detail): a TCGplayer refund came AFTER the order's cards were
// imported to inventory, so their cost has to come down. The window lists the order's inventory lots, proposes new
// costs (a full refund = $0), and applies them. Every run is logged per lot and can be undone.
// SQL: sql/tcg_refund_inventory.sql. Changes cost only: nothing on eBay, no prices, no sale amounts.

import { supabase } from './shared.js';

const esc = (s) => (s ?? '').toString()
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const money = (v) => `$${Number(v || 0).toFixed(2)}`;
const cents = (v) => Math.round((Number(v) + Number.EPSILON) * 100) / 100;

export async function openRefundInventory(orderNumber, onDone) {
    if (document.getElementById('refund-inv-modal')) return;
    const overlay = document.createElement('div');
    overlay.id = 'refund-inv-modal';
    overlay.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.65); display:flex; align-items:center; justify-content:center; z-index:900;';
    overlay.innerHTML = `
        <div style="background:var(--bg); border:1px solid var(--border); border-radius:10px; width:min(980px, 96vw); max-height:92vh; display:flex; flex-direction:column;">
            <div style="display:flex; align-items:center; padding:8px 14px; border-bottom:1px solid var(--border);">
                <strong>Refund → inventory cost</strong>
                <button class="btn" id="ri-x" style="margin-left:auto;" title="Close (Esc)">✕</button>
            </div>
            <div id="ri-body" style="overflow:auto; padding:12px 18px 18px;"></div>
        </div>`;
    document.body.appendChild(overlay);
    const body = overlay.querySelector('#ri-body');
    const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey); window.removeEventListener('hashchange', close); onDone?.(); };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', close);
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
    overlay.querySelector('#ri-x').addEventListener('click', close);

    const st = { order: null, purchase: null, lots: [], runs: [], msg: '', amount: 0, includeSold: true, zeroExtras: false, picked: new Set(), manual: new Map() };

    async function load() {
        const [o, p] = await Promise.all([
            supabase.from('tcg_orders').select('order_number, seller, total, refund_total, status').eq('order_number', orderNumber).single(),
            supabase.from('purchases').select('id, total_cost, shipping, tax, other_cost, card_count').eq('reference_id', orderNumber).eq('source', 'tcgplayer').order('created_at', { ascending: false }).limit(1),
        ]);
        if (o.error) throw new Error(o.error.message);
        st.order = o.data;
        st.purchase = (p.data || [])[0] || null;
        st.lots = []; st.runs = [];
        if (st.purchase) {
            const [l, r] = await Promise.all([
                supabase.from('inventory').select('id, quantity, quantity_sold, cost_basis, card_master(name, card_number)').eq('purchase_id', st.purchase.id),
                supabase.from('tcg_cost_adjustments').select('*').eq('order_number', orderNumber).order('applied_at', { ascending: false }),
            ]);
            if (l.error) throw new Error(l.error.message);
            st.lots = (l.data || []).sort((a, b) => String(a.card_master?.name).localeCompare(String(b.card_master?.name)));
            st.runs = r.data || [];
        }
        const applied = st.runs.filter(x => !x.undone_at).reduce((n, x) => n + Number(x.refund_amount), 0);
        st.applied = applied;
        st.remaining = Math.max(cents(Number(st.order.refund_total || 0) - applied), 0);
        st.amount = st.remaining;
        st.picked = new Set(st.lots.filter(x => Number(x.cost_basis) > 0).map(x => x.id));
        st.manual = new Map();
        const extras = Number(st.purchase?.shipping || 0) + Number(st.purchase?.tax || 0) + Number(st.purchase?.other_cost || 0);
        st.hasExtras = extras > 0;
        st.zeroExtras = st.hasExtras && st.amount >= Number(st.order.total || 0) - 0.005;
    }

    // proposed cost per lot: the refund is spread over the ticked lots in proportion to their cost; a refund that covers
    // all of that cost leaves $0. A cost typed by hand wins.
    function proposal() {
        const lots = st.lots.filter(x => st.picked.has(x.id) && (st.includeSold || Number(x.quantity_sold) === 0));
        const total = lots.reduce((n, x) => n + Number(x.cost_basis) * Number(x.quantity), 0);
        const out = new Map();
        for (const x of st.lots) {
            const old = Number(x.cost_basis);
            let neu = old;
            if (lots.includes(x)) neu = total > 0 && st.amount < total ? cents(old * (1 - st.amount / total)) : 0;
            if (st.manual.has(x.id)) neu = Math.min(Math.max(Number(st.manual.get(x.id)) || 0, 0), old);
            out.set(x.id, neu);
        }
        return { out, lotsTotal: total };
    }

    function draw() {
        const o = st.order;
        if (!st.purchase) {
            body.innerHTML = `<p>${esc(o.seller)} · ${esc(o.order_number)}</p><p style="color:var(--text-secondary);">This order has no purchase in inventory yet, so there is no cost to change. Open it in Staging Review and push it first.</p>`;
            return;
        }
        const { out, lotsTotal } = proposal();
        const newTotal = st.lots.reduce((n, x) => n + out.get(x.id) * Number(x.quantity), 0);
        const oldTotal = st.lots.reduce((n, x) => n + Number(x.cost_basis) * Number(x.quantity), 0);
        const soldN = st.lots.filter(x => Number(x.quantity_sold) > 0).length;
        body.innerHTML = `
            <div style="display:flex; gap:18px; flex-wrap:wrap; align-items:baseline;">
                <strong>${esc(o.seller)}</strong><span style="font-size:12px; color:var(--text-secondary);">${esc(o.order_number)}</span>
                <span style="font-size:13px;">Paid ${money(o.total)} · Refunded <strong>${money(o.refund_total)}</strong>${st.applied ? ` · already applied to cost ${money(st.applied)}` : ''}</span>
            </div>
            <p style="font-size:12px; color:var(--text-secondary); margin:6px 0 10px;">
                The refund lowers what these cards cost you. Costs change only in inventory and sales profit: nothing changes on eBay, no prices, no sale amounts.
                A full refund sets the cost to $0. A smaller one is spread over the ticked lots in proportion to their cost. You can type a different new cost on any lot.</p>
            ${st.msg ? `<div style="font-size:12px; color:var(--success); margin-bottom:6px;">${esc(st.msg)}</div>` : ''}
            ${st.remaining > 0 ? `
            <div style="display:flex; gap:14px; align-items:center; flex-wrap:wrap; font-size:13px; margin-bottom:8px;">
                <label>Refund to apply $<input type="number" id="ri-amt" step="0.01" min="0.01" max="${st.remaining.toFixed(2)}" value="${st.amount.toFixed(2)}" style="width:90px;" /></label>
                ${soldN ? `<label><input type="checkbox" id="ri-sold" ${st.includeSold ? 'checked' : ''} /> also fix cards already sold (${soldN} lot${soldN === 1 ? '' : 's'}): their past profit changes</label>` : ''}
                ${st.hasExtras ? `<label><input type="checkbox" id="ri-extras" ${st.zeroExtras ? 'checked' : ''} /> the purchase's shipping / tax were refunded too (set them to $0)</label>` : ''}
            </div>
            <div style="overflow-x:auto;"><table style="width:100%; border-collapse:collapse; font-size:13px;">
                <thead><tr style="color:var(--text-secondary);"><th></th><th style="text-align:left;">Card</th><th style="text-align:right;">Qty</th><th style="text-align:right;">Sold</th>
                    <th style="text-align:right;">Cost each now</th><th style="text-align:right;">New cost each</th></tr></thead>
                <tbody>${st.lots.map(x => {
                    const usable = st.includeSold || Number(x.quantity_sold) === 0;
                    return `<tr style="border-top:1px solid var(--border); ${usable ? '' : 'opacity:0.45;'}">
                        <td style="padding:4px 6px;"><input type="checkbox" class="ri-pick" data-id="${esc(x.id)}" ${st.picked.has(x.id) && usable ? 'checked' : ''} ${usable ? '' : 'disabled'} /></td>
                        <td style="padding:4px 6px;">${esc(x.card_master?.name || '?')} <span style="color:var(--text-secondary);">#${esc(x.card_master?.card_number || '')}</span></td>
                        <td style="padding:4px 6px; text-align:right;">${x.quantity}</td>
                        <td style="padding:4px 6px; text-align:right;">${x.quantity_sold || 0}</td>
                        <td style="padding:4px 6px; text-align:right;">${money(x.cost_basis)}</td>
                        <td style="padding:4px 6px; text-align:right;"><input type="number" class="ri-new" data-id="${esc(x.id)}" step="0.01" min="0" max="${Number(x.cost_basis).toFixed(2)}" value="${out.get(x.id).toFixed(2)}" style="width:80px; text-align:right;" /></td>
                    </tr>`; }).join('')}</tbody></table></div>
            <div style="display:flex; gap:14px; align-items:center; margin-top:10px; flex-wrap:wrap;">
                <span style="font-size:13px;">Total cost of these cards: ${money(oldTotal)} → <strong>${money(newTotal)}</strong>${lotsTotal && st.amount < lotsTotal - 0.005 ? '' : ''}</span>
                <button class="btn btn-primary" id="ri-apply" style="margin-left:auto;">Apply to inventory</button>
            </div>
            <div id="ri-err" style="font-size:12px; color:var(--danger); min-height:16px;"></div>` :
            `<p style="font-size:13px;">The whole refund (${money(o.refund_total)}) has been applied to this order's inventory cost.</p>`}
            ${st.runs.length ? `<h4 style="margin:14px 0 4px;">Applied so far</h4>${st.runs.map(r => `
                <div style="font-size:12px; padding:4px 0; border-top:1px solid var(--border);">
                    ${esc(new Date(r.applied_at).toLocaleString())} · ${money(r.refund_amount)} applied · cost ${money(r.old_total_cost)} → ${money(r.new_total_cost)} on the purchase
                    ${r.undone_at ? `<span style="color:var(--text-secondary);">· undone ${esc(new Date(r.undone_at).toLocaleString())}</span>`
                        : `<button class="btn ri-undo" data-id="${esc(r.id)}" style="font-size:11px; margin-left:8px;">Undo</button>`}
                </div>`).join('')}` : ''}`;
        wire();
    }

    function wire() {
        const amt = body.querySelector('#ri-amt');
        if (!amt) { body.querySelectorAll('.ri-undo').forEach(b => b.addEventListener('click', () => undo(b.dataset.id))); return; }
        amt.addEventListener('change', () => { st.amount = Math.min(Math.max(Number(amt.value) || 0, 0.01), st.remaining); st.manual.clear(); draw(); });
        body.querySelector('#ri-sold')?.addEventListener('change', (e) => { st.includeSold = e.target.checked; st.manual.clear(); draw(); });
        body.querySelector('#ri-extras')?.addEventListener('change', (e) => { st.zeroExtras = e.target.checked; });
        body.querySelectorAll('.ri-pick').forEach(c => c.addEventListener('change', () => { c.checked ? st.picked.add(c.dataset.id) : st.picked.delete(c.dataset.id); st.manual.clear(); draw(); }));
        body.querySelectorAll('.ri-new').forEach(i => i.addEventListener('change', () => { st.manual.set(i.dataset.id, i.value); draw(); }));
        body.querySelectorAll('.ri-undo').forEach(b => b.addEventListener('click', () => undo(b.dataset.id)));
        body.querySelector('#ri-apply').addEventListener('click', apply);
    }

    async function apply() {
        const { out } = proposal();
        const changes = st.lots.filter(x => out.get(x.id) < Number(x.cost_basis) - 0.0001).map(x => ({ inventory_id: x.id, new_cost: out.get(x.id) }));
        const err = body.querySelector('#ri-err');
        if (!changes.length) { err.textContent = 'Nothing would change: tick at least one lot.'; return; }
        const oldT = st.lots.reduce((n, x) => n + Number(x.cost_basis) * Number(x.quantity), 0);
        const newT = st.lots.reduce((n, x) => n + out.get(x.id) * Number(x.quantity), 0);
        if (!confirm(`Apply ${money(st.amount)} of the refund to inventory?\n\n${changes.length} lot${changes.length === 1 ? '' : 's'} change. Total cost ${money(oldT)} → ${money(newT)}.\n\nYou can undo it from this window.`)) return;
        body.querySelector('#ri-apply').disabled = true;
        const { error } = await supabase.rpc('tcg_apply_refund_to_inventory', { p_order: orderNumber, p_lots: changes, p_refund: st.amount, p_zero_extras: st.zeroExtras, p_note: 'applied from the Incoming page' });
        if (error) { err.textContent = error.message; body.querySelector('#ri-apply').disabled = false; return; }
        const keep = `Applied: ${changes.length} lot${changes.length === 1 ? '' : 's'} now cost ${money(newT)} in total (was ${money(oldT)}).`;
        await load(); st.msg = keep; draw();
    }

    async function undo(id) {
        if (!confirm('Undo this? The old costs on every lot are restored.')) return;
        const { error } = await supabase.rpc('tcg_undo_cost_adjustment', { p_id: id });
        if (error) { alert(error.message); return; }
        await load(); st.msg = 'Undone: the old costs are back.'; draw();
    }

    body.innerHTML = '<p>Loading...</p>';
    try { await load(); } catch (err) { body.innerHTML = `<p style="color:var(--danger)">Could not load: ${esc(err.message)}</p>`; return; }
    draw();
}
