// incoming.js
// Incoming orders: TCGplayer purchases that are on their way, so nothing gets re-bought
// while it is already in the mail. Data comes from the order pages Grok saves each morning;
// the desktop job (Card-Board-MasterMind importer/tcg_orders.py) reads them into tcg_orders*
// (sql/tcg_orders.sql). This page only reads, plus the manual "received" mark.
//
// On order = not received and not cancelled. TCGplayer never shows "Delivered", so an order
// leaves the list when it reaches Staging/Purchases (marked automatically) or you mark it.

import { supabase, formatPrice } from './shared.js';
import { callDesktop } from './desktop-api.js';
import { runSync } from './auto-sync.js';

const esc = (s) => (s ?? '').toString()
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const STATUS_LABEL = {
    not_shipped: 'Shipping not confirmed',
    shipped_no_tracking: 'Shipped, no tracking',
    shipped_tracking: 'Shipped, tracking',
    cancelled: 'Cancelled',
};
const ALERT_TEXT = {
    no_tracking_14d: (d) => `Shipped without tracking ${d} days after the order`,
    not_confirmed_7d: (d) => `Shipping still not confirmed ${d} days after the order`,
    past_estimate: (d) => `${d} day${d === 1 ? '' : 's'} past the estimated delivery date`,
    carrier_delivered: (d) => d === 0 ? 'Delivered today, not marked received yet' : `Delivered ${d} day${d === 1 ? '' : 's'} ago, not marked received yet`,
};
const FILTERS = [
    ['open', 'On order'], ['messages', 'Messages'], ['followups', 'Follow-ups'], ['rate', 'Rate sellers'], ['alerts', 'Needs a look'], ['cancelled', 'Cancelled'],
    ['refunds', 'Refunds'], ['received', 'Received'],
];

const REASON_LABEL = {
    on_order: 'on order', held: 'held cards', short: 'missing cards', refund: 'refund to review',
    active_thread: 'recent messages', awaiting_reply: 'waiting on seller', manual: 'manual',
};

const state = { rateCount: 0, outbox: new Map(), followups: new Map(), manualFollow: new Map(), threads: new Map(), messages: new Map(), toFix: 0, orders: [], alerts: new Map(), lines: new Map(), files: [], filter: 'open', openOrder: null, seller: '', editTrack: null, refreshing: false };

const fmtDate = (d) => d ? new Date(d + 'T12:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '—';
const money = (v) => v == null ? '—' : formatPrice(v);

function ago(iso) {
    const mins = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
    if (mins < 60) return `${Math.max(mins, 0)} min ago`;
    const h = Math.floor(mins / 60);
    if (h < 24) return `${h} hour${h === 1 ? '' : 's'} ago`;
    const d = Math.floor(h / 24);
    return `${d} day${d === 1 ? '' : 's'} ago`;
}

const matchModule = () => import(`./incoming-match.js?v=${Date.now()}`);

// Follow-ups (v_tcg_followups), the manual switch, and seller messages (tcg_msg_threads / tcg_msg_messages).
// Supabase returns at most 1000 rows per request, so read big tables a page at a time.
async function fetchAll(build) {
    const out = [];
    for (let from = 0; ; from += 1000) {
        const { data, error } = await build().range(from, from + 999);
        if (error) throw new Error(error.message);
        out.push(...data);
        if (data.length < 1000) return out;
    }
}

async function loadMessages() {
    const [fu, manual, threads, msgs, outbox] = await Promise.all([
        fetchAll(() => supabase.from('v_tcg_followups').select('*').order('order_number')),
        fetchAll(() => supabase.from('tcg_followups').select('*').order('order_number')),
        fetchAll(() => supabase.from('tcg_msg_threads').select('*').order('last_date', { ascending: false }).order('thread_id')),
        fetchAll(() => supabase.from('tcg_msg_messages').select('id, thread_id, order_number, position, sender, sent_on, body, direction, seen_at')
            .order('thread_id').order('position')),
        fetchAll(() => supabase.from('tcg_msg_outbox').select('*').order('created_at', { ascending: false })),
    ]);
    state.outbox = new Map();
    for (const m of outbox) {
        if (!state.outbox.has(m.order_number)) state.outbox.set(m.order_number, []);
        state.outbox.get(m.order_number).push(m);
    }
    state.followups = new Map(fu.map(r => [r.order_number, r.reasons || []]));
    state.manualFollow = new Map(manual.map(r => [r.order_number, r]));
    state.threads = new Map();
    for (const t of threads) {
        if (!state.threads.has(t.order_number)) state.threads.set(t.order_number, []);
        state.threads.get(t.order_number).push(t);
    }
    state.messages = new Map();
    for (const m of msgs) {
        if (!state.messages.has(m.thread_id)) state.messages.set(m.thread_id, []);
        state.messages.get(m.thread_id).push(m);
    }
}

// What the seller conversation on an order looks like right now.
function msgInfo(orderNumber) {
    const threads = state.threads.get(orderNumber) || [];
    if (!threads.length) return null;
    let unseen = 0;
    for (const t of threads) unseen += (state.messages.get(t.thread_id) || []).filter(m => m.direction === 'in' && !m.seen_at).length;
    const latest = threads[0];                                   // threads come newest first
    const msgs = state.messages.get(latest.thread_id) || [];
    const last = msgs[msgs.length - 1];
    let turn = '';
    if (last) turn = last.direction === 'out' ? `waiting on seller since ${fmtDate(last.sent_on)}` : `seller replied ${fmtDate(last.sent_on)}`;
    else if (latest.unread_on_tcgplayer) turn = 'unread on TCGplayer, not saved yet';
    return { threads, unseen, turn, unreadOnTcg: threads.some(t => t.unread_on_tcgplayer) };
}

async function load() {
    const [orders, alerts, files] = await Promise.all([
        supabase.from('tcg_orders').select('*').order('ordered_on', { ascending: false }).limit(2000),
        supabase.from('v_tcg_order_alerts').select('*'),
        supabase.from('tcg_order_files').select('kind, grabbed_on, window_days, parsed_at, note').order('parsed_at', { ascending: false }).limit(200),
    ]);
    const err = orders.error || alerts.error || files.error;
    if (err) throw new Error(err.message);
    state.orders = orders.data || [];
    await loadMessages();
    try {
        state.ratingsWaiting = [
            ...((await supabase.from('tcg_rating_outbox').select('id, status, exported_at').eq('status', 'exported')).data || []),
            ...((await supabase.from('tcg_escalations').select('id, status, exported_at').eq('kind', 'escalated').eq('status', 'exported')).data || []),
        ];
    } catch { state.ratingsWaiting = []; }
    try { state.rateCount = await (await import(`./rate-sellers.js?v=${Date.now()}`)).countRateCandidates(); } catch { state.rateCount = 0; }
    try { state.toFix = await (await matchModule()).countLinesToFix(); } catch { state.toFix = 0; }
    state.files = files.data || [];
    state.alerts = new Map();
    for (const a of alerts.data || []) {
        if (!state.alerts.has(a.order_number)) state.alerts.set(a.order_number, []);
        state.alerts.get(a.order_number).push(a);
    }
}

// "Last pulled" strip. Warns when nothing has come in for 2+ days or Grok reported a failure
// newer than its last success.
function pullInfo() {
    const pages = state.files.find(f => f.kind === 'pages');
    const ok = state.files.filter(f => f.kind === 'grab_ok').sort((a, b) => b.grabbed_on.localeCompare(a.grabbed_on))[0];
    const failed = state.files.filter(f => f.kind === 'run_failed').sort((a, b) => b.grabbed_on.localeCompare(a.grabbed_on))[0];
    const warns = [];
    const stuck = [...[...state.outbox.values()].flat(), ...(state.ratingsWaiting || [])].filter(m => waitedHours(m) >= 2).length;
    if (stuck) warns.push(`${stuck} message/rating/email${stuck === 1 ? ' is' : 's are'} still waiting for Grok after 2+ hours. Check Grok, or use "I checked, it was sent" if it already went out.`);
    const lastMs = pages ? new Date(pages.parsed_at).getTime() : 0;
    if (!pages) warns.push('No order pages have been read yet.');
    else if (Date.now() - lastMs > 2 * 86400000) warns.push('No new order pages for over 2 days. Check that Grok is still grabbing.');
    if (failed && (!ok || failed.grabbed_on > ok.grabbed_on)) warns.push(`Grok reported a failed run on ${fmtDate(failed.grabbed_on)}.`);
    return { pages, ok, warns };
}

export async function renderIncoming(container) {
    container.innerHTML = '<h2 style="margin:0 0 4px;">Incoming orders</h2><p>Loading...</p>';
    try { await load(); } catch (e) {
        container.innerHTML = `<h2>Incoming orders</h2><p style="color:var(--danger)">Failed to load: ${esc(e.message)}</p>`;
        return;
    }
    bindSync(container);
    draw(container);
}

const isOpen = (o) => !o.received_at && o.status !== 'cancelled';

// ── Last activity: the most recent dated thing on the order ─────────────────
// seller/your messages, the carrier's latest scan or delivery, a TCGplayer status change seen on the order pages,
// a message you sent through Grok, or when you marked it received. Falls back to the order date.
const MON = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
const pad = (n) => String(n).padStart(2, '0');
const day = (v) => (v ? String(v).slice(0, 10) : null);
// a sortable local key: "YYYY-MM-DDTHH:MM" when the time is known, "YYYY-MM-DD" when only the date is
const localKey = (d, withTime = true) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}${withTime ? `T${pad(d.getHours())}:${pad(d.getMinutes())}` : ''}`;
function toKey(v) {
    if (!v) return null;
    const t = String(v);
    if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;                       // a plain date (no time known)
    const d = new Date(t);
    return isNaN(d) ? t.slice(0, 10) : localKey(d);                    // a timestamp: shown in your time zone
}
// the carrier's latest event from the tracking summary, e.g. "Nov 28 12:31 PM Delivered, Albertson NY"
function carrierEventKey(o) {
    const m = String(o.carrier_summary || '').match(/^([A-Z][a-z]{2})\w*\s+(\d{1,2})\b(?:,?\s+(\d{1,2}):(\d{2})\s*([AP]M))?/i);
    if (m && MON[m[1]] !== undefined) {
        const now = new Date();
        let h = m[3] ? (+m[3] % 12) + (/p/i.test(m[5]) ? 12 : 0) : 0;
        let d = new Date(now.getFullYear(), MON[m[1]], +m[2], h, m[4] ? +m[4] : 0);
        if (d - now > 7 * 86400000) d.setFullYear(now.getFullYear() - 1);   // "Dec 30" seen in January
        return localKey(d, !!m[3]);
    }
    return o.carrier_delivered_on || null;
}
function lastActivity(o) {
    const c = [];
    const add = (v, what) => { const k = toKey(v); if (k) c.push([k, what]); };
    for (const t of state.threads.get(o.order_number) || []) {
        const msgs = state.messages.get(t.thread_id) || [];
        const last = msgs[msgs.length - 1];
        if (last) add(last.sent_on, last.direction === 'in' ? 'seller message' : 'your message');
        else add(t.last_date, 'message');
    }
    for (const m of state.outbox.get(o.order_number) || []) add(m.sent_at, 'you sent a message');
    const ck = carrierEventKey(o);
    if (ck) c.push([ck, o.carrier_delivered_on ? 'delivered' : 'carrier scan']);
    add(o.last_changed_at, 'status change');
    add(o.received_at, 'marked received');
    if (!c.length) return { key: toKey(o.ordered_on), what: 'ordered' };
    c.sort((a, b) => b[0].localeCompare(a[0]));
    return { key: c[0][0], what: c[0][1] };
}
function fmtActivity(key) {
    if (!key) return '—';
    const [d, t] = key.split('T');
    if (!t) return fmtDate(d);
    const [h, m] = t.split(':').map(Number);
    return `${fmtDate(d)}, ${(h % 12) || 12}:${pad(m)} ${h < 12 ? 'AM' : 'PM'}`;
}
const expectedOn = (o) => o.carrier_delivered_on || o.carrier_est_delivery || o.est_delivery || null;

// sort: survives leaving the page (module state resets on navigation)
const SORT = (window.__cbmIncSort ||= { key: 'ordered', asc: false });
const SORT_KEYS = {
    ordered: (o) => day(o.ordered_on) || '',
    activity: (o) => lastActivity(o).key || '',
    seller: (o) => String(o.seller || '').toLowerCase(),
    expected: (o) => expectedOn(o) || '9999-12-31',
};
function sortRows(rows) {
    const f = SORT_KEYS[SORT.key] || SORT_KEYS.ordered;
    const dir = SORT.asc ? 1 : -1;
    return rows.map(o => [f(o), o]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0) * dir
        || String(b[1].ordered_on).localeCompare(String(a[1].ordered_on))).map(x => x[1]);
}
const sortTh = (key, label, align = 'left') =>
    `<th class="inc-sort" data-k="${key}" style="text-align:${align}; cursor:pointer; user-select:none;" title="Sort by ${label}">${label}${SORT.key === key ? (SORT.asc ? ' ▲' : ' ▼') : ''}</th>`;

function visible() {
    const q = state.seller.trim().toLowerCase();
    return sortRows(state.orders.filter(o => {
        if (q && !`${o.seller} ${o.order_number} ${o.tracking_number || ''}`.toLowerCase().includes(q)) return false;
        switch (state.filter) {
            case 'open': return isOpen(o);
            case 'followups': return state.followups.has(o.order_number);
            case 'alerts': return isOpen(o) && state.alerts.has(o.order_number);
            case 'cancelled': return o.status === 'cancelled';
            case 'refunds': return Number(o.refund_total) > 0;
            case 'received': return !!o.received_at && o.status !== 'cancelled';
        }
        return true;
    }));
}

// Everything above the filter tabs: "last pulled" strip, totals, "Needs a look" box.
function derived() {
    const open = state.orders.filter(isOpen);
    const flagged = open.filter(o => state.alerts.has(o.order_number));
    const counts = {
        messages: [...state.threads.entries()].filter(([, ts]) => ts.some(t => (state.messages.get(t.thread_id) || []).some(m => m.direction === 'in' && !m.seen_at))).length,
        open: open.length, followups: state.orders.filter(o => state.followups.has(o.order_number)).length, rate: state.rateCount, alerts: flagged.length,
        cancelled: state.orders.filter(o => o.status === 'cancelled').length,
        refunds: state.orders.filter(o => Number(o.refund_total) > 0).length,
        received: state.orders.filter(o => o.received_at && o.status !== 'cancelled').length,
    };
    return { open, flagged, counts };
}

function topHtml() {
    const { open, flagged } = derived();
    const { pages, ok, warns } = pullInfo();
    const trackChecked = state.orders.map(o => o.carrier_checked_at).filter(Boolean).sort().pop() || null;
    const openCards = open.reduce((a, o) => a + (o.quantity || 0), 0);
    const openMoney = open.reduce((a, o) => a + Number(o.total || 0), 0);
    const msgList = state.files.find(f => f.kind === 'msglist');
    return `
        <div style="background:var(--bg-secondary); border:1px solid var(--border); border-radius:6px; padding:10px 14px; margin-bottom:12px; font-size:13px;">
            <strong>Last pulled:</strong>
            ${pages ? `order pages read ${esc(ago(pages.parsed_at))} (${esc(new Date(pages.parsed_at).toLocaleString())})` : 'never'}
            ${ok ? ` · Grok's last successful grab: ${esc(fmtDate(ok.grabbed_on))}${ok.window_days ? ` (${esc(ok.window_days)})` : ''}` : ''}
            <div style="margin-top:4px; display:flex; gap:10px; align-items:center; flex-wrap:wrap;">
                <span><strong>Delivery dates checked:</strong> ${trackChecked ? esc(ago(trackChecked)) + ` (${esc(new Date(trackChecked).toLocaleString())})` : 'never'}</span>
                <button class="btn" id="inc-track" style="font-size:12px;" title="Copies a request you can paste to Claude, who reads each tracking page in your Chrome and updates these dates">Update delivery dates</button>
                <span id="inc-track-msg" style="font-size:12px; color:var(--text-secondary);"></span>
            </div>
            <div style="margin-top:4px;"><strong>Seller messages read:</strong> ${msgList ? esc(ago(msgList.parsed_at)) + ` (${esc(new Date(msgList.parsed_at).toLocaleString())})` : 'never'}
                <button class="btn" id="inc-sync" style="font-size:12px; margin-left:8px;" ${window.__cbmSync?.running ? 'disabled' : ''}
                    title="Reads what Grok saved in Dropbox (orders and messages) and refreshes the follow-up list">${window.__cbmSync?.running ? 'Syncing...' : 'Sync'}</button>
                <span id="inc-sync-msg" style="font-size:12px; color:var(--text-secondary); margin-left:6px;">${esc(window.__cbmSync?.msg || '')}</span>
                <button class="btn" id="inc-unread" style="font-size:12px; margin-left:8px;" title="Copies the command that tells Grok to save only the unread seller messages. Paste it to Grok.">Copy "do unread" for Grok</button>
                <span id="inc-unread-msg" style="font-size:12px; color:var(--text-secondary); margin-left:6px;"></span></div>
            ${warns.map(w => `<div style="color:var(--warning); margin-top:4px;">⚠ ${esc(w)}</div>`).join('')}
        </div>
        <div style="display:flex; gap:24px; margin-bottom:12px; font-size:13px;">
            <div><span style="font-size:22px; font-weight:600;">${open.length}</span> orders on the way</div>
            <div><span style="font-size:22px; font-weight:600;">${openCards.toLocaleString()}</span> cards</div>
            <div><span style="font-size:22px; font-weight:600;">${money(openMoney)}</span> spent</div>
            <div style="${flagged.length ? 'color:var(--warning);' : ''}"><span style="font-size:22px; font-weight:600;">${flagged.length}</span> need a look</div>
        </div>
        ${flagged.length ? `
            <div style="border:1px solid var(--warning); border-radius:6px; padding:10px 14px; margin-bottom:14px;">
                <div style="font-weight:600; margin-bottom:6px;">Needs a look</div>
                ${flagged.map(o => `
                    <div style="font-size:13px; padding:4px 0;">
                        <a href="#" class="inc-jump" data-order="${esc(o.order_number)}">${esc(o.seller)}</a>
                        <span style="color:var(--text-secondary);">· ${esc(o.order_number)} · ${esc(fmtDate(o.ordered_on))} · ${money(o.total)}</span>
                        <div style="color:var(--warning); font-size:12px;">${state.alerts.get(o.order_number).map(a => esc(ALERT_TEXT[a.alert_type](a.days))).join(' · ')}</div>
                    </div>`).join('')}
            </div>` : ''}
    `;
}

function wireTop(container) {
    container.querySelector('#inc-track').addEventListener('click', async () => {
        const text = 'Update the delivery dates on my open TCGplayer orders: open each tracking link in my Chrome, read the estimated or delivered date, and load them into the Incoming page.';
        let copied = false;
        try { await navigator.clipboard.writeText(text); copied = true; } catch { /* clipboard blocked */ }
        container.querySelector('#inc-track-msg').textContent = copied
            ? 'Request copied. Paste it to Claude in Claude Code and the dates are updated from the tracking pages.'
            : `Send Claude this: "${text}"`;
    });
    container.querySelector('#inc-sync').addEventListener('click', () => runSync({ manual: true }));
    container.querySelector('#inc-unread').addEventListener('click', async () => {
        const msg = container.querySelector('#inc-unread-msg');
        try { await navigator.clipboard.writeText('do unread'); msg.textContent = 'Copied. Paste "do unread" to Grok. When it finishes, the next sync shows the new messages.'; }
        catch { msg.textContent = 'Tell Grok: do unread'; }
    });
    container.querySelectorAll('.inc-jump').forEach(a => a.addEventListener('click', (e) => {
        e.preventDefault();
        state.filter = 'alerts'; state.openOrder = a.dataset.order; draw(container);
    }));
}

// ── Messages tab: every seller conversation in one place, newest activity first ─────────────────────
// New (unread by you) first-class, plus "waiting on seller" / "seller replied", and your messages that are still
// on their way through Grok. Opening a conversation marks its new messages as read (same as opening the order).
const MSGV = (window.__cbmIncMsg ||= { sub: 'all', open: null });

function conversations() {
    const q = state.seller.trim().toLowerCase();
    const byOrder = new Map(state.orders.map(o => [o.order_number, o]));
    const list = [];
    for (const [orderNumber, threads] of state.threads) {
        const o = byOrder.get(orderNumber);
        if (q && !`${o?.seller || ''} ${orderNumber}`.toLowerCase().includes(q)) continue;
        for (const t of threads) {
            const msgs = state.messages.get(t.thread_id) || [];
            const last = msgs[msgs.length - 1];
            const unseen = msgs.filter(m => m.direction === 'in' && !m.seen_at).length;
            list.push({ t, o, orderNumber, msgs, last, unseen,
                        date: (last && last.sent_on) || t.last_date || '',
                        turn: last ? (last.direction === 'in' ? 'seller' : 'you') : null });
        }
    }
    list.sort((a, b) => (b.unseen > 0) - (a.unseen > 0) || String(b.date).localeCompare(String(a.date)));
    return list;
}

function pendingOutbox() {
    const q = state.seller.trim().toLowerCase();
    const out = [];
    for (const [orderNumber, rows] of state.outbox)
        for (const m of rows) {
            if (!['draft', 'approved', 'exported', 'failed', 'unknown'].includes(m.status)) continue;
            if (q && !`${m.seller || ''} ${orderNumber}`.toLowerCase().includes(q)) continue;
            out.push(m);
        }
    return out.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
}

// One card per ORDER holding all of its conversations. Orders with new messages first, then by the latest message
// date across the order's conversations, newest first. A filter keeps an order when any of its conversations match.
function drawMessagesTab(container, wrap) {
    const all = conversations();
    const pend = pendingOutbox();
    const groups = [];
    const byOrder = new Map();
    for (const c of all) {
        if (!byOrder.has(c.orderNumber)) { const g = { orderNumber: c.orderNumber, o: c.o, convs: [] }; byOrder.set(c.orderNumber, g); groups.push(g); }
        byOrder.get(c.orderNumber).convs.push(c);
    }
    for (const g of groups) {
        g.unseen = g.convs.reduce((n, c) => n + c.unseen, 0);
        g.date = g.convs.map(c => String(c.date || '')).sort().pop() || '';
        g.latest = g.convs.slice().sort((a, b) => String(b.date).localeCompare(String(a.date)))[0];
        g.msgCount = g.convs.reduce((n, c) => n + c.msgs.length, 0);
    }
    groups.sort((a, b) => (b.unseen > 0) - (a.unseen > 0) || b.date.localeCompare(a.date));
    const match = { all: () => true, new: (g) => g.unseen > 0, waiting: (g) => g.convs.some(c => c.turn === 'you'), replied: (g) => g.convs.some(c => c.turn === 'seller') };
    const counts = { all: groups.length, new: groups.filter(match.new).length, waiting: groups.filter(match.waiting).length,
                     replied: groups.filter(match.replied).length, outgoing: pend.length };
    const SUBS = [['all', 'All'], ['new', 'New'], ['waiting', 'Waiting on seller'], ['replied', 'Seller replied'], ['outgoing', 'Your messages going out']];
    const shown = groups.filter(match[MSGV.sub] || match.all);
    const chip = (txt, color) => `<span style="font-size:11px; padding:1px 8px; border-radius:10px; border:1px solid ${color}; color:${color}; margin-left:6px;">${txt}</span>`;
    const convStatus = (c) => c.unseen ? chip(`${c.unseen} new`, 'var(--accent)')
        : c.turn === 'you' ? chip(`waiting on seller since ${fmtDate(c.date)}`, 'var(--warning)')
        : c.turn === 'seller' ? chip('seller replied', 'var(--success)') : '';
    const groupHtml = (g) => {
        const open = MSGV.open === g.orderNumber;
        const l = g.latest.last;
        const preview = l ? `${l.direction === 'in' ? esc(l.sender) : 'You'}: ${esc(String(l.body || '').replace(/\s+/g, ' ').slice(0, 160))}` : '';
        return `
        <div class="msg-conv" data-order="${esc(g.orderNumber)}" style="border:1px solid ${g.unseen ? 'var(--accent)' : 'var(--border)'}; border-radius:8px; padding:8px 12px; margin-bottom:8px;">
            <div class="msg-head" style="cursor:pointer;">
                <div style="display:flex; gap:10px; align-items:baseline; flex-wrap:wrap;">
                    <strong>${esc(g.o?.seller || g.latest.t.seller || '')}</strong>
                    <span style="font-size:12px; color:var(--text-secondary);">Order ${esc(g.orderNumber)}</span>
                    ${g.unseen ? chip(`${g.unseen} new`, 'var(--accent)') : ''}
                    <span style="margin-left:auto; font-size:12px; color:var(--text-secondary);">${esc(fmtDate(g.date))} · ${g.convs.length} conversation${g.convs.length === 1 ? '' : 's'} · ${g.msgCount} message${g.msgCount === 1 ? '' : 's'}</span>
                </div>
                <div style="font-size:11px; color:var(--text-secondary);">${g.o ? `ordered ${esc(fmtDate(g.o.ordered_on))} · ${esc(STATUS_LABEL[g.o.status] || g.o.status)}${g.o.received_at ? ', received' : ''} · ` : ''}${g.convs.map(c => esc(c.t.subject || 'Message')).join(' · ')}</div>
                ${open ? '' : `<div style="font-size:12px; margin-top:3px; ${g.unseen ? 'font-weight:600;' : ''}">${preview}</div>`}
            </div>
            ${open ? `
                <div style="margin-top:6px;">
                    ${g.convs.map(c => `
                        <div style="border:1px solid var(--border); border-radius:6px; padding:6px 10px; margin-top:6px;">
                            <div style="font-size:12px;"><strong>${esc(c.t.subject || 'Message')}</strong>${convStatus(c)}
                                <span style="color:var(--text-secondary);"> · ${c.msgs.length} message${c.msgs.length === 1 ? '' : 's'} · last ${esc(fmtDate(c.date))}</span></div>
                            ${c.msgs.length ? c.msgs.map(m => `
                                <div style="margin-top:5px; padding-left:8px; border-left:3px solid ${m.direction === 'in' ? 'var(--accent)' : 'var(--border)'};">
                                    <div style="font-size:11px; color:var(--text-secondary);">${esc(m.sender)} · ${esc(fmtDate(m.sent_on))}${m.direction === 'in' && !m.seen_at ? ' · <span style="color:var(--accent); font-weight:600;">new</span>' : ''}</div>
                                    <div style="font-size:12px; white-space:pre-wrap;">${esc(m.body)}</div>
                                </div>`).join('') : '<div style="font-size:11px; color:var(--text-secondary); margin-top:3px;">The messages of this conversation are not saved yet (only seen on the Messages list page).</div>'}
                        </div>`).join('')}
                    <div style="display:flex; gap:8px; margin-top:8px;">
                        <button class="btn btn-primary msg-reply" data-order="${esc(g.orderNumber)}" style="font-size:12px;">Reply / message seller</button>
                        <button class="btn msg-goto" data-order="${esc(g.orderNumber)}" style="font-size:12px;">Open the order</button>
                    </div>
                </div>` : ''}
        </div>`;
    };
    const outHtml = (m) => `
        <div style="border:1px dashed var(--border); border-radius:8px; padding:8px 12px; margin-bottom:8px;">
            <div style="display:flex; gap:10px; align-items:baseline; flex-wrap:wrap;">
                <strong>To ${esc(m.seller)}</strong><span style="font-size:12px;">${esc(m.subject)}</span>
                <span style="font-size:12px; color:${(OB_STATUS[m.status] || [])[1] || 'var(--text-secondary)'}; font-weight:600;">${esc((OB_STATUS[m.status] || [m.status])[0])}</span>
                <span style="margin-left:auto; font-size:12px; color:var(--text-secondary);">${esc(fmtDate(String(m.created_at).slice(0, 10)))}</span>
            </div>
            <div style="font-size:11px; color:var(--text-secondary);">Order ${esc(m.order_number)}</div>
            <div style="font-size:12px; margin-top:3px;">${esc(String(m.body || '').replace(/\s+/g, ' ').slice(0, 160))}</div>
            <div style="margin-top:6px;"><button class="btn msg-goto" data-order="${esc(m.order_number)}" style="font-size:12px;">Open the order</button></div>
        </div>`;
    wrap.innerHTML = `
        <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:10px;">
            ${SUBS.map(([k, lab]) => `<button class="btn msg-sub" data-s="${k}" style="font-size:12px; ${MSGV.sub === k ? 'background:var(--accent); color:#fff;' : ''}">${lab} (${counts[k]})</button>`).join('')}
        </div>
        ${MSGV.sub === 'outgoing'
            ? (pend.length ? pend.map(outHtml).join('') : '<p style="color:var(--text-secondary);">Nothing on its way: every message you approved has gone out.</p>')
            : (shown.length ? shown.map(groupHtml).join('') : '<p style="color:var(--text-secondary);">No conversations here.</p>')}`;
    wrap.querySelectorAll('.msg-sub').forEach(b => b.addEventListener('click', () => { MSGV.sub = b.dataset.s; MSGV.open = null; drawMessagesTab(container, wrap); }));
    wrap.querySelectorAll('.msg-head').forEach(h => h.addEventListener('click', async () => {
        const box = h.closest('.msg-conv');
        MSGV.open = MSGV.open === box.dataset.order ? null : box.dataset.order;
        if (MSGV.open) await markSeen(container, box.dataset.order);
        drawMessagesTab(container, wrap);
        const b = container.querySelector('.inc-filter[data-f="messages"]');
        if (b) b.textContent = `Messages (${derived().counts.messages})`;
    }));
    wrap.querySelectorAll('.msg-reply').forEach(b => b.addEventListener('click', () => openMessage(container, { orderNumber: b.dataset.order })));
    wrap.querySelectorAll('.msg-goto').forEach(b => b.addEventListener('click', () => {
        const o = state.orders.find(x => x.order_number === b.dataset.order);
        state.filter = !o ? 'open' : o.status === 'cancelled' ? 'cancelled' : o.received_at ? 'received' : 'open';
        state.openOrder = b.dataset.order;
        state.seller = b.dataset.order;
        draw(container);
    }));
}

function draw(container) {
    const { counts } = derived();

    container.innerHTML = `
        <div style="display:flex; align-items:center; gap:12px; margin:14px 0 4px;">
            <h2 style="margin:0;">Incoming orders</h2>
            <button class="btn" id="inc-held" style="margin-left:auto;" title="Cards set aside, missing cards, refunds to review">Held<span class="held-count">${esc(document.getElementById('held-badge')?.textContent > 0 ? ` (${document.getElementById('held-badge').textContent})` : '')}</span></button>
        </div>
        <p style="color:var(--text-secondary); font-size:13px; margin:0 0 12px;">
            TCGplayer orders not yet received. TCGplayer never says "Delivered", so an order drops off
            when it reaches Staging/Purchases or when you mark it received here.
        </p>
        <div id="inc-top">${topHtml()}</div>
        <div class="filters-bar" style="display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-bottom:8px;">
            ${FILTERS.map(([k, label]) => `<button class="btn inc-filter" data-f="${k}" style="${state.filter === k ? 'background:var(--accent); color:#fff;' : ''}">${label} (${counts[k]})</button>`).join('')}
            <button class="btn" id="inc-fix" title="Cards on order that are not tied to one exact card of ours yet">Fix card matches${state.toFix ? ` (${state.toFix} lines)` : ''}</button>
            <input type="text" id="inc-search" placeholder="Seller, order or tracking #..." value="${esc(state.seller)}" style="margin-left:auto; min-width:220px;" />
        </div>
        <div id="inc-table"></div>
    `;

    container.querySelectorAll('.inc-filter').forEach(b => b.addEventListener('click', () => { state.filter = b.dataset.f; draw(container); }));
    wireTop(container);
    container.querySelector('#inc-held').addEventListener('click', () => openHeldModal());
    container.querySelector('#inc-fix').addEventListener('click', async () => {
        const m = await matchModule();
        await m.renderMatchFixer(container, () => renderIncoming(container));
    });
    container.querySelector('#inc-search').addEventListener('input', (e) => {
        state.seller = e.target.value;
        drawTable(container);
    });
    drawTable(container);
}

function wireRows(container, root) {
    root.querySelectorAll('tr.inc-row').forEach(tr => tr.addEventListener('click', async (e) => {
        if (e.target.closest('button, a, input')) return;
        state.openOrder = state.openOrder === tr.dataset.order ? null : tr.dataset.order;
        drawTable(container);
        if (state.openOrder) await showLines(container, state.openOrder);
    }));
    root.querySelectorAll('.inc-track-add').forEach(b => b.addEventListener('click', () => { state.editTrack = b.dataset.order; drawTable(container); container.querySelector('.inc-track-input')?.focus(); }));
    root.querySelectorAll('.inc-track-cancel').forEach(b => b.addEventListener('click', () => { state.editTrack = null; drawTable(container); }));
    root.querySelectorAll('.inc-track-save').forEach(b => b.addEventListener('click', () => saveTracking(container, b.dataset.order, b.closest('.inc-trackform').querySelector('.inc-track-input').value)));
    root.querySelectorAll('.inc-track-input').forEach(i => i.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') saveTracking(container, i.closest('.inc-trackform').querySelector('.inc-track-save').dataset.order, i.value);
        if (e.key === 'Escape') { state.editTrack = null; drawTable(container); }
    }));
    root.querySelectorAll('.inc-row-resolve').forEach(b => b.addEventListener('click', () => setFollowUp(container, b.dataset.order, false)));
    root.querySelectorAll('.inc-stage').forEach(b => b.addEventListener('click', () => openInStaging(container, b)));
    root.querySelectorAll('.inc-recv').forEach(b => b.addEventListener('click', () => setReceived(container, b.dataset.order, true)));
    root.querySelectorAll('.inc-undo').forEach(b => b.addEventListener('click', () => setReceived(container, b.dataset.order, false)));
}

function drawTable(container) {
    const wrap = container.querySelector('#inc-table');
    if (state.filter === 'messages') { drawMessagesTab(container, wrap); return; }
    if (state.filter === 'rate') {
        // the Rate sellers tab has its own screen (rate-sellers.js)
        import(`./rate-sellers.js?v=${Date.now()}`).then(m => m.renderRateSellers(wrap, { onChange: (n) => {
            state.rateCount = n;
            const b = container.querySelector('.inc-filter[data-f="rate"]');
            if (b) b.textContent = `Rate sellers (${n})`;
        } }));
        return;
    }
    const rows = visible();
    if (!rows.length) { wrap.innerHTML = '<p style="color:var(--text-secondary)">Nothing here.</p>'; return; }
    wrap.innerHTML = `
        <table style="width:100%; border-collapse:collapse;">
            <thead><tr>
                ${sortTh('ordered', 'Ordered')}${sortTh('activity', 'Last activity')}${sortTh('seller', 'Seller')}<th style="text-align:left;">Status</th>
                ${sortTh('expected', 'Estimated delivery')}<th style="text-align:right;">Cards</th>
                <th style="text-align:right;">Total</th><th></th>
            </tr></thead>
            <tbody>${rows.map(rowHtml).join('')}</tbody>
        </table>`;
    wireRows(container, wrap);
    wrap.querySelectorAll('.inc-sort').forEach(th => th.addEventListener('click', () => {
        const k = th.dataset.k;
        if (SORT.key === k) SORT.asc = !SORT.asc;
        else { SORT.key = k; SORT.asc = (k === 'seller' || k === 'expected'); }   // dates newest first, names A-Z, soonest delivery first
        drawTable(container);
    }));
    if (state.openOrder) showLines(container, state.openOrder);
}

function msgHtml(o) {
    const mi = msgInfo(o.order_number);
    if (!mi) return '';
    const parts = [];
    if (mi.unseen) parts.push(`<span style="color:var(--accent); font-weight:600;">✉ ${mi.unseen} new</span>`);
    else if (mi.unreadOnTcg) parts.push('<span style="color:var(--accent);">✉ unread on TCGplayer</span>');
    else parts.push('✉');
    if (mi.turn && !(mi.unreadOnTcg && !mi.unseen && mi.turn.startsWith('unread on TCGplayer'))) parts.push(esc(mi.turn));
    return `<div style="font-size:11px; color:var(--text-secondary); margin-top:2px;">${parts.join(' · ')}</div>`;
}

function rowHtml(o) {
    const alerts = state.alerts.get(o.order_number) || [];
    const track = o.tracking_url
        ? `<a href="${esc(o.tracking_url)}" target="_blank" rel="noopener">${esc(o.tracking_number)}</a>` : '';
    const trackEdit = o.status === 'cancelled' ? '' : state.editTrack === o.order_number
        ? `<div class="inc-trackform" style="margin-top:3px;">
               <input type="text" class="inc-track-input" value="${esc(o.tracking_number || '')}" placeholder="Tracking number" style="width:190px; font-size:12px;" />
               <button class="btn btn-primary inc-track-save" data-order="${esc(o.order_number)}" style="font-size:11px;">Save</button>
               <button class="btn inc-track-cancel" style="font-size:11px;">Cancel</button>
           </div>`
        : `<div><button class="btn inc-track-add" data-order="${esc(o.order_number)}" style="font-size:11px; padding:1px 8px; margin-top:3px;">${o.tracking_number ? 'Edit tracking #' : 'Add tracking #'}</button></div>`;
    const action = o.status === 'cancelled' ? ''
        : o.received_at
            ? (o.received_by === 'manual'
                ? `<button class="btn inc-stage" data-order="${esc(o.order_number)}" style="font-size:12px;">Open in Staging Review</button>
                   <button class="btn inc-undo" data-order="${esc(o.order_number)}" style="font-size:11px;">Undo received</button>`
                : o.received_by === 'staging'
                    ? `<button class="btn inc-stage" data-order="${esc(o.order_number)}" style="font-size:12px;">Staging Review</button>`
                    : `<span style="font-size:11px; color:var(--text-secondary);">in system</span>`)
            : `<button class="btn btn-primary inc-stage" data-order="${esc(o.order_number)}" style="font-size:12px;">Open in Staging Review</button>
               <button class="btn inc-recv" data-order="${esc(o.order_number)}" style="font-size:12px;">Mark received</button>`;
    const open = state.openOrder === o.order_number;
    return `
        <tr class="inc-row" data-order="${esc(o.order_number)}" style="cursor:pointer;">
            <td style="padding:8px 6px;">${esc(fmtDate(o.ordered_on))}</td>
            ${(() => { const a = lastActivity(o); return `<td style="padding:8px 6px; white-space:nowrap;">${esc(fmtActivity(a.key))}<div style="font-size:11px; color:var(--text-secondary);">${esc(a.what)}</div></td>`; })()}
            <td style="padding:8px 6px;">
                <div style="font-weight:500;">${esc(o.seller)}</div>
                <div style="font-size:11px; color:var(--text-secondary);">${esc(o.order_number)}</div>
                ${msgHtml(o)}
                ${state.filter === 'followups' ? `<div style="margin-top:3px;">${(state.followups.get(o.order_number) || []).map(r =>
                    `<span style="font-size:10px; padding:1px 7px; margin-right:3px; border-radius:9px; border:1px solid var(--border); color:var(--text-secondary);">${esc(REASON_LABEL[r] || r)}</span>`).join('')}
                    <button class="btn inc-row-resolve" data-order="${esc(o.order_number)}" style="font-size:10px; padding:0 8px; margin-left:4px;" title="Take this order off the Follow-ups list until a seller message arrives">Resolved</button></div>` : ''}
            </td>
            <td style="padding:8px 6px;">
                <div>${esc(STATUS_LABEL[o.status])}</div>
                ${track ? `<div style="font-size:11px;">${track}${o.carrier ? ` (${esc(o.carrier)})` : ''}</div>` : ''}
                ${trackEdit}
                ${o.carrier_status && !o.carrier_delivered_on ? `<div style="font-size:11px; color:var(--text-secondary);" title="${esc(o.carrier_summary || '')}">${esc(o.carrier || 'Carrier')}: ${esc(o.carrier_status)}</div>` : ''}
                ${alerts.map(a => `<div style="font-size:11px; color:var(--warning);">⚠ ${esc(ALERT_TEXT[a.alert_type](a.days))}</div>`).join('')}
            </td>
            <td style="padding:8px 6px;">
                ${o.carrier_delivered_on
                    ? `<div style="color:var(--success); font-weight:600;">Delivered ${esc(fmtDate(o.carrier_delivered_on))}</div>
                       <div style="font-size:11px; color:var(--text-secondary);">per ${esc(o.carrier || 'carrier')}${o.received_at ? '' : ' · mark it received once the cards are in hand'}</div>`
                    : o.carrier_est_delivery
                        ? `<div style="font-weight:600;">${esc(o.carrier || 'Carrier')} est. ${esc(fmtDate(o.carrier_est_delivery))}</div>
                           <div style="font-size:11px; color:var(--text-secondary);">TCGplayer est. ${esc(fmtDate(o.est_delivery))}</div>`
                        : `<div>${esc(fmtDate(o.est_delivery))}</div>
                           ${o.tracking_number ? `<div style="font-size:11px; color:var(--text-secondary);" title="${esc(o.carrier_error || '')}">${o.carrier_error ? 'carrier date not available' : 'carrier date not checked yet'}</div>` : ''}`}
            </td>
            <td style="padding:8px 6px; text-align:right;">${o.quantity ?? '—'}</td>
            <td style="padding:8px 6px; text-align:right;">
                ${money(o.total)}
                ${Number(o.refund_total) > 0 ? `<div style="font-size:11px; color:var(--warning);">refunded ${money(o.refund_total)}</div>` : ''}
            </td>
            <td style="padding:8px 6px; text-align:right;">${action}</td>
        </tr>
        ${open ? `<tr id="inc-detail-${esc(o.order_number)}"><td colspan="8" style="padding:0 6px 10px 30px;"><p style="color:var(--text-secondary); font-size:12px;">Loading cards...</p></td></tr>` : ''}`;
}

async function showLines(container, orderNumber) {
    const cell = container.querySelector(`[id="inc-detail-${orderNumber}"] td`);
    if (!cell) return;
    if (!state.lines.has(orderNumber)) {
        const { data, error } = await supabase.from('tcg_order_lines').select('*').eq('order_number', orderNumber).order('line_no');
        if (error) { cell.innerHTML = `<p style="color:var(--danger)">${esc(error.message)}</p>`; return; }
        state.lines.set(orderNumber, data || []);
    }
    const lines = state.lines.get(orderNumber);
    const reasons = state.followups.get(orderNumber);
    const switchBtn = reasons
        ? `<button class="btn inc-resolve" data-order="${esc(orderNumber)}" style="font-size:12px;" title="Stop listing this order under Follow-ups until a seller message arrives">Resolved</button>`
        : `<button class="btn inc-follow" data-order="${esc(orderNumber)}" style="font-size:12px;">Follow up</button>`;
    cell.innerHTML = `
        <div style="display:flex; gap:8px; align-items:center; margin:4px 0 8px;">
            ${switchBtn}
            <button class="btn btn-primary inc-msg" data-order="${esc(orderNumber)}" style="font-size:12px;" title="Write a message to this seller (nothing is sent until you approve it)">Message seller</button>
            <button class="btn inc-rate" data-order="${esc(orderNumber)}" style="font-size:12px;" title="Rate this seller on TCGplayer (nothing is sent until you approve it)">Rate seller</button>
            <button class="btn inc-escalate" data-order="${esc(orderNumber)}" style="font-size:12px;" title="Email TCGplayer about this order (Grok sends it from your Hotmail after you approve it)">Escalate</button>
            <span style="font-size:12px; color:var(--text-secondary);">${reasons ? 'Following up: ' + esc(reasons.map(r => REASON_LABEL[r] || r).join(', ')) : 'Not on the Follow-ups list'}</span>
        </div>
        ${outboxBlock(orderNumber)}
        ${messagesBlock(orderNumber)}
        <div class="inc-photos"></div>
        <table style="width:100%; font-size:12px; border-collapse:collapse;">
            <thead><tr style="color:var(--text-secondary);"><th style="text-align:left;">Card</th><th style="text-align:left;">Set</th>
                <th style="text-align:left;">Condition</th><th style="text-align:right;">Qty</th><th style="text-align:right;">Each</th></tr></thead>
            <tbody>${lines.map(l => `
                <tr>
                    <td style="padding:3px 4px;">${esc(l.card_name)}${l.card_number ? ` <span style="color:var(--text-secondary);">#${esc(l.card_number)}</span>` : ''}
                        ${l.match_status !== 'matched' ? ' <span style="color:var(--warning);" title="Not tied to an exact variant yet, so it is not counted in On order columns">•</span>' : ''}</td>
                    <td style="padding:3px 4px;">${esc(l.set_label)}</td>
                    <td style="padding:3px 4px;">${esc(l.condition_raw)}</td>
                    <td style="padding:3px 4px; text-align:right;">${l.quantity}</td>
                    <td style="padding:3px 4px; text-align:right;">${money(l.unit_price)}</td>
                </tr>`).join('')}</tbody>
        </table>
        <div style="font-size:11px; color:var(--text-secondary); margin-top:4px;">An orange dot means the line is not tied to one exact card variant yet, so it is not counted in the "On order" columns.</div>`;
    cell.querySelector('.inc-msg')?.addEventListener('click', () => openMessage(container, { orderNumber }));
    cell.querySelector('.inc-escalate')?.addEventListener('click', async () => {
        const m = await import(`./escalate.js?v=${Date.now()}`);
        await m.openEscalateModal(orderNumber, async () => { await loadMessages(); draw(container); });
    });
    cell.querySelector('.inc-rate')?.addEventListener('click', async () => {
        const m = await import(`./rate-sellers.js?v=${Date.now()}`);
        await m.openRateModal(orderNumber, async () => {
            try { state.rateCount = await m.countRateCandidates(); } catch { /* keep */ }
            const b = container.querySelector('.inc-filter[data-f="rate"]'); if (b) b.textContent = `Rate sellers (${state.rateCount})`;
        });
    });
    import(`./order-photos.js?v=${Date.now()}`).then(m => m.renderOrderPhotos(cell.querySelector('.inc-photos'), orderNumber)).catch(() => {});
    cell.querySelectorAll('.inc-ob-edit').forEach(b => b.addEventListener('click', () => {
        const m = (state.outbox.get(orderNumber) || []).find(x => x.id === b.dataset.id);
        if (m) openMessage(container, { orderNumber, draft: m });
    }));
    cell.querySelectorAll('.inc-ob-redraft').forEach(b => b.addEventListener('click', () => {
        const m = (state.outbox.get(orderNumber) || []).find(x => x.id === b.dataset.id);
        if (m) openMessage(container, { orderNumber, draft: { ...m, id: null } });
    }));
    cell.querySelectorAll('.inc-ob-discard').forEach(b => b.addEventListener('click', async () => {
        if (!confirm('Discard this draft?')) return;
        const { error } = await supabase.from('tcg_msg_outbox').delete().eq('id', b.dataset.id).eq('status', 'draft');
        if (error) { alert(error.message); return; }
        await loadMessages(); draw(container);
    }));
    cell.querySelectorAll('.inc-ob-sent').forEach(b => b.addEventListener('click', async () => {
        if (!confirm('Mark this message as sent? Only do this if you saw it on TCGplayer.')) return;
        const { error } = await supabase.rpc('tcg_mark_message_sent', { p_id: b.dataset.id });
        if (error) { alert(error.message); return; }
        callDesktop('/api/tcg/messages/export').catch(() => { /* the next sync removes the file */ });
        await loadMessages(); draw(container);
    }));
    cell.querySelectorAll('.inc-ob-withdraw').forEach(b => b.addEventListener('click', async () => {
        const { error } = await supabase.rpc('tcg_withdraw_message', { p_id: b.dataset.id });
        if (error) { alert(error.message); return; }
        callDesktop('/api/tcg/messages/export').catch(() => { /* the next sync removes the file */ });
        await loadMessages(); draw(container);
    }));
    cell.querySelector('.inc-resolve')?.addEventListener('click', () => setFollowUp(container, orderNumber, false));
    cell.querySelector('.inc-follow')?.addEventListener('click', () => setFollowUp(container, orderNumber, true));
    markSeen(container, orderNumber);
}

// Opens the message window (loaded fresh each time so a new deploy is picked up) and refreshes afterwards.
async function openMessage(container, opts) {
    const m = await import(`./message-seller.js?v=${Date.now()}`);
    await m.openMessageSeller({ ...opts, onDone: async () => { await loadMessages(); draw(container); } });
}

const OB_STATUS = {
    draft: ['draft, not approved yet', 'var(--text-secondary)'],
    approved: ['approved, waiting to be written for Grok (click Sync)', 'var(--warning)'],
    exported: ['waiting for Grok to send it', 'var(--warning)'],
    sent: ['sent', 'var(--success)'],
    failed: ['FAILED', 'var(--danger)'],
    unknown: ['no answer from Grok, check TCGplayer before sending again', 'var(--danger)'],
};

// hours since it was handed to Grok with no result back (0 when not waiting)
const waitedHours = (m) => m.status === 'exported' && m.exported_at ? Math.floor((Date.now() - new Date(m.exported_at).getTime()) / 3600000) : 0;

// Messages you wrote to the seller from here, with where each one stands.
function outboxBlock(orderNumber) {
    const list = state.outbox.get(orderNumber) || [];
    if (!list.length) return '';
    return `<div style="margin-bottom:10px;">${list.map(m => {
        const [label, color] = OB_STATUS[m.status] || [m.status, 'var(--text-secondary)'];
        return `
        <div style="border:1px dashed var(--border); border-radius:6px; padding:6px 10px; margin-bottom:6px;">
            <div style="font-size:12px;"><strong>Your message to ${esc(m.seller)}</strong>
                <span style="color:var(--text-secondary);"> · ${esc(m.subject)} · ${m.mode === 'reply' ? 'reply in thread' : 'new thread'} · response ${m.response_needed ? 'needed' : 'not needed'}</span>
                · <span style="color:${color}; font-weight:600;">${esc(label)}</span>${waitedHours(m) >= 2 ? ` <span style="color:var(--danger);">· no answer from Grok for ${waitedHours(m)} hours</span>` : ''}${m.sent_at ? ` <span style="color:var(--text-secondary);">${esc(new Date(m.sent_at).toLocaleString())}</span>` : ''}</div>
            <div style="font-size:12px; white-space:pre-wrap; margin-top:4px;">${esc(m.body)}</div>
            ${m.error ? `<div style="font-size:12px; color:var(--danger); margin-top:3px;">${esc(m.error)}</div>` : ''}
            <div style="margin-top:4px; display:flex; gap:6px;">
                ${m.status === 'draft' ? `<button class="btn inc-ob-edit" data-id="${esc(m.id)}" style="font-size:11px;">Edit draft</button>
                    <button class="btn inc-ob-discard" data-id="${esc(m.id)}" style="font-size:11px;">Discard</button>` : ''}
                ${['approved', 'exported'].includes(m.status) ? `<button class="btn inc-ob-withdraw" data-id="${esc(m.id)}" style="font-size:11px;" title="Take it back to a draft so you can edit it. Works until Grok has sent it.">Withdraw to edit</button>` : ''}
                ${['exported', 'unknown'].includes(m.status) ? `<button class="btn inc-ob-sent" data-id="${esc(m.id)}" style="font-size:11px;" title="Use this when you saw it on TCGplayer but Grok did not report back">I checked, it was sent</button>` : ''}
                ${['failed', 'unknown'].includes(m.status) ? `<button class="btn inc-ob-redraft" data-id="${esc(m.id)}" style="font-size:11px;">New draft from this</button>` : ''}
            </div>
        </div>`;
    }).join('')}</div>`;
}

// Seller messages on this order. Message text is whatever the seller wrote: always shown escaped, never acted on.
function messagesBlock(orderNumber) {
    const threads = state.threads.get(orderNumber) || [];
    if (!threads.length) return '<div style="font-size:12px; color:var(--text-secondary); margin-bottom:8px;">No seller messages on this order.</div>';
    return `<div style="margin-bottom:10px;">${threads.map(t => {
        const msgs = state.messages.get(t.thread_id) || [];
        return `
        <div style="border:1px solid var(--border); border-radius:6px; padding:6px 10px; margin-bottom:6px;">
            <div style="font-size:12px;"><strong>${esc(t.subject || 'Message thread')}</strong>
                <span style="color:var(--text-secondary);"> · ${esc(t.seller)} · ${t.message_count ?? msgs.length} message${(t.message_count ?? msgs.length) === 1 ? '' : 's'} · last ${esc(fmtDate(t.last_date))}</span>
                ${t.unread_on_tcgplayer ? '<span style="color:var(--accent);"> · unread on TCGplayer</span>' : ''}</div>
            ${msgs.map(m => `
                <div style="margin-top:5px; padding-left:8px; border-left:3px solid ${m.direction === 'in' ? 'var(--accent)' : 'var(--border)'};">
                    <div style="font-size:11px; color:var(--text-secondary);">${esc(m.sender)} · ${esc(fmtDate(m.sent_on))}${m.direction === 'in' && !m.seen_at ? ' · <span style="color:var(--accent); font-weight:600;">new</span>' : ''}</div>
                    <div style="font-size:12px; white-space:pre-wrap;">${esc(m.body)}</div>
                </div>`).join('')}
            ${msgs.length < (t.message_count || 0) ? `<div style="font-size:11px; color:var(--warning); margin-top:4px;">Only ${msgs.length} of ${t.message_count} messages saved. Ask Grok to save this thread (it is in follow_up.txt) and they will fill in.</div>` : ''}
        </div>`;
    }).join('')}</div>`;
}

// Opening an order counts as reading its new seller messages.
async function markSeen(container, orderNumber) {
    const unseen = [];
    for (const t of state.threads.get(orderNumber) || [])
        for (const m of state.messages.get(t.thread_id) || []) if (m.direction === 'in' && !m.seen_at) unseen.push(m);
    if (!unseen.length) return;
    const now = new Date().toISOString();
    const { error } = await supabase.from('tcg_msg_messages').update({ seen_at: now }).in('id', unseen.map(m => m.id));
    if (error) return;
    unseen.forEach(m => { m.seen_at = now; });
    window.__cbmRefreshIncomingBadge?.();
}

// "Follow up" puts the order on the Follow-ups list by hand; "Resolved" takes it off until a seller message arrives.
async function setFollowUp(container, orderNumber, on) {
    const row = on ? { order_number: orderNumber, manual: true, resolved_at: null, updated_at: new Date().toISOString() }
                   : { order_number: orderNumber, manual: false, resolved_at: new Date().toISOString(), updated_at: new Date().toISOString() };
    const { error } = await supabase.from('tcg_followups').upsert(row, { onConflict: 'order_number' });
    if (error) { alert(`Could not save: ${error.message}`); return; }
    await loadMessages();
    draw(container);
}

// Copies the order's cards into Staging Review (once; a second click just opens it again) and
// marks the order received. Then Staging Review opens on that order's batch, where each card can
// be marked Short (did not arrive) or Hold (set aside) before pushing the rest to inventory.
async function openInStaging(container, btn) {
    const o = state.orders.find(x => x.order_number === btn.dataset.order);
    if (!o.received_at && !confirm(`Open ${o.seller}'s order in Staging Review?

Its ${o.quantity ?? ''} cards are added to staging and the order is marked received.`)) return;
    btn.disabled = true;
    const { data, error } = await supabase.rpc('stage_tcg_order', { p_order: o.order_number });
    if (error) { btn.disabled = false; alert(`Could not stage this order: ${error.message}`); return; }
    window.__cbmStagingPreset = { import_batch: data.batch_id };
    window.__cbmRefreshIncomingBadge?.();
    location.hash = '#staging';
}

// Saves a tracking number typed in by hand (e.g. read off the package label). TCGplayer's own page
// may say "no tracking"; the daily job keeps what is saved here. Delivery dates are filled in later
// from the tracking page (the "Update delivery dates" button).
async function saveTracking(container, orderNumber, raw) {
    const n = (raw || '').replace(/[\s-]/g, '').toUpperCase();
    const o = state.orders.find(x => x.order_number === orderNumber);
    const patch = n
        ? { tracking_number: n, tracking_url: `https://tcgp.shipment.co/track/${n}`,
            carrier: n.startsWith('1Z') ? 'UPS' : /^\d{20,34}$/.test(n) ? 'USPS' : null,
            // a different number means the old carrier results no longer apply
            ...(n !== o.tracking_number ? { carrier_status: null, carrier_est_delivery: null, carrier_delivered_on: null, carrier_summary: null, carrier_checked_at: null, carrier_error: null } : {}) }
        : { tracking_number: null, tracking_url: null, carrier: null, carrier_status: null, carrier_est_delivery: null, carrier_delivered_on: null, carrier_summary: null, carrier_checked_at: null, carrier_error: null };
    if (n && !/^[A-Z0-9]{10,40}$/.test(n)) { alert('That does not look like a tracking number (letters and digits, 10 to 40 characters).'); return; }
    const { error } = await supabase.from('tcg_orders').update(patch).eq('order_number', orderNumber);
    if (error) { alert(`Could not save: ${error.message}`); return; }
    Object.assign(o, patch);
    state.editTrack = null;
    draw(container);
}

// "Sync": the desktop reads whatever Grok saved in the Dropbox inbox (order pages, message pages,
// tracking files) and rewrites follow_up.txt; then this page reloads its data.
// ── Held cards in a window over this page ─────────────────────────────────────
// The Held page (held.js) draws into any container, so it opens here without leaving Incoming.
// Closes with X, Esc, a click outside, or when something inside it sends you to another page.
async function openHeldModal() {
    if (document.getElementById('held-modal')) return;
    const overlay = document.createElement('div');
    overlay.id = 'held-modal';
    overlay.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.65); display:flex; align-items:center; justify-content:center; z-index:900;';
    overlay.innerHTML = `
        <div style="background:var(--bg); border:1px solid var(--border); border-radius:10px; width:min(1200px, 96vw); height:92vh; display:flex; flex-direction:column;">
            <div style="display:flex; align-items:center; padding:8px 14px; border-bottom:1px solid var(--border);">
                <strong>Held</strong>
                <button class="btn" id="held-modal-x" style="margin-left:auto;" title="Close (Esc)">✕</button>
            </div>
            <div id="held-modal-body" style="flex:1; overflow:auto; padding:6px 18px 18px;"></div>
        </div>`;
    document.body.appendChild(overlay);
    const close = () => {
        overlay.remove();
        document.removeEventListener('keydown', onKey);
        window.removeEventListener('hashchange', close);
        window.removeEventListener('cbm-sync-done', onSync);
        window.__cbmRefreshHeldBadge?.();
    };
    // Esc closes the window only when no message window is open on top of it
    const onKey = (e) => { if (e.key === 'Escape' && !document.querySelector('[style*="z-index:1000"], [style*="z-index: 1000"]')) close(); };
    // a sync finished while it is open: reload the list unless something is being typed in
    const onSync = () => { const b = overlay.querySelector('#held-modal-body'); if (b && !isEditing(b)) import(`./held.js?v=${Date.now()}`).then(m => m.renderHeld(b)); };
    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', close);
    window.addEventListener('cbm-sync-done', onSync);
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
    overlay.querySelector('#held-modal-x').addEventListener('click', close);
    const { renderHeld } = await import(`./held.js?v=${Date.now()}`);
    await renderHeld(overlay.querySelector('#held-modal-body'));
}

// ── automatic sync (auto-sync.js) ─────────────────────────────────────────────
// The sync runs in the background; the page stays usable. When it finishes, only what changed is redrawn.
function bindSync(container) {
    const old = window.__cbmIncSyncHandlers;
    if (old) { window.removeEventListener('cbm-sync-state', old.state); window.removeEventListener('cbm-sync-done', old.done); }
    const h = {
        state: (e) => {
            if (!container.isConnected) return;
            const btn = container.querySelector('#inc-sync'), msg = container.querySelector('#inc-sync-msg');
            if (btn) { btn.disabled = !!e.detail.running; btn.textContent = e.detail.running ? 'Syncing...' : 'Sync'; }
            if (msg) msg.textContent = e.detail.msg || '';
        },
        done: () => { if (container.isConnected) softRefresh(container); },
    };
    window.__cbmIncSyncHandlers = h;
    window.addEventListener('cbm-sync-state', h.state);
    window.addEventListener('cbm-sync-done', h.done);
}

// one comparable string per order: the order, its alerts, follow-up flags, messages and outbox
function snapshot() {
    const m = new Map();
    for (const o of state.orders) {
        const n = o.order_number;
        const threads = state.threads.get(n) || [];
        m.set(n, JSON.stringify([o, state.alerts.get(n), state.followups.get(n), state.manualFollow.get(n), state.outbox.get(n),
            threads, threads.map(t => state.messages.get(t.thread_id))]));
    }
    return m;
}

const isEditing = (root) => !!root && root.contains(document.activeElement) && document.activeElement.matches('input, textarea, select');

async function softRefresh(container) {
    if (state.refreshing) return;
    state.refreshing = true;
    try {
        const before = snapshot();
        try { await load(); } catch { return; }                    // keep what is on screen
        if (!container.isConnected) return;
        const after = snapshot();
        const changed = new Set();
        for (const [k, v] of after) if (before.get(k) !== v) changed.add(k);
        for (const k of before.keys()) if (!after.has(k)) changed.add(k);

        // top strip, totals, "Needs a look" and the tab counts
        const top = container.querySelector('#inc-top');
        if (top && !isEditing(top)) { top.innerHTML = topHtml(); wireTop(container); }
        const { counts } = derived();
        container.querySelectorAll('.inc-filter').forEach(b => {
            const f = FILTERS.find(x => x[0] === b.dataset.f);
            if (f) b.textContent = `${f[1]} (${counts[f[0]]})`;
        });
        const fix = container.querySelector('#inc-fix');
        if (fix) fix.textContent = `Fix card matches${state.toFix ? ` (${state.toFix} lines)` : ''}`;
        window.__cbmRefreshIncomingBadge?.();
        window.__cbmSyncLogChanges?.([...changed].map(n => { const o = state.orders.find(x => x.order_number === n); return o ? `${o.seller} (${n.slice(0, 8)})` : n; }));
        if (state.filter === 'messages') { if (changed.size && !isEditing(container.querySelector('#inc-table'))) drawTable(container); return; }
        if (state.filter === 'rate' || !changed.size) return;      // the Rate sellers screen is redrawn when you open it

        const wrap = container.querySelector('#inc-table');
        if (!wrap) return;
        const want = visible().map(o => o.order_number);
        const have = [...wrap.querySelectorAll('tr.inc-row')].map(tr => tr.dataset.order);
        const sameList = want.length === have.length && want.every((n, i) => n === have[i]);
        if (!sameList) {                                            // an order arrived, left or moved: redraw the table only
            if (!state.editTrack && !isEditing(wrap)) drawTable(container);
            return;
        }
        for (const n of want) {
            if (!changed.has(n) || state.editTrack === n) continue;
            const old = wrap.querySelector(`tr.inc-row[data-order="${CSS.escape(n)}"]`);
            const detail = wrap.querySelector(`#inc-detail-${CSS.escape(n)}`);
            if (!old || old.contains(document.activeElement) || detail?.contains(document.activeElement)) continue;   // being edited: leave it
            const tmp = document.createElement('table');
            tmp.innerHTML = `<tbody>${rowHtml(state.orders.find(o => o.order_number === n))}</tbody>`;
            wireRows(container, tmp);
            detail?.remove();
            old.replaceWith(...tmp.querySelector('tbody').children);
            if (state.openOrder === n) showLines(container, n);
        }
    } finally {
        state.refreshing = false;
    }
}

async function setReceived(container, orderNumber, received) {
    const patch = received
        ? { received_at: new Date().toISOString(), received_by: 'manual' }
        : { received_at: null, received_by: null };
    const { error } = await supabase.from('tcg_orders').update(patch).eq('order_number', orderNumber);
    if (error) { alert(`Could not update: ${error.message}`); return; }
    Object.assign(state.orders.find(o => o.order_number === orderNumber), patch);
    window.__cbmRefreshIncomingBadge?.();
    draw(container);
}
