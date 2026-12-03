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
const FILTERS = [['todo', 'To do'], ['onway', 'On the way'], ['done', 'Done']];

const REASON_LABEL = {
    on_order: 'on order', held: 'held cards', short: 'missing cards', refund: 'refund to review',
    active_thread: 'recent messages', awaiting_reply: 'waiting on seller', manual: 'manual',
};

const state = { rateCount: 0, outbox: new Map(), followups: new Map(), manualFollow: new Map(), threads: new Map(), messages: new Map(), toFix: 0, orders: [], alerts: new Map(), lines: new Map(), files: [], filter: 'todo', openOrder: null, seller: '', editTrack: null, refreshing: false };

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
        fetchAll(() => supabase.from('tcg_msg_messages').select('id, thread_id, order_number, position, sender, sent_on, body, direction, seen_at, first_seen_at')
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
    try {   // refunds received outside TCGplayer (PayPal...): added to the order row's "refunded" line
        const { data } = await supabase.from('tcg_external_refunds').select('order_number, amount, method').limit(5000);
        state.extRefunds = new Map();
        for (const x of data || []) {
            const e = state.extRefunds.get(x.order_number) || { amount: 0, methods: new Set() };
            e.amount += Number(x.amount); e.methods.add(x.method);
            state.extRefunds.set(x.order_number, e);
        }
    } catch { state.extRefunds = new Map(); }
    try {
        const { data } = await supabase.from('tcg_order_lines').select('order_number').neq('match_status', 'matched').limit(5000);
        state.unmatched = new Map();
        const rc = await supabase.from('v_tcg_rate_candidates').select('order_number').limit(5000);
        state.ratable = new Set((rc.data || []).map(x => x.order_number));
        for (const l of data || []) state.unmatched.set(l.order_number, (state.unmatched.get(l.order_number) || 0) + 1);
    } catch { state.unmatched = new Map(); }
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

// The sidebar badge shows the To do count. index.html asks for it on sign-in and after changes on other pages.
export async function countTodo() {
    await load();
    return state.orders.filter(o => todoReasons(o).length).length;
}
function setIncomingBadge(n) {
    const badge = document.getElementById('incoming-badge');
    if (!badge) return;
    badge.textContent = n;
    badge.style.display = n > 0 ? 'inline-block' : 'none';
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
// each tab remembers its own sort; To do opens on last activity (newest first)
const SORTS = (window.__cbmIncSorts ||= { todo: { key: 'activity', asc: false }, onway: { key: 'ordered', asc: false }, done: { key: 'ordered', asc: false } });
const curSort = () => SORTS[state.filter] || SORTS.onway;
const SORT_KEYS = {
    ordered: (o) => day(o.ordered_on) || '',
    activity: (o) => lastActivity(o).key || '',
    seller: (o) => String(o.seller || '').toLowerCase(),
    expected: (o) => expectedOn(o) || '9999-12-31',
};
function sortRows(rows) {
    const SORT = curSort();
    const f = SORT_KEYS[SORT.key] || SORT_KEYS.ordered;
    const dir = SORT.asc ? 1 : -1;
    return rows.map(o => [f(o), o]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0) * dir
        || String(b[1].ordered_on).localeCompare(String(a[1].ordered_on))).map(x => x[1]);
}
const sortTh = (key, label, align = 'left') =>
    `<th class="inc-sort" data-k="${key}" style="text-align:${align}; cursor:pointer; user-select:none;" title="Sort by ${label}">${label}${curSort().key === key ? (curSort().asc ? ' ▲' : ' ▼') : ''}</th>`;

function visible() {
    const q = state.seller.trim().toLowerCase();
    return sortRows(state.orders.filter(o => {
        // typing in the search box looks through every order, whatever tab you are on
        if (q) return `${o.seller} ${o.order_number} ${o.tracking_number || ''}`.toLowerCase().includes(q);
        const why = todoReasons(o);
        switch (state.filter) {
            case 'todo': return why.length > 0 && (TV.sub === 'all' || why.includes(TV.sub));
            case 'onway': return isOpen(o) && !why.length && !markedDone(o) && (TV.onway === 'late' ? isLate(o) : TV.onway === 'delivered' ? isDelivered(o) : true);
            case 'done': return !why.length && (o.status === 'cancelled' || !!o.received_at || markedDone(o));
        }
        return true;
    }));
}

// Tab counts (To do / On the way / Done) and the totals above the tabs.
function derived() {
    const open = state.orders.filter(isOpen);
    const flagged = open.filter(o => state.alerts.has(o.order_number));
    const todo = state.orders.filter(o => todoReasons(o).length);
    const counts = {
        todo: todo.length,
        onway: open.filter(o => !todoReasons(o).length && !markedDone(o)).length,
        done: state.orders.filter(o => !todoReasons(o).length && (o.status === 'cancelled' || o.received_at || markedDone(o))).length,
    };
    return { open, flagged, counts };
}

function topHtml() {
    const { open, counts: { todo: todoCount } } = derived();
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
            <div style="${todoCount ? 'color:var(--warning);' : ''}"><span style="font-size:22px; font-weight:600;">${todoCount}</span> to do</div>
        </div>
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
        state.filter = 'todo'; state.openOrder = a.dataset.order; draw(container);
    }));
}

// ── To do: every order that needs you, once, with the reasons as tags ────────────────────────────
// An order leaves To do by itself when its reasons are cleared (message read, marked received, problem settled...),
// or when you click Done. A Done order comes back only when something new happens after that: the seller writes,
// or the carrier delivers it. Reopen (on the Done tab) puts it back at once.
const TODO = [
    ['new_msg', 'New message'], ['waiting', 'Waiting on seller 3+ days'],
    ['shipping', 'Shipping problem'], ['problem', 'Held / missing cards'],
    ['going', 'Message going out'], ['flagged', 'Flagged by you'], ['cancelled', 'Cancelled'],
    ['staged', 'In staging'],
];
const TODO_LABEL = Object.fromEntries(TODO);
// You clicked Done (tcg_followups.resolved_at) and nothing new happened since: no seller message and no delivery after it.
// Messages and deliveries only carry a date, so "after" also counts one the app first saw after you clicked Done
// (a reply later the same day brings the order back).
function markedDone(o) {
    const mf = state.manualFollow.get(o.order_number);
    if (!mf?.resolved_at) return false;
    const at = new Date(mf.resolved_at), day = toKey(mf.resolved_at).slice(0, 10);   // your local date, not UTC
    for (const t of state.threads.get(o.order_number) || [])
        for (const m of state.messages.get(t.thread_id) || [])
            if (m.direction === 'in' && (String(m.sent_on) > day || (m.first_seen_at && new Date(m.first_seen_at) > at))) return false;
    if (o.carrier_delivered_on && !o.received_at && (String(o.carrier_delivered_on) > day
        || (String(o.carrier_delivered_on) === day && o.carrier_checked_at && new Date(o.carrier_checked_at) > at))) return false;
    return true;
}
const TV = (window.__cbmIncTodo ||= { sub: 'all', onway: 'all' });
TV.onway ||= 'all';
// past the estimated delivery date (carrier's date if known) and not delivered: shown as "Late", stays On the way
const isDelivered = (o) => isOpen(o) && !!o.carrier_delivered_on;
const isLate = (o) => isOpen(o) && !o.carrier_delivered_on && (state.alerts.get(o.order_number) || []).some(a => a.alert_type === 'past_estimate');
const daysAgo = (d) => Math.floor((Date.now() - new Date(String(d).slice(0, 10) + 'T12:00:00').getTime()) / 86400000);
function todoReasons(o) {
    const n = o.order_number, out = [];
    const mf = state.manualFollow.get(n);
    const resolvedDay = mf?.resolved_at ? toKey(mf.resolved_at).slice(0, 10) : null;
    let unseen = false, waiting = false, lastMsgDay = null;
    for (const t of state.threads.get(n) || []) {
        const ms = state.messages.get(t.thread_id) || [];
        if (ms.some(m => m.direction === 'in' && !m.seen_at)) unseen = true;
        const l = ms[ms.length - 1];
        if (l && (!lastMsgDay || String(l.sent_on) > lastMsgDay)) lastMsgDay = String(l.sent_on);
        if (l && l.direction === 'out') { const d = daysAgo(l.sent_on); if (d >= 3 && d <= 90) waiting = true; }
    }
    const resolved = resolvedDay && (!lastMsgDay || lastMsgDay <= resolvedDay);
    const open = isOpen(o);
    if (unseen) out.push('new_msg');
    if (waiting && !resolved) out.push('waiting');
    // shipping problems that need you: not shipped after 7 days, or shipped without tracking after 14 days.
    // Being past the estimated delivery date does not put an order here (it still shows on the row as a note).
    if (open && (state.alerts.get(n) || []).some(a => a.alert_type === 'no_tracking_14d' || a.alert_type === 'not_confirmed_7d')) out.push('shipping');
    const fr = state.followups.get(n) || [];
    if (fr.includes('held') || fr.includes('short')) out.push('problem');
    if ((state.outbox.get(n) || []).some(m => ['approved', 'exported', 'failed', 'unknown'].includes(m.status))) out.push('going');
    if (mf?.manual && !mf.resolved_at) out.push('flagged');
    if (o.status === 'cancelled') out.push('cancelled');                             // you rate the seller (if TCGplayer allows) and click Done
    // opened in Staging Review: it stays here until YOU click Done (received_by 'staging_open'; older staged orders are unaffected)
    if (o.received_by === 'staging_open') out.push('staged');
    if (markedDone(o)) return [];
    return out;
}
function todoChipsHtml() {
    const todo = state.orders.filter(o => todoReasons(o).length);
    const chips = [['all', 'All', todo.length], ...TODO.map(([k, l]) => [k, l, todo.filter(o => todoReasons(o).includes(k)).length]).filter(x => x[2] > 0)];
    return `<div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:10px;">${chips.map(([k, l, c]) =>
        `<button class="btn todo-sub" data-s="${k}" style="font-size:12px; ${TV.sub === k ? 'background:var(--accent); color:#fff;' : ''}">${l} (${c})</button>`).join('')}</div>`;
}

function draw(container) {
    const { counts } = derived();
    setIncomingBadge(counts.todo);

    container.innerHTML = `
        <div style="display:flex; align-items:center; gap:12px; margin:14px 0 4px;">
            <h2 style="margin:0;">Incoming orders</h2>
            <button class="btn" id="inc-rate-sellers" style="margin-left:auto;" title="Orders TCGplayer still lets you rate">Rate sellers (${state.rateCount})</button>
            <button class="btn" id="inc-held" title="Cards set aside, missing cards, refunds to review">Held<span class="held-count">${esc(document.getElementById('held-badge')?.textContent > 0 ? ` (${document.getElementById('held-badge').textContent})` : '')}</span></button>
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
    container.querySelector('#inc-rate-sellers').addEventListener('click', () => openRateSellersModal(container));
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
    root.querySelectorAll('.inc-row-reopen').forEach(b => b.addEventListener('click', () => setFollowUp(container, b.dataset.order, true)));
    root.querySelectorAll('.inc-row-flag').forEach(b => b.addEventListener('click', () => setFollowUp(container, b.dataset.order, true)));
    root.querySelectorAll('.todo-unmatched').forEach(b => b.addEventListener('click', async (e) => {
        e.stopPropagation();
        const m = await matchModule();
        await m.renderMatchFixer(container, () => renderIncoming(container));
    }));
    root.querySelectorAll('.inc-stage').forEach(b => b.addEventListener('click', () => openInStaging(container, b)));
    root.querySelectorAll('.inc-recv').forEach(b => b.addEventListener('click', () => setReceived(container, b.dataset.order, true)));
    root.querySelectorAll('.inc-undo').forEach(b => b.addEventListener('click', () => setReceived(container, b.dataset.order, false)));
}

function drawTable(container) {
    const wrap = container.querySelector('#inc-table');
    const rows = visible();
    const searching = !!state.seller.trim();
    const subs = searching ? `<div style="font-size:12px; color:var(--text-secondary); margin-bottom:8px;">Showing matches from every tab.</div>`
        : state.filter === 'todo' ? todoChipsHtml()
        : state.filter === 'onway' ? (() => {
            const all = state.orders.filter(o => isOpen(o) && !todoReasons(o).length && !markedDone(o));
            return `<div style="display:flex; gap:6px; margin-bottom:10px;">${[['all', 'All', all.length], ['delivered', 'Delivered', all.filter(isDelivered).length], ['late', 'Late', all.filter(isLate).length]].map(([k, l, c]) =>
                `<button class="btn onway-sub" data-s="${k}" style="font-size:12px; ${TV.onway === k ? 'background:var(--accent); color:#fff;' : ''}">${l} (${c})</button>`).join('')}</div>`; })()
        : '';
    const wireSubs = () => {
        wrap.querySelectorAll('.todo-sub').forEach(b => b.addEventListener('click', () => { TV.sub = b.dataset.s; drawTable(container); }));
        wrap.querySelectorAll('.onway-sub').forEach(b => b.addEventListener('click', () => { TV.onway = b.dataset.s; drawTable(container); }));
        wrap.querySelectorAll('.todo-rate').forEach(b => b.addEventListener('click', async (e) => {
            e.stopPropagation();
            const m = await import(`./rate-sellers.js?v=${Date.now()}`);
            await m.openRateModal(b.dataset.order, async () => { await load(); draw(container); });
        }));
    };
    if (!rows.length) { wrap.innerHTML = subs + `<p style="color:var(--text-secondary)">${state.filter === 'todo' && !searching ? 'Nothing to do right now.' : 'Nothing here.'}</p>`; wireSubs(); return; }
    wrap.innerHTML = subs + `
        <table style="width:100%; border-collapse:collapse;">
            <thead><tr>
                ${sortTh('ordered', 'Ordered')}${sortTh('activity', 'Last activity')}${sortTh('seller', 'Seller')}<th style="text-align:left;">Status</th>
                ${sortTh('expected', 'Estimated delivery')}<th style="text-align:right;">Cards</th>
                <th style="text-align:right;">Total</th><th></th>
            </tr></thead>
            <tbody>${rows.map(rowHtml).join('')}</tbody>
        </table>`;
    wireRows(container, wrap);
    wireSubs();
    wrap.querySelectorAll('.inc-sort').forEach(th => th.addEventListener('click', () => {
        const k = th.dataset.k, SORT = curSort();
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
                : (o.received_by === 'staging' || o.received_by === 'staging_open')
                    ? `<button class="btn inc-stage" data-order="${esc(o.order_number)}" style="font-size:12px;">Staging Review</button>`
                    : `<span style="font-size:11px; color:var(--text-secondary);">in system</span>`)
            : `<button class="btn btn-primary inc-stage" data-order="${esc(o.order_number)}" style="font-size:12px;">Open in Staging Review</button>`;
    // the workflow button, in the place "Mark received" used to have:
    //   To do -> Done   ·   On the way -> Move to To do   ·   Done (marked by you) -> Reopen
    const why = todoReasons(o);
    const flow = why.length
        ? `<button class="btn inc-row-resolve" data-order="${esc(o.order_number)}" style="font-size:12px;" title="Nothing more to do: move it to Done. It comes back if the seller writes or it gets delivered.">Done</button>`
        : markedDone(o)
            ? `<button class="btn inc-row-reopen" data-order="${esc(o.order_number)}" style="font-size:12px;" title="Put it back on To do (tagged Flagged by you)">Reopen</button>`
            : isOpen(o)
                ? `<button class="btn inc-row-flag" data-order="${esc(o.order_number)}" style="font-size:12px;" title="Put this order on To do (tagged Flagged by you)">Move to To do</button>`
                : '';
    const open = state.openOrder === o.order_number;
    return `
        <tr class="inc-row" data-order="${esc(o.order_number)}" style="cursor:pointer;">
            <td style="padding:8px 6px;">${esc(fmtDate(o.ordered_on))}</td>
            ${(() => { const a = lastActivity(o); return `<td style="padding:8px 6px; white-space:nowrap;">${esc(fmtActivity(a.key))}<div style="font-size:11px; color:var(--text-secondary);">${esc(a.what)}</div></td>`; })()}
            <td style="padding:8px 6px;">
                <div style="font-weight:500;">${esc(o.seller)}</div>
                <div style="font-size:11px; color:var(--text-secondary);">${esc(o.order_number)}</div>
                ${msgHtml(o)}
                ${isDelivered(o) ? `<div style="margin-top:3px;"><span style="font-size:10px; padding:1px 7px; border-radius:9px; border:1px solid var(--success); color:var(--success);" title="The carrier delivered it; open it in Staging Review when you get to it">Delivered</span></div>` : ''}
                ${isLate(o) ? `<div style="margin-top:3px;"><span style="font-size:10px; padding:1px 7px; border-radius:9px; border:1px solid var(--warning); color:var(--warning);" title="Past the estimated delivery date">Late</span></div>` : ''}
                ${isOpen(o) && state.unmatched?.get(o.order_number) ? `<div style="margin-top:3px;"><span class="todo-unmatched" style="font-size:10px; padding:1px 7px; border-radius:9px; border:1px solid var(--border); color:var(--text-secondary); cursor:pointer;" title="Open Fix card matches (this does not change where the order is listed)">card not matched (${state.unmatched.get(o.order_number)})</span></div>` : ''}
                ${(() => { const why = todoReasons(o); if (!why.length) return '';
                    return `<div style="margin-top:3px;">${why.map(w => w === 'cancelled'
                        ? `<span class="todo-rate" data-order="${esc(o.order_number)}" style="font-size:10px; padding:1px 7px; margin-right:3px; border-radius:9px; border:1px solid var(--warning); color:var(--warning); cursor:pointer;" title="Rate this seller (good or bad)">${esc(TODO_LABEL[w])}</span>`
                        : `<span style="font-size:10px; padding:1px 7px; margin-right:3px; border-radius:9px; border:1px solid ${w === 'new_msg' ? 'var(--accent)' : 'var(--warning)'}; color:${w === 'new_msg' ? 'var(--accent)' : 'var(--warning)'};">${esc(TODO_LABEL[w])}</span>`).join('')}
                        </div>`; })()}
                ${!todoReasons(o).length && markedDone(o) ? `<div style="margin-top:3px; font-size:11px; color:var(--text-secondary);">marked done ${esc(fmtActivity(toKey(state.manualFollow.get(o.order_number).resolved_at)))}</div>` : ''}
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
                ${(() => { const x = state.extRefunds?.get(o.order_number); const t = Number(o.refund_total) || 0;
                    if (!t && !x) return '';
                    const how = x ? ` (${t ? money(t) + ' by TCGplayer + ' : ''}${money(x.amount)} ${[...x.methods].map(m => ({ paypal: 'PayPal', venmo: 'Venmo', check: 'check', cash: 'cash', other: 'other' }[m] || m)).join('/')})` : '';
                    return `<div style="font-size:11px; color:var(--warning);">refunded ${money(t + (x ? x.amount : 0))}${how}</div>`; })()}
            </td>
            <td style="padding:8px 6px; text-align:right; white-space:nowrap;">${action} ${flow}</td>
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
    const ord = state.orders.find(x => x.order_number === orderNumber);
    const reasons = ord ? todoReasons(ord) : [];
    const switchBtn = reasons.length
        ? `<button class="btn inc-resolve" data-order="${esc(orderNumber)}" style="font-size:12px;" title="Nothing more to do: move it to Done. It comes back if the seller writes or it gets delivered.">Done</button>`
        : `<button class="btn inc-follow" data-order="${esc(orderNumber)}" style="font-size:12px;" title="Put this order on To do">Flag for To do</button>`;
    cell.innerHTML = `
        <div style="display:flex; gap:8px; align-items:center; margin:4px 0 8px;">
            ${switchBtn}
            <button class="btn btn-primary inc-msg" data-order="${esc(orderNumber)}" style="font-size:12px;" title="Write a message to this seller (nothing is sent until you approve it)">Message seller</button>
            <button class="btn inc-rate" data-order="${esc(orderNumber)}" style="font-size:12px;" title="Rate this seller on TCGplayer (nothing is sent until you approve it)">Rate seller</button>
            <button class="btn inc-escalate" data-order="${esc(orderNumber)}" style="font-size:12px;" title="Email TCGplayer about this order (Grok sends it from your Hotmail after you approve it)">Escalate</button>
            ${ord && (Number(ord.refund_total) > 0 || ord.received_at) ? `<button class="btn inc-refund-inv" data-order="${esc(orderNumber)}" style="font-size:12px;" title="The order was refunded (by TCGplayer, or by the seller through PayPal...) after its cards went into inventory: lower their cost">Refund → inventory cost</button>` : ''}
            <span style="font-size:12px; color:var(--text-secondary);">${reasons.length ? 'To do: ' + esc(reasons.map(w => TODO_LABEL[w]).join(', ')) : 'Nothing to do on this order'}</span>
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
    cell.querySelector('.inc-refund-inv')?.addEventListener('click', async () => {
        const m = await import(`./refund-inventory.js?v=${Date.now()}`);
        await m.openRefundInventory(orderNumber);
    });
    cell.querySelector('.inc-escalate')?.addEventListener('click', async () => {
        const m = await import(`./escalate.js?v=${Date.now()}`);
        await m.openEscalateModal(orderNumber, async () => { await loadMessages(); draw(container); });
    });
    cell.querySelector('.inc-rate')?.addEventListener('click', async () => {
        const m = await import(`./rate-sellers.js?v=${Date.now()}`);
        await m.openRateModal(orderNumber, async () => {
            try { state.rateCount = await m.countRateCandidates(); } catch { /* keep */ }
            const b = container.querySelector('#inc-rate-sellers'); if (b) b.textContent = `Rate sellers (${state.rateCount})`;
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
    setIncomingBadge(derived().counts.todo);
}

// Done = resolved_at now (the order leaves To do until something new happens); Move to To do / Reopen = manual flag.
async function reopenOrder(container, orderNumber) {
    const { error } = await supabase.from('tcg_followups').upsert(
        { order_number: orderNumber, manual: false, resolved_at: null, updated_at: new Date().toISOString() }, { onConflict: 'order_number' });
    if (error) { alert(`Could not save: ${error.message}`); return; }
    await loadMessages();
    draw(container);
}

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

Its ${o.quantity ?? ''} cards are added to staging. The order moves to To do (In staging) and stays there until you click Done.`)) return;
    btn.disabled = true;
    const { data, error } = await supabase.rpc('stage_tcg_order', { p_order: o.order_number });
    if (error) { btn.disabled = false; alert(`Could not stage this order: ${error.message}`); return; }
    window.__cbmStagingPreset = { import_batch: data.batch_id };
    setIncomingBadge(derived().counts.todo);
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
async function openRateSellersModal(container) {
    if (document.getElementById('rate-sellers-modal')) return;
    const overlay = document.createElement('div');
    overlay.id = 'rate-sellers-modal';
    overlay.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.65); display:flex; align-items:center; justify-content:center; z-index:900;';
    overlay.innerHTML = `
        <div style="background:var(--bg); border:1px solid var(--border); border-radius:10px; width:min(1100px, 96vw); height:92vh; display:flex; flex-direction:column;">
            <div style="display:flex; align-items:center; padding:8px 14px; border-bottom:1px solid var(--border);">
                <strong>Rate sellers</strong>
                <button class="btn" id="rs-modal-x" style="margin-left:auto;" title="Close (Esc)">✕</button>
            </div>
            <div id="rs-modal-body" style="flex:1; overflow:auto; padding:6px 18px 18px;"></div>
        </div>`;
    document.body.appendChild(overlay);
    const close = () => {
        overlay.remove(); document.removeEventListener('keydown', onKey); window.removeEventListener('hashchange', close);
        const b = container.querySelector('#inc-rate-sellers'); if (b) b.textContent = `Rate sellers (${state.rateCount})`;
    };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    window.addEventListener('hashchange', close);
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
    overlay.querySelector('#rs-modal-x').addEventListener('click', close);
    const m = await import(`./rate-sellers.js?v=${Date.now()}`);
    await m.renderRateSellers(overlay.querySelector('#rs-modal-body'), { onChange: (n) => { state.rateCount = n; } });
}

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
        m.set(n, JSON.stringify([o, state.extRefunds?.get(n)?.amount, state.alerts.get(n), state.followups.get(n), state.manualFollow.get(n), state.outbox.get(n),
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
        setIncomingBadge(counts.todo);
        container.querySelectorAll('.inc-filter').forEach(b => {
            const f = FILTERS.find(x => x[0] === b.dataset.f);
            if (f) b.textContent = `${f[1]} (${counts[f[0]]})`;
        });
        const fix = container.querySelector('#inc-fix');
        if (fix) fix.textContent = `Fix card matches${state.toFix ? ` (${state.toFix} lines)` : ''}`;
        setIncomingBadge(derived().counts.todo);
        window.__cbmSyncLogChanges?.([...changed].map(n => { const o = state.orders.find(x => x.order_number === n); return o ? `${o.seller} (${n.slice(0, 8)})` : n; }));
        if (!changed.size) return;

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
    setIncomingBadge(derived().counts.todo);
    draw(container);
}
