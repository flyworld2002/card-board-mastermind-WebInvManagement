// listing-pricing.js
// Listing pricing page — docs/plans/listing-pricing-system.md (Card-Board-MasterMind repo).
//
// Post-pivot model: a listing_templates row IS the listing (template.listing_id
// == the eBay Item #). The card roster is explicit (listing_card_assignments),
// not inferred from whatever happens to be synced in platform_listings —
// a roster row can be 'active' (live, has a platform_listings row) or
// 'queued' (planned, not live on eBay yet). Grouping is manual:
// listing_card_groups are created inline on this page, cards are assigned
// to a group by selection, and a group's profile_id IS the pricing rule.
//
// Resolution ALWAYS comes from the resolve_listing_prices() Postgres RPC —
// never recomputed here — so this page and the Python push job can never
// disagree.

import { supabase, formatPrice } from './shared.js';

// picking_api.py config — mirrors picking.js's constants (same service,
// same shared secret). Keep these two in sync with picking.js if the
// desktop's Tailscale address or token ever changes.
const PICKING_API_URL = 'https://desktop-tu1m2fc.tail2c58d7.ts.net:8765';
const PICKING_API_TOKEN = 'I1knbOJAve_UZJQHAFZANds9-HalgCxcRJw1GXDg404';

function escapeHtml(str) {
    return String(str ?? '').replace(/[&<>"']/g, c => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
}

function cardLabel(r) {
    // preview_name is the computed DEFAULT eBay variation name (via
    // render_variation_name(), set for every queued row in loadListing()),
    // including the template's name_format prefix (e.g. "SVP 014
    // Koraidon") — use it for this generic row-identification label
    // instead of the bare "{number} {name}" fallback. Deliberately NOT
    // custom_name: a custom override (e.g. "...Holo") is real eBay-push
    // text, not an identifier, and only the roster row's own name input
    // (rowHTML()) should ever display/edit it.
    if (r.preview_name) return r.preview_name;
    return r.card_name ? `${r.card_number ?? ''} ${r.card_name}`.trim() : r.derived_label;
}

// "was $X (+N%)" under the Market price input — previous_market_price
// (migration 054) is only ever set the moment a refresh changes the
// price, so null here just means "unchanged since last refresh" (or no
// refresh has run since this column shipped), not missing data.
function marketPriceChangeHTML(r) {
    const prev = r.previous_market_price;
    const curr = r.market_price;
    if (prev == null || curr == null || Number(prev) === Number(curr)) return '';
    const pct = ((curr - prev) / prev) * 100;
    const up = pct > 0;
    const color = up ? 'var(--success)' : 'var(--danger)';
    const arrow = up ? '▲' : '▼';
    return `<div style="font-size:10px; color:${color}; white-space:nowrap;" title="was ${formatPrice(prev)}">
        ${arrow} ${Math.abs(pct).toFixed(1)}% <span style="color:var(--text-secondary);">(was ${formatPrice(prev)})</span>
    </div>`;
}

// Same thumbnail + hover-zoom convention as picking.js: a small fixed
// image (class="card-thumb") that a page-level mouseover listener blows
// up into a floating preview near the cursor.
function imgHtml(url) {
    if (!url) return `<div style="width:40px; height:56px; background:var(--bg-tertiary); border-radius:3px; border:1px solid var(--border);"></div>`;
    return `<img src="${escapeHtml(url)}" alt="" loading="lazy" class="card-thumb"
                style="width:40px; height:56px; object-fit:cover; border-radius:3px; border:1px solid var(--border); cursor:zoom-in;"
                onerror="this.replaceWith(Object.assign(document.createElement('div'),
                    {style:'width:40px;height:56px;background:var(--bg-tertiary);border-radius:3px;border:1px solid var(--border);'}))">`;
}

// Shared between rowHTML() (full render) and refreshRowDerivedCells()
// (in-place patch after staging a picture) so the two never drift.
function thumbTitle(r) {
    const staged = r.card_photo_id || r.eps_picture_url;
    if (r.status === 'active') {
        return staged
            ? 'Click to manage/replace this card\'s photo (reassigning here doesn\'t change eBay until you push the photo live)'
            : 'Click to pick an existing photo or upload new (doesn\'t change eBay until you push the photo live)';
    }
    return staged
        ? 'Picture staged for eBay — click to manage/replace'
        : 'Click to manage photos for eBay (pick an existing one or upload new — attaches when this card is pushed live)';
}

function thumbInnerHTML(r) {
    const staged = r.card_photo_id || r.eps_picture_url;
    return `
        ${imgHtml(r.card_photo_front_url || r.eps_picture_url || r.image_url)}
        ${staged ? '<span style="position:absolute; top:-4px; right:-4px; background:var(--success); color:#000; font-size:10px; font-weight:700; border-radius:50%; width:14px; height:14px; display:flex; align-items:center; justify-content:center;">&#10003;</span>' : ''}
    `;
}

// Hover-to-zoom preview, one shared floating element cached on window
// (index.html re-imports this module with a fresh ?v= on every
// navigation) — mirrors picking.js's setupImagePreview() exactly.
function setupImagePreview(container) {
    let preview = window.__cbmListingPricingPreview;
    if (!preview) {
        preview = document.createElement('div');
        preview.id = 'cbm-listing-pricing-img-preview';
        preview.style.cssText = `
            position:fixed; pointer-events:none; z-index:9999; display:none;
            border:1px solid var(--border); border-radius:6px; overflow:hidden;
            box-shadow:0 8px 28px rgba(0,0,0,0.5); background:var(--bg-secondary);
        `;
        const img = document.createElement('img');
        img.style.cssText = 'display:block; max-width:280px; max-height:390px;';
        preview.appendChild(img);
        document.body.appendChild(preview);
        window.__cbmListingPricingPreview = preview;
    }

    container.addEventListener('mouseover', (e) => {
        const t = e.target.closest('img.card-thumb');
        if (!t || !t.src) return;
        preview.firstChild.src = t.src;
        preview.style.display = 'block';
    });

    container.addEventListener('mousemove', (e) => {
        if (preview.style.display !== 'block') return;
        const pad = 16;
        let x = e.clientX + pad;
        let y = e.clientY + pad;
        if (x + 300 > window.innerWidth) x = e.clientX - 300 - pad;
        if (y + 400 > window.innerHeight) y = Math.max(8, window.innerHeight - 400);
        preview.style.left = `${x}px`;
        preview.style.top = `${y}px`;
    });

    container.addEventListener('mouseout', (e) => {
        if (e.target.closest('img.card-thumb')) preview.style.display = 'none';
    });
}

let state = {
    platform: 'ebay',
    listingId: '',
    templateId: null,        // primary lookup key once a template is open — set by
                              // openTemplate(), works whether or not listing_id is set yet
    accountNum: 1,
    templates: [],           // all listing_templates rows (landing view)
    restockCounts: new Map(), // template_id -> count of v_restock_candidates rows (landing view)
    template: null,          // the one currently open, or null when on the landing view
    resolvedRows: [],        // resolve_listing_prices() output
    listingRowsByPLId: {},   // platform_listing_id -> platform_listings row (sync_enabled/status/pushed_*/external_id)
    onTheWay: new Map(),     // variant_id -> { qty, orders: [{ order_number, seller, status, est, tracking, qty }] } — open TCGplayer orders
    groups: [],              // listing_card_groups for this template
    profiles: [],
    unimportedCount: 0,      // platform_listings rows for this listing_id not yet in the roster
    selected: new Set(),     // selected listing_card_assignments.row_id values
    // Pure display filters over state.resolvedRows (Fei 2026-10-26 #3/#4)
    // — never re-fetched for, just narrow which rows renderBody() groups
    // into the group sections, so toggling is a plain re-render.
    rowFilters: { onlyChanged: false, onlyMarketChanged: false },
    templateSort: { key: 'name', dir: 'asc' },  // landing-view template list sort
    templateFilters: { search: '', platform: '', account: '', kind: '' },  // landing-view filters
};

// Shift-click range-select anchor — index into the flat, top-to-bottom
// checkbox list (spans group boundaries), not part of `state` since it's
// pure UI interaction state, not data.
let lastClickedCheckboxIndex = null;

export async function renderListingPricing(container) {
    container.innerHTML = shellHTML();
    setupImagePreview(container);
    container.querySelector('#lp-refresh-btn').addEventListener('click', () => refreshCurrentView(container));
    const { data } = await supabase.from('pricing_profiles').select('*').order('name');
    state.profiles = data || [];
    await renderTemplatesList(container);
}

// Re-runs whichever load path produced whatever's currently in #lp-body,
// without navigating away first — added because Postgres statement
// timeouts on resolve_listing_prices() occasionally leave the roster view
// stuck on "Failed to load listing", and going back to the templates list
// just to reopen the same template was the only prior recovery path.
async function refreshCurrentView(container) {
    if (state.templateId) {
        await loadListing(container);
    } else {
        await renderTemplatesList(container);
    }
}

function shellHTML() {
    return `
        <div style="display:flex; align-items:center; justify-content:space-between; gap:12px; margin:0 0 4px;">
            <h2 style="margin:0;">Listing pricing</h2>
            <button id="lp-refresh-btn" class="btn" type="button">Refresh</button>
        </div>
        <p style="color:var(--text-secondary); font-size:13px; margin:0 0 16px;">
            docs/plans/listing-pricing-system.md — a template IS the listing;
            cards belong to it via an explicit roster, grouped however you like.
        </p>
        <div id="lp-body"></div>
    `;
}

// ----------------------------------------------------------------
// Landing view — list of templates (= listings). Click one to open its
// roster/groups view; "+ New template" to create one.
// ----------------------------------------------------------------

// Sortable landing-view columns. 'picture' isn't included — sorting by
// image presence isn't useful, it's display-only like imgHtml() is
// everywhere else on this page.
const TEMPLATE_SORT_COLUMNS = [
    ['name', 'Name'],
    ['listing_id', 'eBay Item #'],
    ['platform', 'Platform'],
    ['account', 'Account'],
    ['listing_kind', 'Kind'],
];

function sortTemplates() {
    const { key, dir } = state.templateSort;
    const mul = dir === 'asc' ? 1 : -1;
    state.templates.sort((a, b) => {
        const av = (a[key] ?? '').toString().toLowerCase();
        const bv = (b[key] ?? '').toString().toLowerCase();
        if (av < bv) return -1 * mul;
        if (av > bv) return 1 * mul;
        return 0;
    });
}

async function renderTemplatesList(container) {
    const body = container.querySelector('#lp-body');
    body.innerHTML = '<p>Loading templates...</p>';
    state.template = null;
    state.templateId = null;

    const { data, error } = await supabase.from('listing_templates').select('*');
    if (error) {
        body.innerHTML = `<p style="color:var(--danger)">Failed to load templates: ${escapeHtml(error.message)}</p>`;
        return;
    }
    state.templates = data || [];
    await loadRestockCounts();
    renderTemplatesTable(container);
}

// One row per flagged card (qty 0 live, inventory available to push) —
// tallied client-side into a template_id -> count map for the landing
// table's per-row pill. Failure here shouldn't block the templates list
// from rendering, so it just leaves counts empty on error.
async function loadRestockCounts() {
    state.restockCounts = new Map();
    const { data, error } = await supabase.from('v_restock_candidates').select('template_id');
    if (error || !data) return;
    for (const row of data) {
        state.restockCounts.set(row.template_id, (state.restockCounts.get(row.template_id) || 0) + 1);
    }
}

const distinctVals = (key, fallback) =>
    [...new Set(state.templates.map(t => t[key] || fallback))].sort();

function filteredTemplates() {
    const f = state.templateFilters;
    const q = f.search.trim().toLowerCase();
    return state.templates.filter(t => {
        if (f.platform && t.platform !== f.platform) return false;
        if (f.account && (t.account || 'All accounts') !== f.account) return false;
        if (f.kind && (t.listing_kind || 'variation') !== f.kind) return false;
        if (q && !`${t.name} ${t.listing_id || ''}`.toLowerCase().includes(q)) return false;
        return true;
    });
}

// Builds the filter bar + "+ New template" button ONCE, then delegates the
// actual table to renderTemplateRows() in its own wrapper div — filter
// inputs/selects only ever re-render that inner wrapper (via their
// listeners below), never themselves, so typing in the search box doesn't
// lose focus on every keystroke the way a full-body rebuild would.
function renderTemplatesTable(container) {
    const body = container.querySelector('#lp-body');
    const f = state.templateFilters;

    const filterSelect = (id, label, current, options) => `
        <label style="font-size:12px; color:var(--text-secondary);">${label}
            <select id="${id}" style="margin-left:4px;">
                <option value="">(all)</option>
                ${options.map(o => `<option value="${escapeHtml(o)}" ${current === o ? 'selected' : ''}>${escapeHtml(o)}</option>`).join('')}
            </select>
        </label>
    `;

    body.innerHTML = `
        <div class="filters-bar" style="gap:14px; flex-wrap:wrap; align-items:center;">
            <input type="text" id="lp-template-search" placeholder="Search name or eBay Item #..."
                   value="${escapeHtml(f.search)}" style="min-width:220px;" />
            ${filterSelect('lp-filter-platform', 'Platform', f.platform, distinctVals('platform'))}
            ${filterSelect('lp-filter-account', 'Account', f.account, distinctVals('account', 'All accounts'))}
            ${filterSelect('lp-filter-kind', 'Kind', f.kind, distinctVals('listing_kind', 'variation'))}
            <button class="btn" id="lp-clear-filters-btn">Clear filters</button>
            <button class="btn btn-primary" id="lp-new-template-btn" style="margin-left:auto;">+ New template</button>
        </div>
        <div id="lp-templates-table-wrap"></div>
        <div id="lp-modal-root"></div>
    `;

    body.querySelector('#lp-new-template-btn').addEventListener('click', () => openTemplateModal(container, null));

    const searchInput = body.querySelector('#lp-template-search');
    searchInput.addEventListener('input', () => {
        state.templateFilters.search = searchInput.value;
        renderTemplateRows(container);
    });
    body.querySelector('#lp-filter-platform').addEventListener('change', (e) => {
        state.templateFilters.platform = e.target.value;
        renderTemplateRows(container);
    });
    body.querySelector('#lp-filter-account').addEventListener('change', (e) => {
        state.templateFilters.account = e.target.value;
        renderTemplateRows(container);
    });
    body.querySelector('#lp-filter-kind').addEventListener('change', (e) => {
        state.templateFilters.kind = e.target.value;
        renderTemplateRows(container);
    });
    body.querySelector('#lp-clear-filters-btn').addEventListener('click', () => {
        state.templateFilters = { search: '', platform: '', account: '', kind: '' };
        renderTemplatesTable(container);
    });

    renderTemplateRows(container);
}

// Just the <table> — rebuilt on every filter change or sort-header click,
// independent of the filter bar itself (see renderTemplatesTable above).
function renderTemplateRows(container) {
    const wrap = container.querySelector('#lp-templates-table-wrap');
    sortTemplates();
    const rows = filteredTemplates();

    const sortArrow = (key) => state.templateSort.key !== key ? ''
        : (state.templateSort.dir === 'asc' ? ' &#9650;' : ' &#9660;');

    wrap.innerHTML = rows.length ? `
        <table>
            <thead><tr>
                <th>Picture</th>
                ${TEMPLATE_SORT_COLUMNS.map(([key, label]) => `
                    <th class="lp-sort-th" data-key="${key}" style="cursor:pointer; user-select:none;">${label}${sortArrow(key)}</th>
                `).join('')}
                <th style="width:130px;"></th>
            </tr></thead>
            <tbody>
                ${rows.map(t => `
                    <tr class="lp-template-row" data-id="${t.id}" style="cursor:pointer;">
                        <td>${imgHtml(t.nav_image_url)}</td>
                        <td>
                            ${escapeHtml(t.name)}
                            ${state.restockCounts.get(t.id) ? `<span class="badge badge-restock" style="margin-left:6px;" title="Cards showing qty 0 live with inventory available to push">${state.restockCounts.get(t.id)}</span>` : ''}
                        </td>
                        <td>${t.listing_id ? escapeHtml(t.listing_id) : '<span style="color:var(--text-secondary);">(draft — no listing yet)</span>'}</td>
                        <td>${escapeHtml(t.platform)}</td>
                        <td>${t.account ? escapeHtml(t.account) : '<span style="color:var(--text-secondary);">All accounts</span>'}</td>
                        <td>${escapeHtml(t.listing_kind || 'variation')}</td>
                        <td>
                            <button class="btn lp-edit-template-btn" data-id="${t.id}">Edit</button>
                            <button class="btn lp-duplicate-template-btn" data-id="${t.id}">Duplicate</button>
                        </td>
                    </tr>
                `).join('')}
            </tbody>
        </table>
    ` : `<p style="color:var(--text-secondary)">${state.templates.length ? 'No templates match these filters.' : 'No listing templates yet.'}</p>`;

    wrap.querySelectorAll('.lp-sort-th').forEach(th => {
        th.addEventListener('click', () => {
            const key = th.dataset.key;
            if (state.templateSort.key === key) {
                state.templateSort.dir = state.templateSort.dir === 'asc' ? 'desc' : 'asc';
            } else {
                state.templateSort = { key, dir: 'asc' };
            }
            renderTemplateRows(container);
        });
    });
    wrap.querySelectorAll('.lp-edit-template-btn').forEach(btn => {
        btn.addEventListener('click', (e) => { e.stopPropagation(); openTemplateModal(container, btn.dataset.id); });
    });
    wrap.querySelectorAll('.lp-duplicate-template-btn').forEach(btn => {
        btn.addEventListener('click', (e) => { e.stopPropagation(); openTemplateModal(container, null, btn.dataset.id); });
    });
    wrap.querySelectorAll('.lp-template-row').forEach(tr => {
        tr.addEventListener('click', () => openTemplate(container, tr.dataset.id));
    });
}

async function openTemplate(container, templateId) {
    const t = state.templates.find(x => x.id === templateId);
    if (!t) return;
    state.platform = t.platform;
    state.listingId = t.listing_id || '';
    state.templateId = t.id;
    await loadListing(container);
}

// `duplicateFromId` seeds the form from an existing template's config
// (name/platform/account/listing_kind/base_price/default_quantity_limit/
// low_stock_*/display_sort/name_format) while still creating a brand-new
// row (isEdit stays false — plain INSERT) — name gets "(copy)" appended
// and listing_id is forced blank, since the duplicate isn't tied to a
// real eBay listing yet. The roster itself (listing_card_assignments)
// stays empty, built fresh via "Add card to listing" — but the group
// SHELLS (listing_card_groups: name + linked pricing_profile) ARE copied,
// since the whole point of duplicating a template is usually "same
// rarity-tier grouping/pricing structure, different physical eBay
// listing" — recreating every group + profile link by hand for each new
// listing would defeat that. Groups copy empty (no roster rows point at
// them yet) — cards get assigned into them normally once added.
//
// Listing metadata (category/policies/location/item_specifics/etc. —
// ALL_METADATA_FIELD_KEYS, same columns clone_listing_metadata()/
// set_manual_listing_metadata() write in importer/ebay_create_listing.py)
// is copied too, same rationale as the groups: a duplicated template is
// almost always "same set/category/policies, different physical eBay
// listing," and re-cloning-from-eBay or re-typing every field by hand
// for each new listing would defeat the point of duplicating at all.
// title is copied verbatim along with everything else — Fei reviews/
// edits the form before saving either way, same as a real clone from an
// existing listing already assumes (see clone_listing_metadata's
// docstring). description_live_html/source/cloned_from_listing_id
// aren't part of ALL_METADATA_FIELD_KEYS (that constant is scoped to
// the manual Edit-fields form) but are still real listing_templates
// columns worth carrying over for context.
function openTemplateModal(container, templateId, duplicateFromId = null) {
    const isEdit = !!templateId;
    const duplicateSource = duplicateFromId ? state.templates.find(t => t.id === duplicateFromId) : null;
    const existing = isEdit ? state.templates.find(t => t.id === templateId) : duplicateSource;
    const root = container.querySelector('#lp-modal-root');
    const f = (label, type, name, value, placeholder = '', step = '', optional = false) => `
        <label style="font-size:12px; color:var(--text-secondary); flex:${optional ? '1' : 'initial'};">
            ${label}
            <input type="${type}" name="${name}" ${step ? `step="${step}"` : ''} ${optional ? '' : (type === 'number' ? '' : 'required')}
                   value="${escapeHtml(value ?? '')}" placeholder="${escapeHtml(placeholder)}" style="width:100%; margin-top:4px;" />
        </label>
    `;

    root.innerHTML = `
        <div style="position:fixed; inset:0; background:rgba(0,0,0,0.5); display:flex; align-items:center; justify-content:center; z-index:100;">
            <div style="background:var(--bg-secondary); border:1px solid var(--border); border-radius:8px; padding:20px; width:460px; max-width:90vw; max-height:85vh; overflow-y:auto;">
                <h3 style="margin:0 0 16px;">${isEdit ? 'Edit listing template' : duplicateSource ? 'Duplicate listing template' : 'New listing template'}</h3>
                ${duplicateSource ? `<p style="color:var(--text-secondary); font-size:12px; margin:0 0 12px;">Copied from "${escapeHtml(duplicateSource.name)}" — groups and their pricing profile links are copied (empty, no cards yet), and so is the listing metadata (title/category/policies/item specifics/etc. — review before creating the listing). The roster itself is NOT copied.</p>` : ''}
                <form id="lp-template-form">
                    <div style="display:flex; flex-direction:column; gap:10px;">
                        ${f('Platform', 'text', 'platform', existing?.platform || 'ebay')}
                        ${f('Account (blank = applies to all accounts)', 'text', 'account', existing?.account || '', 'e.g. BIGGYFISH', '', true)}
                        ${f('Name', 'text', 'name', duplicateSource ? `${duplicateSource.name} (copy)` : (existing?.name || ''), 'e.g. commons')}
                        ${f('eBay Item # (listing_id) — this template IS that listing', 'text', 'listing_id', duplicateSource ? '' : (existing?.listing_id || ''), 'e.g. 336691917730', '', true)}
                        ${f('Description', 'text', 'description', existing?.description || '', '', '', true)}
                        <label style="font-size:12px; color:var(--text-secondary);">
                            Listing kind
                            <select name="listing_kind" style="width:100%; margin-top:4px;">
                                <option value="variation" ${(existing?.listing_kind || 'variation') === 'variation' ? 'selected' : ''}>variation (multi-variation listing)</option>
                                <option value="single" ${existing?.listing_kind === 'single' ? 'selected' : ''}>single (one card per listing)</option>
                            </select>
                        </label>
                        ${f('Base price ($) — sync price floor, raise-only', 'number', 'base_price', existing?.base_price, '', '0.01', true)}
                        ${f('Default quantity limit (per variation)', 'number', 'default_quantity_limit', existing?.default_quantity_limit, '', '', true)}
                        <div style="display:flex; gap:10px;">
                            ${f('Low-stock threshold', 'number', 'low_stock_threshold', existing?.low_stock_threshold ?? 8, '', '', true)}
                            ${f('Low-stock bump ($)', 'number', 'low_stock_bump', existing?.low_stock_bump ?? 1, '', '0.01', true)}
                        </div>
                        <label style="font-size:12px; color:var(--text-secondary);">
                            Display sort (buyer-facing dropdown order)
                            <select name="display_sort" style="width:100%; margin-top:4px;">
                                <option value="card_number" ${(existing?.display_sort || 'card_number') === 'card_number' ? 'selected' : ''}>card_number (grouped by set)</option>
                                <option value="number" ${existing?.display_sort === 'number' ? 'selected' : ''}>number (ignores set)</option>
                                <option value="alpha" ${existing?.display_sort === 'alpha' ? 'selected' : ''}>alpha</option>
                                <option value="release_date" ${existing?.display_sort === 'release_date' ? 'selected' : ''}>release_date (by set release year)</option>
                                <option value="rarity" ${existing?.display_sort === 'rarity' ? 'selected' : ''}>rarity (common &rarr; rare)</option>
                                <option value="manual" ${existing?.display_sort === 'manual' ? 'selected' : ''}>manual (by each row's priority_rank)</option>
                            </select>
                        </label>
                        ${f('Name format', 'text', 'name_format', existing?.name_format || '{number}/{base_set_number} {name} {suffix}', '', '', true)}
                    </div>
                    <div id="lp-template-form-error" style="color:var(--danger); font-size:12px; margin-top:10px;"></div>
                    <div style="display:flex; justify-content:space-between; align-items:center; margin-top:18px;">
                        ${isEdit ? `<button type="button" class="btn" id="lp-template-delete" style="color:var(--danger); border-color:var(--danger);">Delete</button>` : '<span></span>'}
                        <div style="display:flex; gap:8px;">
                            <button type="button" class="btn" id="lp-template-cancel">Cancel</button>
                            <button type="submit" class="btn btn-primary">${isEdit ? 'Save changes' : 'Create'}</button>
                        </div>
                    </div>
                </form>
            </div>
        </div>
    `;

    root.querySelector('#lp-template-cancel').addEventListener('click', () => { root.innerHTML = ''; });
    if (isEdit) {
        root.querySelector('#lp-template-delete').addEventListener('click', async () => {
            // Both listing_card_assignments.template_id and
            // platform_listings.template_id are NO ACTION FKs — a plain
            // DELETE on listing_templates fails outright the moment any
            // roster row or platform_listings row still references it
            // (confirmed live: every real template already has active
            // roster rows, so the old plain-delete button never actually
            // worked for a template anyone had used). Show the real
            // counts, confirm explicitly, then clean up in order:
            // detach platform_listings (kept as history, not deleted —
            // template_id just goes NULL) -> delete the roster
            // (listing_card_groups already cascades on its own) ->
            // delete the template itself.
            const [{ count: activeCount }, { count: queuedCount }, { count: soldOutCount }, { count: platformCount }] = await Promise.all([
                supabase.from('listing_card_assignments').select('id', { count: 'exact', head: true }).eq('template_id', templateId).eq('status', 'active'),
                supabase.from('listing_card_assignments').select('id', { count: 'exact', head: true }).eq('template_id', templateId).eq('status', 'queued'),
                supabase.from('listing_card_assignments').select('id', { count: 'exact', head: true }).eq('template_id', templateId).eq('status', 'sold_out_retained'),
                supabase.from('platform_listings').select('id', { count: 'exact', head: true }).eq('template_id', templateId),
            ]);
            const totalRoster = (activeCount || 0) + (queuedCount || 0) + (soldOutCount || 0);

            let confirmMsg = `Delete template "${existing.name}"? This can't be undone.`;
            if (totalRoster > 0 || platformCount > 0) {
                confirmMsg = `Delete template "${existing.name}"?\n\n`
                    + `It still has ${activeCount || 0} active, ${queuedCount || 0} queued, and ${soldOutCount || 0} `
                    + `sold-out-retained roster row(s)${platformCount ? `, and ${platformCount} platform_listings row(s) referencing it` : ''}.\n\n`
                    + `This does NOT remove anything from eBay itself — only this app's tracking/pricing for it. `
                    + `The roster will be deleted; platform_listings rows are kept as history but detached from this template.\n\n`
                    + `This cannot be undone. Continue?`;
            }
            if (!window.confirm(confirmMsg)) return;

            if (platformCount > 0) {
                const { error: detachErr } = await supabase.from('platform_listings')
                    .update({ template_id: null }).eq('template_id', templateId);
                if (detachErr) { window.alert(`Failed to detach platform listings: ${detachErr.message}`); return; }
            }
            if (totalRoster > 0) {
                const { error: rosterErr } = await supabase.from('listing_card_assignments')
                    .delete().eq('template_id', templateId);
                if (rosterErr) { window.alert(`Failed to clear roster: ${rosterErr.message}`); return; }
            }
            const { error } = await supabase.from('listing_templates').delete().eq('id', templateId);
            if (error) { window.alert(`Failed to delete: ${error.message}`); return; }
            root.innerHTML = '';
            await renderTemplatesList(container);
        });
    }
    root.querySelector('#lp-template-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const errBox = root.querySelector('#lp-template-form-error');
        errBox.textContent = '';
        const fd = new FormData(e.target);
        const num = (name) => fd.get(name) ? parseFloat(fd.get(name)) : null;
        const int = (name) => fd.get(name) ? parseInt(fd.get(name), 10) : null;
        const payload = {
            platform: fd.get('platform').trim(),
            account: fd.get('account').trim() || null,
            name: fd.get('name').trim(),
            listing_id: fd.get('listing_id').trim() || null,
            description: fd.get('description').trim() || null,
            listing_kind: fd.get('listing_kind') || 'variation',
            base_price: num('base_price'),
            default_quantity_limit: int('default_quantity_limit'),
            low_stock_threshold: int('low_stock_threshold') ?? 8,
            low_stock_bump: num('low_stock_bump') ?? 1,
            display_sort: fd.get('display_sort') || 'card_number',
            name_format: fd.get('name_format').trim() || '{number}/{base_set_number} {name} {suffix}',
            updated_at: new Date().toISOString(),
        };
        try {
            if (isEdit) {
                const { error } = await supabase.from('listing_templates').update(payload).eq('id', templateId);
                if (error) throw error;
            } else {
                const { data: newTemplate, error } = await supabase.from('listing_templates').insert(payload).select().single();
                if (error) throw error;

                if (duplicateSource) {
                    const { data: sourceGroups, error: groupsErr } = await supabase
                        .from('listing_card_groups')
                        .select('name, profile_id')
                        .eq('template_id', duplicateSource.id);
                    if (groupsErr) throw groupsErr;

                    if (sourceGroups?.length) {
                        const { error: copyErr } = await supabase.from('listing_card_groups').insert(
                            sourceGroups.map(g => ({ template_id: newTemplate.id, name: g.name, profile_id: g.profile_id }))
                        );
                        if (copyErr) throw copyErr;
                    }

                    const metadataCols = [
                        ...ALL_METADATA_FIELD_KEYS, 'description_live_html', 'source', 'cloned_from_listing_id',
                    ];
                    const metadataPayload = {};
                    for (const col of metadataCols) {
                        if (duplicateSource[col] != null) metadataPayload[col] = duplicateSource[col];
                    }
                    if (Object.keys(metadataPayload).length) {
                        const { error: metaErr } = await supabase.from('listing_templates')
                            .update(metadataPayload).eq('id', newTemplate.id);
                        if (metaErr) throw metaErr;
                    }
                }
            }
            root.innerHTML = '';
            await renderTemplatesList(container);
        } catch (err) {
            console.error(err);
            errBox.textContent = err.message || 'Failed to save listing template.';
        }
    });
}

// ----------------------------------------------------------------
// Roster/groups view for one template
// ----------------------------------------------------------------

async function loadListing(container) {
    const body = container.querySelector('#lp-body');
    body.innerHTML = '<p>Loading...</p>';
    state.selected = new Set();

    try {
        // Once a template's been opened once, state.templateId is the
        // reliable lookup key — works whether or not listing_id is set
        // yet (a draft template's listing_id is NULL, and Supabase's
        // .eq('listing_id', null) never matches, same as raw SQL). Falls
        // back to the old (platform, listing_id) lookup only for the
        // legacy "typed an Item # with no template yet" path, where the
        // template's id isn't known until after createTemplate() inserts it.
        const { data: template, error: tErr } = state.templateId
            ? await supabase.from('listing_templates').select('*').eq('id', state.templateId).maybeSingle()
            : await supabase.from('listing_templates').select('*')
                  .eq('platform', state.platform).eq('listing_id', state.listingId).maybeSingle();
        if (tErr) throw tErr;

        state.template = template;
        // Every eBay-writing call sends state.accountNum -- derive it from
        // THIS template's account instead of assuming account 1, or pushes
        // for another account's listing fail ("not the seller").
        if (template) state.accountNum = await resolveAccountNum(template.account);

        if (!template) {
            body.innerHTML = noTemplateHTML();
            body.querySelector('#lp-create-template-btn').addEventListener('click', () => createTemplate(container));
            return;
        }

        state.templateId = template.id;
        // A draft template (no eBay Item # yet) can't be resolved via the
        // (platform, listing_id) RPC path — migration 016 added a
        // p_template_id path for exactly this. Nothing about the
        // "unimported existing platform_listings rows" check applies
        // either — there's no live listing yet for anything to be
        // unimported from.
        const isDraft = !template.listing_id;

        const [{ data: resolved, error: rErr }, { data: groups, error: gErr }, platformCountResult] = await Promise.all([
            supabase.rpc('resolve_listing_prices', isDraft
                ? { p_platform: state.platform, p_template_id: template.id }
                : { p_platform: state.platform, p_listing_id: state.listingId }),
            supabase.from('listing_card_groups').select('*').eq('template_id', template.id).order('name'),
            // Excludes 'delisted' rows — those are cards Remove-from-listing
            // already pulled off eBay, retained purely as history. They're
            // NOT unimported: the card is already correctly represented as
            // a 'queued' roster row (platform_listing_id cleared), just not
            // pointing at this now-dead row. Counting them here would offer
            // "Import into roster" as if they were new, which would create
            // a duplicate 'active' roster entry for a listing that isn't
            // actually live on eBay.
            isDraft ? Promise.resolve({ count: 0 }) : supabase.from('platform_listings')
                .select('id', { count: 'exact', head: true })
                .eq('platform', state.platform).eq('listing_id', state.listingId).neq('status', 'delisted'),
        ]);
        if (rErr) throw rErr;
        if (gErr) throw gErr;

        state.resolvedRows = resolved || [];
        state.groups = groups || [];

        // Cards on the way (open TCGplayer orders) for the little truck next to Available.
        await loadOnTheWay(state.resolvedRows.map(r => r.variant_id).filter(Boolean));

        // Computed default eBay variation name for every queued row — via
        // render_variation_name() (migration 037, the same function
        // create_listing()/_do_promotions() use at push time). Fetched for
        // ALL queued rows, including ones that already have a custom_name,
        // so cardLabel() always has the real "SVP 014 Koraidon"-style
        // default to show for generic row-identification purposes (Fix
        // card, Balance link, push-ready summary) — those must never show
        // the custom_name override, only the plain input (rowHTML()) does.
        // Batched in one RPC call rather than one per row. Purely a display
        // value — never written to custom_name.
        const needsPreview = state.resolvedRows.filter(r => r.status === 'queued');
        if (needsPreview.length) {
            const { data: previews } = await supabase.rpc('render_variation_names', {
                p_template_id: template.id,
                p_variant_ids: needsPreview.map(r => r.variant_id),
            });
            const previewByVariantId = Object.fromEntries((previews || []).map(p => [p.variant_id, p.rendered_name]));
            state.resolvedRows = state.resolvedRows.map(r => ({ ...r, preview_name: previewByVariantId[r.variant_id] || null }));
        }

        // Thumbnail front photo for any row using the new per-copy photo
        // library (migration 041) — resolve_listing_prices() only returns
        // card_photo_id (a reference), not the actual URL, so fetch the
        // front_eps_url for whichever groups are actually in use here.
        // Purely a display convenience; the real push-time resolution
        // (resolve_photo_urls(), Python) doesn't depend on this at all.
        const photoIds = [...new Set(state.resolvedRows.map(r => r.card_photo_id).filter(Boolean))];
        if (photoIds.length) {
            const { data: photos } = await supabase.from('card_photos').select('id, front_eps_url').in('id', photoIds);
            const frontUrlByPhotoId = Object.fromEntries((photos || []).map(p => [p.id, p.front_eps_url]));
            state.resolvedRows = state.resolvedRows.map(r =>
                r.card_photo_id ? { ...r, card_photo_front_url: frontUrlByPhotoId[r.card_photo_id] || null } : r);
        }

        const plIds = (resolved || []).map(r => r.platform_listing_id).filter(Boolean);
        if (plIds.length) {
            const { data: listingRows } = await supabase
                .from('platform_listings')
                .select('id, external_id, pushed_price, pushed_qty, pushed_at, sync_enabled, status')
                .in('id', plIds);
            state.listingRowsByPLId = Object.fromEntries((listingRows || []).map(r => [r.id, r]));
        } else {
            state.listingRowsByPLId = {};
        }

        const rosterPLIds = new Set(plIds);
        state.unimportedCount = isDraft ? 0 : Math.max((platformCountResult.count || 0) - rosterPLIds.size, 0);

        renderBody(container);
    } catch (err) {
        console.error(err);
        body.innerHTML = `<p style="color:var(--danger)">Failed to load listing: ${escapeHtml(err.message)}</p>`;
    }
}

function noTemplateHTML() {
    return `
        <div style="border:1px solid var(--border); border-radius:8px; padding:20px; max-width:480px;">
            <p style="margin-top:0;">No template exists for ${escapeHtml(state.platform)} listing
                <strong>${escapeHtml(state.listingId)}</strong> yet. A template IS the listing — create one to start
                setting up groups and a card roster.</p>
            <label style="font-size:13px; display:block; margin-bottom:10px;">Template name
                <input type="text" id="lp-new-template-name" placeholder="e.g. this listing's name"
                       style="width:100%; margin-top:4px;" />
            </label>
            <label style="font-size:13px; display:block; margin-bottom:10px;">Listing kind
                <select id="lp-new-template-kind" style="width:100%; margin-top:4px;">
                    <option value="variation">variation (multi-variation listing)</option>
                    <option value="single">single (one card per listing)</option>
                </select>
            </label>
            <button class="btn btn-primary" id="lp-create-template-btn">Create template</button>
        </div>
    `;
}

async function createTemplate(container) {
    const body = container.querySelector('#lp-body');
    const name = body.querySelector('#lp-new-template-name').value.trim() || state.listingId;
    const kind = body.querySelector('#lp-new-template-kind').value;
    const { error } = await supabase.from('listing_templates').insert({
        platform: state.platform, listing_id: state.listingId, name, listing_kind: kind,
    });
    if (error) {
        window.alert(`Failed to create template: ${error.message}`);
        return;
    }
    await loadListing(container);
}

// ----------------------------------------------------------------
// Render
// ----------------------------------------------------------------

// Single source of truth for "does the next push actually change anything
// on eBay for this row" — both the combined boolean (needsPush(), used for
// the whole-row stale tint and the pending-push count) and the individual
// price/qty diffs (used for per-cell highlighting + deciding whether
// there's a live value worth showing under Resolved/Resolved Qty).
function pushDiff(r) {
    const row = state.listingRowsByPLId[r.platform_listing_id];
    if (!row) return { row: null, live: false, priceDiff: false, qtyDiff: false, needsPush: false };
    if (row.pushed_at == null) return { row, live: false, priceDiff: false, qtyDiff: false, needsPush: true };
    const priceDiff = row.pushed_price == null || Math.abs(Number(row.pushed_price) - Number(r.resolved_price)) >= 0.005;
    const qtyDiff = row.pushed_qty == null || row.pushed_qty !== resolvedQty(r);
    return { row, live: true, priceDiff, qtyDiff, needsPush: priceDiff || qtyDiff };
}

function needsPush(r) {
    return pushDiff(r).needsPush;
}

function resolvedQty(r) {
    const available = r.available_qty ?? 0;
    let qty = r.low_stock_qty != null ? Math.max(available - r.low_stock_qty, 0) : available;
    if (r.quantity_limit != null) qty = Math.min(qty, r.quantity_limit);
    return qty;
}

// Resolved-price cell: the value that WOULD be pushed next, plus (when
// there's something live to compare against, and only for active rows —
// a delisted row can retain a stale pushed_price from when it WAS active)
// a muted sub-line showing what's currently live on eBay, and a
// warning-colored highlight on the value itself when this specific field
// is what would change on the next push.
function resolvedPriceCellHTML(r, diff) {
    const isActive = r.status === 'active';
    const showLive = diff.live && isActive;
    const highlight = diff.priceDiff && isActive;
    const liveLine = showLive
        ? `<div style="font-size:11px; font-weight:400; color:var(--text-secondary);">eBay: ${formatPrice(diff.row.pushed_price)}</div>`
        : '';
    return `<span style="font-weight:600; ${highlight ? 'color:var(--warning);' : ''}">${formatPrice(r.resolved_price)}</span>${liveLine}`;
}

// Same pattern for Resolved Qty — diff.row.pushed_qty can itself be null
// (pushed for price but never had qty set), hence the `?? '-'` fallback.
function resolvedQtyCellHTML(r, diff) {
    const isActive = r.status === 'active';
    const showLive = diff.live && isActive;
    const highlight = diff.qtyDiff && isActive;
    const liveLine = showLive
        ? `<div style="font-size:11px; font-weight:400; color:var(--text-secondary);">eBay: ${diff.row.pushed_qty ?? '-'}</div>`
        : '';
    return `<span style="${highlight ? 'color:var(--warning); font-weight:600;' : ''}">${resolvedQty(r)}</span>${liveLine}`;
}

// "available/total" — total_inventory_qty (migration 040) is the raw
// amount owned, available_qty is what's left after every OTHER active
// listing's claim is subtracted. A gap between them (e.g. "0/11") means
// real stock is tied up elsewhere and this card is a Balance candidate,
// visible without having to open the Balance modal first.
// ── On the way: cards on open TCGplayer orders (Fei 2026-12-10) ─────────────
// A small truck + "+N" next to Available; hover for the orders (seller, status, estimated
// delivery, tracking, qty). Data: v_tcg_on_order (one row per variant with qty on open orders,
// paged because it passes 1000 rows) + the order lines/orders behind it for just this roster's cards.
// Never blocks the roster: any failure just means no truck.
async function loadOnTheWay(variantIds) {
    state.onTheWay = new Map();
    try {
        const wanted = new Set(variantIds);
        if (!wanted.size) return;
        const viewRows = [];
        for (let from = 0; ; from += 1000) {
            const { data, error } = await supabase.from('v_tcg_on_order').select('*').order('variant_id').range(from, from + 999);
            if (error) return;
            viewRows.push(...(data || []));
            if (!data || data.length < 1000) break;
        }
        const mine = viewRows.filter(r => wanted.has(r.variant_id));
        if (!mine.length) return;

        const ids = mine.map(r => r.variant_id);
        const lines = [];
        for (let i = 0; i < ids.length; i += 80) {
            const { data } = await supabase.from('tcg_order_lines').select('variant_id, order_number, quantity').in('variant_id', ids.slice(i, i + 80));
            lines.push(...(data || []));
        }
        const orderNums = [...new Set(mine.flatMap(r => r.order_numbers || []))];
        const orders = new Map();
        for (let i = 0; i < orderNums.length; i += 50) {
            const { data } = await supabase.from('tcg_orders')
                .select('order_number, seller, status, est_delivery, tracking_number, carrier')
                .in('order_number', orderNums.slice(i, i + 50));
            for (const o of data || []) orders.set(o.order_number, o);
        }
        for (const r of mine) {
            const open = new Set(r.order_numbers || []);
            const per = new Map();   // order_number -> qty of this card on that order
            for (const l of lines) {
                if (l.variant_id === r.variant_id && open.has(l.order_number)) per.set(l.order_number, (per.get(l.order_number) || 0) + (l.quantity || 0));
            }
            const detail = [...per].map(([order_number, qty]) => {
                const o = orders.get(order_number) || {};
                return { order_number, qty, seller: o.seller, status: o.status, est: o.est_delivery, tracking: o.tracking_number, carrier: o.carrier };
            }).sort((a, b) => String(a.est || '9999').localeCompare(String(b.est || '9999')));
            state.onTheWay.set(r.variant_id, { qty: r.on_order_qty, orders: detail });
        }
    } catch (e) {
        console.warn('on-the-way load failed (truck icon hidden)', e);
    }
}

function onTheWayBadgeHTML(r) {
    const o = state.onTheWay.get(r.variant_id);
    if (!o || !o.qty) return '';
    const fmt = (d) => d ? new Date(d + 'T12:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : 'no date';
    const lines = [`${o.qty} on the way (${o.orders.length} open order${o.orders.length === 1 ? '' : 's'})`];
    for (const x of o.orders) {
        lines.push(`${x.qty} from ${x.seller || 'unknown seller'} · ${String(x.status || '').replace(/_/g, ' ')} · est ${fmt(x.est)}`
            + (x.tracking ? ` · ${x.carrier || 'tracking'} ${x.tracking}` : ''));
    }
    return `<span class="lp-on-the-way" style="font-size:11px; margin-left:4px; color:var(--accent); white-space:nowrap; cursor:help;"
                  title="${escapeHtml(lines.join('\n'))}">🚚 +${o.qty}</span>`;
}

function availableQtyText(r) {
    if (r.available_qty == null) return '-';
    if (r.total_inventory_qty == null || r.total_inventory_qty === r.available_qty) return String(r.available_qty);
    return `${r.available_qty}/${r.total_inventory_qty}`;
}

// Re-resolves ONE row from the server (still the only place derived
// values — tier lookups, floors, the shared-inventory subtraction, etc.
// — ever get computed, so this never duplicates that logic in JS) and
// patches just its already-rendered <td> cells in place, instead of
// reloading/rebuilding the whole table. Used after the per-cell pin
// edits (low-stock, manual price, qty limit, custom name, market price)
// so a fast edit doesn't blow away scroll position or drop focus across
// the whole grid. Deliberately does NOT touch any input's own DOM node
// or re-wire any listeners — only text/attribute content of derived,
// non-input cells changes, so nothing needs re-wiring.
async function refreshRowDerivedCells(container, rowId) {
    const isDraft = !state.template?.listing_id;
    const { data, error } = await supabase.rpc('resolve_listing_prices', isDraft
        ? { p_platform: state.platform, p_template_id: state.template.id }
        : { p_platform: state.platform, p_listing_id: state.listingId });
    if (error) { console.error('Failed to refresh row:', error); return; }

    const fresh = (data || []).find(r => r.row_id === rowId);
    if (!fresh) return; // row no longer exists (deleted/status changed elsewhere) — next full reload will catch it

    const idx = state.resolvedRows.findIndex(r => r.row_id === rowId);
    // preview_name / card_photo_front_url are JS-only enrichments
    // (loadListing()'s batched RPC/table lookups) that
    // resolve_listing_prices() itself doesn't return — preserve them
    // across this targeted refresh so a single-cell edit elsewhere on
    // the row doesn't blank the thumbnail or fall back to a generic
    // placeholder name until the next full reload.
    if (idx !== -1) {
        const { preview_name, card_photo_front_url } = state.resolvedRows[idx];
        state.resolvedRows[idx] = { ...fresh, preview_name, card_photo_front_url };
    }

    const tr = container.querySelector(`tr[data-row-id="${rowId}"]`);
    if (!tr) return;

    // resolve_listing_prices() (fresh, above) never touches
    // platform_listings, so pushed_price/pushed_qty/pushed_at here would
    // go stale after this targeted refresh otherwise — e.g. editing a
    // price pin wouldn't update the "what's currently live on eBay"
    // sub-line. Single-row query, not a full state.listingRowsByPLId reload.
    if (fresh.platform_listing_id) {
        const { data: freshListingRow } = await supabase
            .from('platform_listings')
            .select('id, external_id, pushed_price, pushed_qty, pushed_at, sync_enabled, status')
            .eq('id', fresh.platform_listing_id)
            .maybeSingle();
        if (freshListingRow) state.listingRowsByPLId[fresh.platform_listing_id] = freshListingRow;
    }

    const diff = pushDiff(fresh);
    const stale = fresh.status === 'active' && diff.needsPush;
    tr.style.background = stale ? 'rgba(245,166,35,0.06)' : '';

    const resolvedCell = tr.querySelector('.lp-resolved-price-cell');
    if (resolvedCell) resolvedCell.innerHTML = resolvedPriceCellHTML(fresh, diff);

    const sourceCell = tr.querySelector('.lp-source-cell');
    if (sourceCell) sourceCell.innerHTML = sourceBadge(fresh.price_source);

    const availableCell = tr.querySelector('.lp-available-cell');
    if (availableCell) availableCell.textContent = availableQtyText(fresh);

    const resolvedQtyCell = tr.querySelector('.lp-resolved-qty-cell');
    if (resolvedQtyCell) resolvedQtyCell.innerHTML = resolvedQtyCellHTML(fresh, diff);

    const syncedCell = tr.querySelector('.lp-synced-cell');
    if (syncedCell) {
        const isActive = fresh.status === 'active';
        syncedCell.innerHTML = isActive
            ? (isGatedIn(fresh) ? '<span style="color:var(--success); font-size:12px;">yes</span>' : '<span style="color:var(--text-secondary); font-size:12px;">no</span>')
            : '<span style="color:var(--text-secondary); font-size:12px;">n/a</span>';
    }

    // Market price cell shows a "manually set" highlight — refresh that
    // too since editing OTHER pins never changes it, but editing the
    // market price itself needs its own input's styling/title updated.
    const marketInput = tr.querySelector('.lp-market-price-input');
    if (marketInput) {
        marketInput.title = fresh.market_price_source === 'manual' ? 'Manually set' : '';
        marketInput.style.background = fresh.market_price_source === 'manual' ? 'rgba(167,139,250,0.12)' : '';
        marketInput.style.borderColor = fresh.market_price_source === 'manual' ? '#a78bfa' : '';
    }

    // Thumbnail (image + "staged" checkmark badge) — only relevant for
    // queued rows (see rowHTML()), but harmless to check regardless.
    const thumbWrapper = tr.querySelector('.lp-thumb-upload');
    if (thumbWrapper) {
        thumbWrapper.title = thumbTitle(fresh);
        thumbWrapper.innerHTML = thumbInnerHTML(fresh);
    }
}

function isGatedIn(r) {
    const row = state.listingRowsByPLId[r.platform_listing_id];
    if (!row) return false;
    // Matches the backend's real push gating (importer/ebay_pushprices.py
    // _compute_roster_changes): 'out_of_stock' is gated in the same as
    // 'active' (8/12) -- only 'delisted' is excluded. Previously only
    // accepting 'active' here meant a restocked-but-still-out_of_stock
    // row could never show as pushable in the UI even once the backend
    // was ready to revive it, since nothing else ever flips status back.
    return !!row.sync_enabled && (row.status === 'active' || row.status === 'out_of_stock');
}

function sourceBadge(source) {
    if (source === 'pin') return `<span class="badge" style="background:rgba(167,139,250,0.15); color:#a78bfa;">pinned</span>`;
    if (source === 'floor') return `<span class="badge" style="background:rgba(245,166,35,0.15); color:#f5b649;" title="The floor price is higher than the market/tier price">floor</span>`;
    if (source === 'default') return `<span class="badge badge-ambiguous">default</span>`;
    return `<span class="badge badge-matched">group</span>`;
}

function statusBadge(status) {
    const map = {
        active: { c: 'var(--success)', label: 'active' },
        queued: { c: 'var(--warning)', label: 'queued' },
        sold_out_retained: { c: 'var(--text-secondary)', label: 'sold out (kept)' },
    };
    const s = map[status] || { c: 'var(--text-secondary)', label: status };
    return `<span style="color:${s.c}; font-size:12px;">${s.label}</span>`;
}

function renderBody(container) {
    const body = container.querySelector('#lp-body');
    const rows = state.resolvedRows;
    const isDraft = !state.template.listing_id;
    const pending = rows.filter(r => r.status === 'active' && needsPush(r));
    const pendingGated = pending.filter(r => isGatedIn(r));
    // Queued rows might get promoted by a push (250-cap logic, decided
    // live against eBay's actual variation count) — the exact count isn't
    // knowable client-side, so just treat "any queued rows exist" as a
    // reason the Push button shouldn't be disabled. doPush()'s dry-run
    // pre-check catches the case where nothing actually happens.
    const queuedCount = rows.filter(r => r.status === 'queued').length;
    const pushEnabled = pendingGated.length > 0 || queuedCount > 0;

    // #3/#4 (Fei 2026-10-26): pure display filters, applied AFTER the
    // pending/pendingGated/queuedCount counts above so the Push button's
    // own numbers always reflect the true full roster, never the
    // narrowed view. A 'queued' row counts as "affected by push" too —
    // pushing is what takes it live in the first place, not just a
    // price/qty revise — so onlyChanged isn't just needsPush().
    const marketChanged = (r) => r.previous_market_price != null && r.market_price != null
        && Number(r.previous_market_price) !== Number(r.market_price);
    const changedCount = rows.filter(r => r.status === 'queued' || needsPush(r)).length;
    const marketChangedCount = rows.filter(marketChanged).length;
    const viewRows = rows.filter(r => {
        if (state.rowFilters.onlyChanged && !(r.status === 'queued' || needsPush(r))) return false;
        if (state.rowFilters.onlyMarketChanged && !marketChanged(r)) return false;
        return true;
    });

    const byGroup = {};
    const ungrouped = [];
    for (const r of viewRows) {
        if (r.group_id) (byGroup[r.group_id] ??= []).push(r);
        else ungrouped.push(r);
    }

    body.innerHTML = `
        <button class="btn" id="lp-back-to-templates-btn" style="margin-bottom:12px;">&larr; Back to templates</button>
        <div style="display:flex; align-items:center; gap:12px; margin:16px 0; flex-wrap:wrap;">
            <h3 style="margin:0;">${escapeHtml(state.template.name)}</h3>
            <span style="font-size:12px; color:var(--text-secondary);">${escapeHtml(state.template.listing_kind)} listing</span>
            ${isDraft
                ? `<span class="badge" style="background:rgba(245,166,35,0.15); color:var(--warning);">draft — not live on eBay yet</span>
                   <span style="font-size:13px; color:var(--text-secondary);">${rows.length} card(s) queued</span>`
                : `<span style="font-size:13px; color:var(--text-secondary);">
                       ${rows.length} card(s) on roster
                       ${pendingGated.length > 0 ? ` · <span style="color:var(--warning);">${pendingGated.length} need push</span>` : ''}
                       ${queuedCount > 0 ? ` · <span style="color:var(--warning);">${queuedCount} queued</span>` : ''}
                       ${pendingGated.length === 0 && queuedCount === 0 ? ' · in sync' : ''}
                   </span>
                   <button class="btn btn-primary" id="lp-push-btn" style="margin-left:auto;" ${pushEnabled ? '' : 'disabled'}>
                       Push ${pendingGated.length > 0 ? `(${pendingGated.length})` : ''}
                   </button>
                   <button class="btn" id="lp-push-dryrun-btn">Dry-run</button>
                   <button class="btn" id="lp-pull-live-listing-btn" title="Pull every card's actual live price/qty from eBay — read-only, nothing pushed">↻ Refresh live inventory</button>`}
        </div>
        <div id="lp-push-msg" style="font-size:13px; margin-bottom:12px;"></div>

        <div style="display:flex; align-items:center; gap:10px; margin-bottom:6px; flex-wrap:wrap; padding-bottom:12px; border-bottom:1px solid var(--border);">
            ${metadataPanelHTML(isDraft)}
        </div>
        <div id="lp-create-listing-msg" style="font-size:13px; margin-bottom:14px;"></div>

        ${state.unimportedCount > 0 ? `
            <div style="padding:10px 14px; background:rgba(74,140,255,0.1); border:1px solid var(--accent); border-radius:6px; margin-bottom:14px; display:flex; align-items:center; gap:12px;">
                <span style="font-size:13px;">${state.unimportedCount} existing platform_listings row(s) for this Item # aren't on the roster yet.</span>
                <button class="btn btn-primary" id="lp-import-existing-btn" style="margin-left:auto;">Import into roster</button>
            </div>
        ` : ''}

        <div style="display:flex; gap:8px; margin-bottom:14px; flex-wrap:wrap;">
            <button class="btn" id="lp-new-group-btn">+ New group</button>
            <button class="btn" id="lp-add-card-btn">+ Add card to listing</button>
            <button class="btn" id="lp-batch-add-btn">+ Batch add cards</button>
            <button class="btn" id="lp-toggle-changed-btn" title="Hide every row that a push wouldn't touch"
                    style="${state.rowFilters.onlyChanged ? 'border-color:var(--accent); color:var(--accent);' : ''}">
                Review changes only (${changedCount})
            </button>
            <button class="btn" id="lp-toggle-market-changed-btn" title="Only rows whose market price moved since the last refresh"
                    style="${state.rowFilters.onlyMarketChanged ? 'border-color:var(--accent); color:var(--accent);' : ''}">
                Market changed (${marketChangedCount})
            </button>
            <span style="margin-left:auto; font-size:12px; color:var(--text-secondary); align-self:center;">
                ${state.selected.size} selected
            </span>
            <select id="lp-bulk-group-select" style="font-size:12px;" ${state.selected.size === 0 ? 'disabled' : ''}>
                <option value="">Assign selected to group...</option>
                <option value="__none__">(no group)</option>
                ${state.groups.map(g => `<option value="${g.id}">${escapeHtml(g.name)}</option>`).join('')}
            </select>
            <button class="btn" id="lp-bulk-sync-on-btn" style="font-size:12px;" ${state.selected.size === 0 ? 'disabled' : ''}>Enable sync</button>
            <button class="btn" id="lp-bulk-sync-off-btn" style="font-size:12px;" ${state.selected.size === 0 ? 'disabled' : ''}>Disable sync</button>
            <button class="btn" id="lp-bulk-delete-btn" title="Remove selected from roster" style="font-size:12px; color:var(--danger);" ${state.selected.size === 0 ? 'disabled' : ''}>&#128465;&#65039; Remove selected</button>
        </div>

        ${state.groups.map(g => groupSectionHTML(g, byGroup[g.id] || [])).join('')}
        ${groupSectionHTML(null, ungrouped)}

        <div id="lp-modal-root"></div>
    `;

    wireControls(container, body);
    wireMetadataControls(container, body, isDraft);
}

// ----------------------------------------------------------------
// Draft templates — a template with no listing_id yet. Cards go on the
// roster (queued) exactly like normal, but instead of Push/Push-live
// there's a listing-metadata panel (clone from an existing listing, or
// fill in by hand) and a "Create listing" batch action that submits
// AddFixedPriceItem for the first time — see
// docs/plans/listing-pricing-system.md, PLANNING session 14 / BUILT
// session 15, and importer/ebay_create_listing.py in the CBMM repo.
// ----------------------------------------------------------------

const METADATA_FIELDS = [
    ['category_id', 'Category ID'],
    ['title', 'Title'],
    ['description_html', 'Description'],
    ['listing_duration', 'Duration'],
    ['item_location', 'Location'],
    ['item_country', 'Country'],
    ['item_postal_code', 'Postal code'],
    ['condition_id', 'Condition ID'],
    ['payment_policy_id', 'Payment policy'],
    ['return_policy_id', 'Return policy'],
    ['shipping_policy_id', 'Shipping policy'],
];

// Save (in the Edit-fields modal) writes ONLY to the DB now, live listing
// or not — Fei's explicit call: accumulate edits, then push everything
// live for real via this button on your own schedule, same "push when
// ready" model as the description system's Push-description button.
// Full current snapshot, not a diff — revise_listing_metadata() doesn't
// care either way (it doesn't diff against eBay's live values, only
// merges caller-supplied fields over the DB row's own values, which is
// what we're already reading them from).
const ALL_METADATA_FIELD_KEYS = [
    ...METADATA_FIELDS.map(([k]) => k), 'sku', 'condition_descriptor_value', 'item_specifics',
];

// eBay's "Card Condition" descriptor (ConditionDescriptors, Name=40001) —
// separate from Condition type (condition_id: 4000 Ungraded / 2750
// Graded). Values confirmed via eBay's docs for category 183454
// ("Collectible Card Game", Fei's real category) — a different category
// could use different values, not handled here.
const CARD_CONDITION_OPTIONS = [
    ['400010', 'Near mint or better'],
    ['400015', 'Lightly played (Excellent)'],
    ['400016', 'Moderately played (Very good)'],
    ['400017', 'Heavily played (Poor)'],
];

// eBay ItemSpecifics — confirmed live on a real listing (Game, Set,
// Language, Manufacturer, Year Manufactured, Card Type, Country/Region
// of Manufacture, Country of Origin) plus Character (Fei's ask, free
// text, not yet used). Stored as one item_specifics jsonb {name: value}
// object — this list is just which inputs the modal renders, not a
// fixed schema eBay enforces.
const ITEM_SPECIFICS_FIELDS = [
    'Game', 'Set', 'Language', 'Manufacturer', 'Year Manufactured',
    'Card Type', 'Country/Region of Manufacture', 'Country of Origin', 'Character',
];

// Description navigation system (family strip / era hub-and-spoke / era
// index) — see docs/plans/listing-pricing-system.md, "Plan: eBay
// description navigation system", and CBMM migration 020. These columns
// are LOCAL ONLY — never sent to eBay directly (sync_description() reads
// them at render time), so they save via a plain Supabase update, not
// through /api/listing-metadata/*.
const FINISH_KIND_OPTIONS = [
    ['non_holo', 'Non-Holo'],
    ['reverse_holo', 'Reverse Holo'],
    ['poke_ball', 'Poké Ball'],
    ['master_ball', 'Master Ball'],
    ['ultra_rare', 'Ultra Rare'],
];

// Inline header-level content — NOT a boxed panel, deliberately (Fei's
// call: this is top-level listing identity, not roster-page furniture,
// so it lives directly in the header area renderBody() wraps this in,
// not buried in its own box further down the page). Shown for BOTH
// draft templates (pre-creation: clone/edit + preview + create) and
// already-live ones (post-creation: edit + revise only — no
// clone/preview/create, since the listing already exists). Same "Edit
// fields" modal either way — Save is DB-only in both cases now; "Push
// metadata live" sends whatever's currently saved to eBay for real, on
// its own schedule, same "accumulate edits then push" model as the
// description system's Push-description button.
function metadataPanelHTML(isDraft) {
    const t = state.template;
    const missing = METADATA_FIELDS.filter(([key]) => !t[key]).map(([, label]) => label);

    const selfSynced = t.source === 'cloned' && t.cloned_from_listing_id === t.listing_id;

    return `
        <span style="font-size:12px; color:var(--text-secondary);">
            ${t.title ? `"${escapeHtml(t.title)}"` : '<em>No title set</em>'}
            ${t.title ? (
                selfSynced ? ' — header synced from eBay'
                : t.source === 'cloned' ? ` — cloned from ${escapeHtml(t.cloned_from_listing_id || '?')}`
                : ' — set manually'
            ) : ''}
        </span>
        ${isDraft ? `
            <span style="font-size:12px; color:${missing.length ? 'var(--warning)' : 'var(--success)'};">
                ${missing.length ? `Missing: ${escapeHtml(missing.join(', '))}` : 'Metadata complete'}
            </span>
        ` : ''}
        ${isDraft ? `<button class="btn" id="lp-clone-metadata-btn" style="margin-left:auto;">Clone from existing listing</button>` : ''}
        ${!isDraft ? `<button class="btn" id="lp-sync-metadata-btn" style="margin-left:auto;"
                              title="Re-fetch this listing's header info (title/description/category/location/policies) from eBay, overwriting anything stored locally — does not touch cards, roster, pricing, or quantities">
                          Sync header from eBay
                      </button>` : ''}
        <button class="btn" id="lp-manual-metadata-btn">Edit fields</button>
        ${!isDraft ? `
            <button class="btn" id="lp-push-metadata-btn">Push metadata live</button>
            <span id="lp-desc-staleness" style="font-size:12px; color:var(--text-secondary);">Description: checking...</span>
            <button class="btn" id="lp-push-description-btn">Push description</button>
        ` : ''}
        ${isDraft ? `
            <button class="btn" id="lp-preview-listing-btn">Preview readiness</button>
            <button class="btn btn-primary" id="lp-create-listing-btn" ${missing.length ? 'disabled' : ''}
                    title="${missing.length ? 'Fill in the missing metadata above first' : ''}">
                Create listing
            </button>
        ` : ''}
    `;
}

function wireMetadataControls(container, body, isDraft) {
    const cloneBtn = body.querySelector('#lp-clone-metadata-btn');
    if (cloneBtn) cloneBtn.addEventListener('click', () => openCloneMetadataModal(container, body));
    const syncBtn = body.querySelector('#lp-sync-metadata-btn');
    if (syncBtn) syncBtn.addEventListener('click', () => doSyncFromEbay(container));
    body.querySelector('#lp-manual-metadata-btn').addEventListener('click', () => openManualMetadataModal(container, body, isDraft));
    const previewBtn = body.querySelector('#lp-preview-listing-btn');
    if (previewBtn) previewBtn.addEventListener('click', () => doPreviewNewListing(container));
    const createBtn = body.querySelector('#lp-create-listing-btn');
    if (createBtn && !createBtn.disabled) createBtn.addEventListener('click', () => doCreateListing(container));
    const pushDescBtn = body.querySelector('#lp-push-description-btn');
    if (pushDescBtn) {
        pushDescBtn.addEventListener('click', () => doPushDescription(container));
        checkDescriptionStaleness(body);
    }
    const pushMetaBtn = body.querySelector('#lp-push-metadata-btn');
    if (pushMetaBtn) pushMetaBtn.addEventListener('click', () => doPushMetadataLive(container));
}

async function doPushMetadataLive(container) {
    const body = container.querySelector('#lp-body');
    const t = state.template;

    const fields = {};
    ALL_METADATA_FIELD_KEYS.forEach(k => {
        if (t[k] !== null && t[k] !== undefined && t[k] !== '') fields[k] = t[k];
    });

    try {
        await callReviseMetadata(fields, true); // dry-run, just to fail fast on a real API/auth problem
        const confirmed = window.confirm(
            `This pushes the currently saved metadata (title/description/category/location/policies/etc.) `
            + `live to eBay listing ${t.listing_id}. Continue?`
        );
        if (!confirmed) return;

        await callReviseMetadata(fields, false);
        await loadListing(container);
    } catch (err) {
        console.error(err);
        window.alert(`Push metadata failed: ${err.message}`);
    }
}

// Staleness comes from a dry-run description-sync (renders fresh + hashes
// vs. pushed_description_hash) — NOT from updated_at, which would false-
// positive on any unrelated field edit (price, sku, ...) and false-
// negative when a SIBLING template's family/era membership changed
// without touching this template's own row. No eBay call, cheap.
async function checkDescriptionStaleness(body) {
    const badge = body.querySelector('#lp-desc-staleness');
    if (!badge) return;
    try {
        const result = await callDescriptionSync(true);
        badge.textContent = result.changed ? 'Description: not pushed since last change' : 'Description: up to date';
        badge.style.color = result.changed ? 'var(--warning)' : 'var(--success)';
    } catch (err) {
        badge.textContent = `Description: couldn't check (${err.message})`;
    }
}

async function doPushDescription(container) {
    const body = container.querySelector('#lp-body');
    const badge = body.querySelector('#lp-desc-staleness');
    try {
        const preview = await callDescriptionSync(true);
        if (!preview.changed) {
            window.alert('Description already matches what was last pushed — nothing to do.');
            return;
        }
        const confirmed = window.confirm(
            `This pushes the rendered description live to eBay listing ${state.template.listing_id}. Continue?`
        );
        if (!confirmed) return;

        await callDescriptionSync(false);
        await loadListing(container);
    } catch (err) {
        console.error(err);
        if (badge) badge.textContent = `Description: push failed (${err.message})`;
    }
}

async function doSyncFromEbay(container) {
    const body = container.querySelector('#lp-body');
    const msg = body.querySelector('#lp-create-listing-msg');
    const listingId = state.template.listing_id;

    const confirmed = window.confirm(
        `Re-fetch header info (title/description/category/location/policies) for eBay listing `
        + `${listingId} and overwrite whatever's stored locally? Cards, roster, pricing, and `
        + `quantities are untouched. This only updates our own record — nothing is sent to eBay.`
    );
    if (!confirmed) return;

    msg.innerHTML = `<span style="color:var(--text-secondary);">Syncing from eBay...</span>`;
    try {
        await callCloneMetadata(listingId);
        msg.innerHTML = `<span style="color:var(--success);">Synced.</span>`;
        await loadListing(container);
    } catch (err) {
        console.error(err);
        msg.innerHTML = `<span style="color:var(--danger)">Sync failed: ${escapeHtml(err.message)}</span>`;
    }
}

// Maps a template's account name (listing_templates.account, e.g.
// 'BIGGYFISH2021') to the numbered eBay account the Picking API expects,
// via GET /api/accounts (names only, built from the desktop's .env).
// Returns null when it can't be resolved: a null account_num makes the API
// reject the request (422) instead of silently acting as account 1.
let accountsCache = null;
async function resolveAccountNum(accountName) {
    try {
        if (!accountsCache) {
            const resp = await fetch(`${PICKING_API_URL}/api/accounts`, {
                headers: { 'x-picking-token': PICKING_API_TOKEN },
            });
            if (!resp.ok) throw new Error(`${resp.status}`);
            accountsCache = (await resp.json()).accounts || [];
        }
        const match = accountsCache.find(a => a.name === accountName);
        if (match) return match.account_num;
        console.warn(`Listing pricing: no eBay account configured for "${accountName}"`);
    } catch (err) {
        accountsCache = null;  // retry next time the page opens
        console.warn('Listing pricing: could not load /api/accounts', err);
    }
    return null;
}

async function callBusinessPolicies() {
    const resp = await fetch(`${PICKING_API_URL}/api/business-policies?account_num=${state.accountNum}`, {
        headers: { 'x-picking-token': PICKING_API_TOKEN },
    });
    if (!resp.ok) throw new Error(`${resp.status} ${await resp.text().catch(() => '')}`);
    return resp.json();
}

async function callCloneMetadata(sourceListingId) {
    const resp = await fetch(`${PICKING_API_URL}/api/listing-metadata/clone`, {
        method: 'POST',
        headers: { 'x-picking-token': PICKING_API_TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify({
            template_id: state.template.id, source_listing_id: sourceListingId, account_num: state.accountNum,
        }),
    });
    if (!resp.ok) throw new Error(`${resp.status} ${await resp.text().catch(() => '')}`);
    return resp.json();
}

async function callSetMetadata(fields) {
    const resp = await fetch(`${PICKING_API_URL}/api/listing-metadata/manual`, {
        method: 'POST',
        headers: { 'x-picking-token': PICKING_API_TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify({ template_id: state.template.id, ...fields }),
    });
    if (!resp.ok) throw new Error(`${resp.status} ${await resp.text().catch(() => '')}`);
    return resp.json();
}

async function callReviseMetadata(fields, dryRun) {
    const resp = await fetch(`${PICKING_API_URL}/api/listing-metadata/revise`, {
        method: 'POST',
        headers: { 'x-picking-token': PICKING_API_TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify({
            template_id: state.template.id, account_num: state.accountNum, dry_run: dryRun, ...fields,
        }),
    });
    if (!resp.ok) throw new Error(`${resp.status} ${await resp.text().catch(() => '')}`);
    return resp.json();
}

async function callDescriptionPresets() {
    const resp = await fetch(`${PICKING_API_URL}/api/description-presets`, {
        headers: { 'x-picking-token': PICKING_API_TOKEN },
    });
    if (!resp.ok) throw new Error(`${resp.status} ${await resp.text().catch(() => '')}`);
    return resp.json();
}

async function callDescriptionPreview(descriptionHtml) {
    const resp = await fetch(`${PICKING_API_URL}/api/description-preview/${state.template.id}`, {
        method: 'POST',
        headers: { 'x-picking-token': PICKING_API_TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify({ description_html: descriptionHtml }),
    });
    if (!resp.ok) throw new Error(`${resp.status} ${await resp.text().catch(() => '')}`);
    return resp.json();
}

// The listing editor picks ONE layout (kind='layout' module) rather than
// hand-building a block list — that building happens once in Configuration,
// not per-listing (Fei, 8/10: "I don't want all these module and block
// build within Edit listing Meta page... just pick a layout and done!").
// This detects whether a listing's CURRENT description_html is already
// exactly one {{layout_key}} reference, so the dropdown can pre-select it;
// anything else (hand-written HTML, multiple tokens, no tokens) is treated
// as custom content and shown via the Advanced raw-HTML toggle instead of
// silently replaced.
function matchedLayoutKey(html, presets) {
    const m = (html || '').trim().match(/^\{\{(\w+)\}\}$/);
    if (!m) return null;
    const preset = presets[m[1]];
    return preset && preset.kind === 'layout' ? m[1] : null;
}

async function callDescriptionSync(dryRun) {
    const resp = await fetch(`${PICKING_API_URL}/api/description-sync/${state.template.id}`, {
        method: 'POST',
        headers: { 'x-picking-token': PICKING_API_TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify({ account_num: state.accountNum, dry_run: dryRun }),
    });
    if (!resp.ok) throw new Error(`${resp.status} ${await resp.text().catch(() => '')}`);
    return resp.json();
}

async function callPreviewNewListing() {
    const resp = await fetch(
        `${PICKING_API_URL}/api/preview-new-listing/${state.template.id}?account_num=${state.accountNum}`,
        { headers: { 'x-picking-token': PICKING_API_TOKEN } },
    );
    if (!resp.ok) throw new Error(`${resp.status} ${await resp.text().catch(() => '')}`);
    return resp.json();
}

async function callCreateListing(dryRun) {
    const resp = await fetch(`${PICKING_API_URL}/api/create-listing`, {
        method: 'POST',
        headers: { 'x-picking-token': PICKING_API_TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify({ template_id: state.template.id, account_num: state.accountNum, dry_run: dryRun }),
    });
    if (!resp.ok) throw new Error(`${resp.status} ${await resp.text().catch(() => '')}`);
    return resp.json();
}

async function openCloneMetadataModal(container, body) {
    const root = body.querySelector('#lp-modal-root');
    root.innerHTML = `
        <div style="position:fixed; inset:0; background:rgba(0,0,0,0.5); display:flex; align-items:center; justify-content:center; z-index:100;">
            <div style="background:var(--bg-secondary); border:1px solid var(--border); border-radius:8px; padding:20px; width:420px; max-width:90vw;">
                <h3 style="margin:0 0 12px;">Clone listing metadata</h3>
                <p style="color:var(--text-secondary); font-size:12px; margin:0 0 10px;">
                    Copies category, description, location, duration, and business policies from an
                    existing live listing — you can review/edit anything afterward before creating.
                </p>
                <label style="font-size:13px; display:block; margin-bottom:10px;">Existing eBay Item #
                    <input type="text" id="lp-clone-source-id" placeholder="e.g. 336204674240" style="width:100%; margin-top:4px;" />
                </label>
                <div id="lp-clone-error" style="color:var(--danger); font-size:12px; margin-bottom:8px;"></div>
                <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:8px;">
                    <button type="button" class="btn" id="lp-clone-cancel">Cancel</button>
                    <button type="button" class="btn btn-primary" id="lp-clone-go">Clone</button>
                </div>
            </div>
        </div>
    `;

    root.querySelector('#lp-clone-cancel').addEventListener('click', () => { root.innerHTML = ''; });
    root.querySelector('#lp-clone-go').addEventListener('click', async () => {
        const sourceId = root.querySelector('#lp-clone-source-id').value.trim();
        const errBox = root.querySelector('#lp-clone-error');
        if (!sourceId) { errBox.textContent = 'Enter an Item #.'; return; }

        const goBtn = root.querySelector('#lp-clone-go');
        goBtn.disabled = true;
        errBox.textContent = '';
        try {
            await callCloneMetadata(sourceId);
            root.innerHTML = '';
            await loadListing(container);
        } catch (err) {
            errBox.textContent = err.message;
            goBtn.disabled = false;
        }
    });
}

async function openManualMetadataModal(container, body, isDraft) {
    const t = state.template;
    let policies = { payment: [], return: [], shipping: [] };
    let priorTemplates = [];
    let cardSets = [];
    let descriptionPresets = {};
    let themeKeys = ['default'];
    try {
        [policies, priorTemplates, cardSets, descriptionPresets, themeKeys] = await Promise.all([
            callBusinessPolicies(),
            supabase.from('listing_templates')
                .select('category_id, listing_duration, item_location')
                .then(({ data }) => data || []),
            supabase.from('card_sets').select('id, name, series').order('series').order('name')
                .then(({ data }) => data || []),
            callDescriptionPresets().catch(() => ({})),
            supabase.from('description_theme_settings').select('theme_key')
                .then(({ data }) => {
                    const keys = [...new Set((data || []).map(r => r.theme_key || 'default'))];
                    return (keys.length ? keys : ['default'])
                        .sort((a, b) => (a === 'default' ? -1 : b === 'default' ? 1 : a.localeCompare(b)));
                }),
        ]);
    } catch (err) {
        console.error('Failed to load business policies / prior templates / card sets:', err);
    }

    // Distinct non-null values already used on ANY template — for fields
    // that are almost always the same across Fei's listings (category,
    // duration, location, policies are already dropdowns for the same
    // reason), a dropdown of "what you've used before" beats retyping a
    // raw ID/code every time, with an escape hatch for a genuinely new one.
    const priorValues = (key) => [...new Set(priorTemplates.map(r => r[key]).filter(Boolean))].sort();

    const root = body.querySelector('#lp-modal-root');
    const OTHER = '__other__';
    const policySelect = (id, label, current, options) => `
        <label style="font-size:13px; display:block; margin-bottom:10px;">${label}
            <select id="${id}" style="width:100%; margin-top:4px;">
                <option value="">(none)</option>
                ${options.map(o => `<option value="${escapeHtml(o.profile_id)}" ${String(current) === String(o.profile_id) ? 'selected' : ''}>
                    ${escapeHtml(o.profile_name)}
                </option>`).join('')}
            </select>
        </label>
    `;
    // A dropdown of previously-used values plus "Other (type new)..." —
    // selecting Other reveals a paired free-text input. wireSelectOrOther()
    // toggles that input's visibility; valOrOther() reads whichever is active.
    const selectOrOtherField = (id, label, value, options) => {
        const known = options.includes(value);
        return `
            <label style="font-size:13px; display:block; margin-bottom:10px;">${label}
                <select id="${id}" style="width:100%; margin-top:4px;">
                    <option value="">(none)</option>
                    ${options.map(o => `<option value="${escapeHtml(o)}" ${value === o ? 'selected' : ''}>${escapeHtml(o)}</option>`).join('')}
                    <option value="${OTHER}" ${value && !known ? 'selected' : ''}>Other (type new)...</option>
                </select>
                <input type="text" id="${id}-other" placeholder="Type a new value"
                       value="${escapeHtml(value && !known ? value : '')}"
                       style="width:100%; margin-top:4px; display:${value && !known ? 'block' : 'none'};" />
            </label>
        `;
    };
    // Same dropdown-of-known-values + "Other (type new)..." pattern as
    // selectOrOtherField, but for [value, label] pairs whose display label
    // differs from the stored value (e.g. finish_kind 'reverse_holo' shows
    // as "Reverse Holo") — the value column has no DB-level enum, so a
    // typed-in custom value works fine, it just won't get a friendly label
    // anywhere it's displayed later (falls back to showing the raw value).
    const selectOrOtherFieldLabeled = (id, label, value, options) => {
        const known = options.some(([v]) => v === value);
        return `
            <label style="font-size:13px; display:block; margin-bottom:10px;">${label}
                <select id="${id}" style="width:100%; margin-top:4px;">
                    <option value="">(none)</option>
                    ${options.map(([v, l]) => `<option value="${escapeHtml(v)}" ${value === v ? 'selected' : ''}>${escapeHtml(l)}</option>`).join('')}
                    <option value="${OTHER}" ${value && !known ? 'selected' : ''}>Other (type new)...</option>
                </select>
                <input type="text" id="${id}-other" placeholder="Type a new value"
                       value="${escapeHtml(value && !known ? value : '')}"
                       style="width:100%; margin-top:4px; display:${value && !known ? 'block' : 'none'};" />
            </label>
        `;
    };
    const textField = (id, label, value, multiline = false) => `
        <label style="font-size:13px; display:block; margin-bottom:10px;">${label}
            ${multiline
                ? `<textarea id="${id}" rows="4" style="width:100%; margin-top:4px;">${escapeHtml(value || '')}</textarea>`
                : `<input type="text" id="${id}" value="${escapeHtml(value || '')}" style="width:100%; margin-top:4px;" />`}
        </label>
    `;

    root.innerHTML = `
        <div style="position:fixed; inset:0; background:rgba(0,0,0,0.5); display:flex; align-items:center; justify-content:center; z-index:100; overflow-y:auto;">
            <div style="background:var(--bg-secondary); border:1px solid var(--border); border-radius:8px; padding:20px; width:480px; max-width:90vw; max-height:85vh; overflow-y:auto;">
                <h3 style="margin:0 0 12px;">Edit listing metadata</h3>
                ${!isDraft ? `<p style="color:var(--text-secondary); font-size:12px; margin:0 0 10px;">
                    Saving here only updates our own record for listing ${escapeHtml(t.listing_id || '')} —
                    use "Push metadata live" on the listing page when you're ready to send these changes to eBay for real.
                </p>` : ''}
                ${selectOrOtherField('lp-meta-category', 'Category ID', t.category_id, priorValues('category_id'))}
                ${textField('lp-meta-title', 'Title', t.title)}
                <label style="font-size:13px; display:block; margin-bottom:4px;">Description</label>
                <p style="font-size:11px; color:var(--text-secondary); margin:0 0 6px;">
                    Build/edit layouts in Configuration &rarr; Description templates.
                </p>
                <div style="display:flex; gap:6px; margin-bottom:6px;">
                    <select id="lp-desc-layout-select" style="flex:1;">
                        <option value="">(choose a layout)</option>
                        ${Object.entries(descriptionPresets).filter(([, p]) => p.kind === 'layout')
                            .map(([key, p]) => `<option value="${escapeHtml(key)}"
                                ${key === matchedLayoutKey(t.description_html, descriptionPresets) ? 'selected' : ''}>
                                ${escapeHtml(p.label)}</option>`).join('')}
                    </select>
                    <button type="button" class="btn" id="lp-desc-preview-btn">Preview</button>
                </div>
                <label style="font-size:11px; color:var(--text-secondary); display:block; margin-bottom:4px;">
                    <input type="checkbox" id="lp-desc-advanced-toggle" /> Advanced (edit raw HTML instead)
                </label>
                <textarea id="lp-meta-description-raw" rows="10" style="width:100%; font-family:monospace; font-size:12px; margin-bottom:10px; display:none;"></textarea>
                ${selectOrOtherField('lp-meta-duration', 'Listing duration', t.listing_duration, priorValues('listing_duration'))}
                ${selectOrOtherField('lp-meta-location', 'Location', t.item_location, priorValues('item_location'))}
                ${textField('lp-meta-country', 'Country (e.g. US)', t.item_country)}
                ${textField('lp-meta-postal', 'Postal code', t.item_postal_code)}
                <label style="font-size:13px; display:block; margin-bottom:10px;">Condition type
                    <select id="lp-meta-condition" style="width:100%; margin-top:4px;">
                        <option value="">(none)</option>
                        <option value="4000" ${t.condition_id === '4000' ? 'selected' : ''}>Ungraded</option>
                        <option value="2750" ${t.condition_id === '2750' ? 'selected' : ''}>Graded</option>
                    </select>
                </label>
                <label style="font-size:13px; display:block; margin-bottom:10px;">Card condition
                    <select id="lp-meta-card-condition" style="width:100%; margin-top:4px;">
                        <option value="">(none)</option>
                        ${CARD_CONDITION_OPTIONS.map(([v, l]) => `<option value="${v}" ${t.condition_descriptor_value === v ? 'selected' : ''}>${escapeHtml(l)}</option>`).join('')}
                    </select>
                </label>
                ${textField('lp-meta-sku', 'Custom label (SKU)', t.sku)}
                ${policySelect('lp-meta-payment', 'Payment policy', t.payment_policy_id, policies.payment)}
                ${policySelect('lp-meta-return', 'Return policy', t.return_policy_id, policies.return)}
                ${policySelect('lp-meta-shipping', 'Shipping policy', t.shipping_policy_id, policies.shipping)}
                <strong style="font-size:13px; display:block; margin:14px 0 10px; border-top:1px solid var(--border); padding-top:12px;">Item specifics</strong>
                ${ITEM_SPECIFICS_FIELDS.map((key, i) => textField(`lp-spec-${i}`, key, (t.item_specifics || {})[key])).join('')}
                <strong style="font-size:13px; display:block; margin:14px 0 10px; border-top:1px solid var(--border); padding-top:12px;">
                    Description navigation (family strip / era hub-and-spoke / era index)
                </strong>
                <label style="font-size:13px; display:block; margin-bottom:10px;">Set
                    <select id="lp-nav-set" style="width:100%; margin-top:4px;">
                        <option value="">(none — not part of the nav system)</option>
                        ${cardSets.map(s => `<option value="${escapeHtml(s.id)}" ${t.set_id === s.id ? 'selected' : ''}>
                            ${escapeHtml(s.series ? `${s.series} — ${s.name}` : s.name)}
                        </option>`).join('')}
                    </select>
                </label>
                ${selectOrOtherFieldLabeled('lp-nav-finish', 'Finish kind', t.finish_kind, FINISH_KIND_OPTIONS)}
                ${selectOrOtherField('lp-nav-theme', 'Theme ((none) = default — manage themes in Configuration → Description templates)', t.theme_key, themeKeys)}
                ${textField('lp-nav-family-label', 'Family label (buyer-facing, e.g. "Reverse Holo")', t.family_label)}
                ${textField('lp-nav-family-description', 'Family description (only shown by a custom item template, via {{item_description}})', t.family_description, true)}
                <label style="font-size:13px; display:block; margin-bottom:10px;">Nav rank (order within the family strip)
                    <input type="number" id="lp-nav-rank" value="${t.nav_rank ?? ''}" style="width:100%; margin-top:4px;" />
                </label>
                <label style="font-size:13px; display:block; margin-bottom:10px;">
                    <input type="checkbox" id="lp-nav-primary" ${t.is_set_primary ? 'checked' : ''} />
                    Primary listing for this set (fallback front door — at most one per set)
                </label>
                <label style="font-size:13px; display:block; margin-bottom:10px;">
                    <input type="checkbox" id="lp-nav-show" ${t.show_in_nav !== false ? 'checked' : ''} />
                    Show in nav
                </label>
                ${textField('lp-nav-image-url', 'Nav image URL (eBay-hosted gallery photo)', t.nav_image_url)}
                <div style="margin:-6px 0 10px;">
                    <button type="button" class="btn" id="lp-nav-image-upload-btn">Upload to eBay hub...</button>
                </div>
                <div id="lp-meta-error" style="color:var(--danger); font-size:12px; margin-bottom:8px;"></div>
                <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:8px;">
                    <button type="button" class="btn" id="lp-meta-cancel">Cancel</button>
                    <button type="button" class="btn btn-primary" id="lp-meta-save">Save</button>
                </div>
            </div>
        </div>
    `;

    const wireSelectOrOther = (id) => {
        const select = root.querySelector(`#${id}`);
        const other = root.querySelector(`#${id}-other`);
        select.addEventListener('change', () => {
            other.style.display = select.value === OTHER ? 'block' : 'none';
        });
    };
    ['lp-meta-category', 'lp-meta-duration', 'lp-meta-location', 'lp-nav-finish', 'lp-nav-theme'].forEach(wireSelectOrOther);

    // Layout picker (8/10 redesign): description_html stays a plain
    // {{key}}-containing string in storage — picking a layout just sets it
    // to a single {{layout_key}} reference. Building/arranging modules
    // happens in Configuration, not here; Advanced mode is the escape
    // hatch for content that isn't a clean single-layout reference (a
    // legacy hand-written description, or genuinely custom HTML for just
    // this one listing) so nothing gets silently overwritten by opening
    // this modal.
    const layoutSelect = root.querySelector('#lp-desc-layout-select');
    const rawTextarea = root.querySelector('#lp-meta-description-raw');
    const advancedToggle = root.querySelector('#lp-desc-advanced-toggle');

    let descAdvancedMode = !matchedLayoutKey(t.description_html, descriptionPresets);
    rawTextarea.value = t.description_html || '';
    advancedToggle.checked = descAdvancedMode;

    const currentDescriptionHtml = () =>
        descAdvancedMode ? rawTextarea.value : (layoutSelect.value ? `{{${layoutSelect.value}}}` : '');

    function syncAdvancedVisibility() {
        layoutSelect.style.display = descAdvancedMode ? 'none' : '';
        rawTextarea.style.display = descAdvancedMode ? '' : 'none';
    }

    advancedToggle.addEventListener('change', () => {
        if (advancedToggle.checked) {
            if (layoutSelect.value) rawTextarea.value = `{{${layoutSelect.value}}}`;
            descAdvancedMode = true;
        } else {
            layoutSelect.value = matchedLayoutKey(rawTextarea.value, descriptionPresets) || '';
            descAdvancedMode = false;
        }
        syncAdvancedVisibility();
    });

    syncAdvancedVisibility();

    root.querySelector('#lp-desc-preview-btn').addEventListener('click', async () => {
        const previewBtn = root.querySelector('#lp-desc-preview-btn');
        previewBtn.disabled = true;
        try {
            const result = await callDescriptionPreview(currentDescriptionHtml());
            openDescriptionPreviewModal(result.html);
        } catch (err) {
            window.alert(`Preview failed: ${err.message}`);
        } finally {
            previewBtn.disabled = false;
        }
    });

    const valOrOther = (id) => {
        const select = root.querySelector(`#${id}`);
        if (select.value === OTHER) return root.querySelector(`#${id}-other`).value.trim() || null;
        return select.value || null;
    };

    root.querySelector('#lp-nav-image-upload-btn').addEventListener('click', () => {
        // Appended straight to document.body, NOT into #lp-modal-root — this
        // modal already occupies #lp-modal-root, and overwriting it here
        // would blow away every unsaved field above. Stacks on top instead
        // via a higher z-index.
        openStageNavImageModal(t.id, (url) => {
            root.querySelector('#lp-nav-image-url').value = url;
        });
    });

    root.querySelector('#lp-meta-cancel').addEventListener('click', () => { root.innerHTML = ''; });
    root.querySelector('#lp-meta-save').addEventListener('click', async () => {
        const val = id => root.querySelector(id).value.trim() || null;

        const itemSpecifics = {};
        ITEM_SPECIFICS_FIELDS.forEach((key, i) => {
            const v = val(`#lp-spec-${i}`);
            if (v) itemSpecifics[key] = v;
        });

        const fields = {
            category_id: valOrOther('lp-meta-category'),
            title: val('#lp-meta-title'),
            description_html: currentDescriptionHtml().trim() || null,
            listing_duration: valOrOther('lp-meta-duration'),
            item_location: valOrOther('lp-meta-location'),
            item_country: val('#lp-meta-country'),
            item_postal_code: val('#lp-meta-postal'),
            condition_id: val('#lp-meta-condition'),
            condition_descriptor_value: val('#lp-meta-card-condition'),
            sku: val('#lp-meta-sku'),
            payment_policy_id: val('#lp-meta-payment'),
            return_policy_id: val('#lp-meta-return'),
            shipping_policy_id: val('#lp-meta-shipping'),
            item_specifics: Object.keys(itemSpecifics).length ? itemSpecifics : null,
        };

        // Description-nav fields (migration 020) are LOCAL ONLY — never
        // sent to eBay, so they save via a plain Supabase update rather
        // than through /api/listing-metadata/manual's ALL_METADATA_FIELDS
        // filter, which doesn't know about them.
        const rawNavRank = root.querySelector('#lp-nav-rank').value.trim();
        const navFields = {
            set_id: root.querySelector('#lp-nav-set').value || null,
            finish_kind: valOrOther('lp-nav-finish'),
            theme_key: valOrOther('lp-nav-theme'),
            family_label: val('#lp-nav-family-label'),
            family_description: val('#lp-nav-family-description'),
            nav_rank: rawNavRank === '' ? null : parseInt(rawNavRank, 10),
            is_set_primary: root.querySelector('#lp-nav-primary').checked,
            show_in_nav: root.querySelector('#lp-nav-show').checked,
            nav_image_url: val('#lp-nav-image-url'),
        };

        const saveBtn = root.querySelector('#lp-meta-save');
        const errBox = root.querySelector('#lp-meta-error');
        saveBtn.disabled = true;
        errBox.textContent = '';

        // Drop unset fields so a blank input doesn't overwrite an already
        // -good value with null — same partial-update semantics either way.
        const changed = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== null));

        try {
            const { error: navErr } = await supabase.from('listing_templates').update(navFields).eq('id', t.id);
            if (navErr) throw navErr;

            // DB-only, live listing or not — see "Push metadata live" for
            // actually sending this to eBay, on your own schedule.
            await callSetMetadata(changed);
            root.innerHTML = '';
            await loadListing(container);
        } catch (err) {
            errBox.textContent = err.message;
            saveBtn.disabled = false;
        }
    });
}

// Top-level overlay (not inside #lp-modal-root) so it can layer on top of
// the still-open Edit-fields modal without clobbering it. iframe + srcdoc
// is a faithful render since eBay strips JS from descriptions anyway.
function openDescriptionPreviewModal(html) {
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.6); '
        + 'display:flex; align-items:center; justify-content:center; z-index:200;';
    overlay.innerHTML = `
        <div style="background:var(--bg-secondary); border:1px solid var(--border); border-radius:8px; padding:16px; width:820px; max-width:95vw; max-height:90vh; display:flex; flex-direction:column;">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
                <h3 style="margin:0;">Description preview</h3>
                <div style="display:flex; gap:6px;">
                    <button type="button" class="btn" id="lp-preview-desktop">Desktop</button>
                    <button type="button" class="btn" id="lp-preview-mobile">Mobile</button>
                    <button type="button" class="btn" id="lp-preview-close">Close</button>
                </div>
            </div>
            <iframe id="lp-preview-frame" style="border:1px solid var(--border); width:100%; height:70vh; background:#fff; align-self:center;"></iframe>
        </div>
    `;
    document.body.appendChild(overlay);
    const frame = overlay.querySelector('#lp-preview-frame');
    frame.srcdoc = html;
    overlay.querySelector('#lp-preview-desktop').addEventListener('click', () => { frame.style.width = '100%'; });
    overlay.querySelector('#lp-preview-mobile').addEventListener('click', () => { frame.style.width = '375px'; });
    overlay.querySelector('#lp-preview-close').addEventListener('click', () => overlay.remove());
}

async function doPreviewNewListing(container) {
    const body = container.querySelector('#lp-body');
    const msg = body.querySelector('#lp-create-listing-msg');
    msg.innerHTML = `<span style="color:var(--text-secondary);">Checking...</span>`;
    try {
        const result = await callPreviewNewListing();
        const readyLines = result.ready.map(r => `${cardLabel(r)}: ${formatPrice(r.resolved_price)} x${r.available_qty}`);
        const notReadyLines = result.not_ready.map(r => `${cardLabel(r)}: ${r.reason}`);
        msg.innerHTML = `
            <div style="color:var(--success);">Ready: ${result.ready.length}</div>
            ${readyLines.length ? `<ul style="margin:4px 0 8px; padding-left:18px;">${readyLines.map(l => `<li>${escapeHtml(l)}</li>`).join('')}</ul>` : ''}
            ${result.not_ready.length ? `
                <div style="color:var(--warning);">Not ready: ${result.not_ready.length}</div>
                <ul style="margin:4px 0; padding-left:18px;">${notReadyLines.map(l => `<li>${escapeHtml(l)}</li>`).join('')}</ul>
            ` : ''}
        `;
    } catch (err) {
        console.error(err);
        msg.innerHTML = `<span style="color:var(--danger)">Preview failed: ${escapeHtml(err.message)}</span>`;
    }
}

async function doCreateListing(container) {
    const body = container.querySelector('#lp-body');
    const msg = body.querySelector('#lp-create-listing-msg');
    const createBtn = body.querySelector('#lp-create-listing-btn');
    if (createBtn) createBtn.disabled = true;

    try {
        msg.innerHTML = `<span style="color:var(--text-secondary);">Checking...</span>`;
        const preview = await callCreateListing(true);
        if (!preview.ready_count) {
            msg.innerHTML = `<span style="color:var(--warning);">No ready cards — use Preview readiness above to see why.</span>`;
            return;
        }
        const notReadyNote = preview.not_ready_count
            ? ` (${preview.not_ready_count} card(s) staying queued — 0 available quantity)` : '';
        const confirmed = window.confirm(
            `This creates a brand-new, LIVE eBay listing with ${preview.ready_count} card(s)${notReadyNote}. `
            + `This is real and public — continue?`
        );
        if (!confirmed) { msg.innerHTML = ''; return; }

        msg.innerHTML = `<span style="color:var(--text-secondary);">Creating listing...</span>`;
        const result = await callCreateListing(false);
        msg.innerHTML = `<span style="color:var(--success);">
            Created eBay listing ${escapeHtml(result.listing_id)} with ${result.ready_count} card(s).
        </span>`;
        await loadListing(container);
    } catch (err) {
        console.error(err);
        msg.innerHTML = `<span style="color:var(--danger)">Create failed: ${escapeHtml(err.message)}
            — is picking_api.py running and reachable at ${PICKING_API_URL}?</span>`;
    } finally {
        if (createBtn) createBtn.disabled = false;
    }
}

function groupSectionHTML(group, rows) {
    const title = group ? escapeHtml(group.name) : '(no group)';
    const profile = group && group.profile_id ? state.profiles.find(p => p.id === group.profile_id) : null;
    const groupKey = group ? group.id : '__ungrouped__';
    const allSelected = rows.length > 0 && rows.every(r => state.selected.has(r.row_id));

    return `
        <div class="lp-group" style="border:1px solid var(--border); border-radius:8px; margin-bottom:14px; overflow:hidden;">
            <div style="display:flex; align-items:center; gap:12px; padding:10px 14px; background:var(--bg-tertiary); flex-wrap:wrap;">
                <input type="checkbox" class="lp-group-select-all" data-group-key="${groupKey}"
                       title="Select all in this group" ${allSelected ? 'checked' : ''} ${rows.length === 0 ? 'disabled' : ''} />
                <span class="badge" style="background:rgba(74,140,255,0.15); color:var(--accent);">${title}</span>
                <span style="font-size:12px; color:var(--text-secondary);">${rows.length} card(s)</span>
                ${!group ? `
                    <select id="lp-nogroup-assign-select" style="font-size:12px; margin-left:auto;" ${state.selected.size === 0 ? 'disabled' : ''}>
                        <option value="">Assign selected to group...</option>
                        ${state.groups.map(g => `<option value="${g.id}">${escapeHtml(g.name)}</option>`).join('')}
                    </select>
                ` : ''}
                ${group ? `
                    <label style="font-size:12px; color:var(--text-secondary); margin-left:auto;">Profile
                        <select class="lp-group-profile-picker" data-group-id="${group.id}" style="margin-left:6px;">
                            <option value="">(none — falls to platform default)</option>
                            ${state.profiles.map(p => `<option value="${p.id}" ${profile && profile.id === p.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}
                            <option value="__new__">+ New profile...</option>
                        </select>
                    </label>
                    ${profile ? `<button class="btn lp-edit-tiers-btn" data-profile-id="${profile.id}" style="font-size:12px; padding:3px 8px;">Edit tiers</button>` : ''}
                    <button class="btn lp-rename-group-btn" data-group-id="${group.id}" style="font-size:12px; padding:3px 8px;">Rename</button>
                    <button class="btn lp-delete-group-btn" data-group-id="${group.id}" style="font-size:12px; padding:3px 8px; color:var(--danger);">Delete</button>
                    ${rows.length ? `<button class="btn lp-balance-group-btn" data-group-id="${group.id}" title="Balance quantity across every listing for every card in this group" style="font-size:12px; padding:3px 8px;">Balance group</button>` : ''}
                ` : ''}
            </div>
            ${rows.length ? `
                <table>
                    <thead><tr>
                        <th style="width:24px;"></th><th></th><th>Variation</th><th>Set</th><th>Status</th><th>Market</th><th>Resolved</th><th>Source</th><th>Synced?</th><th>Available</th><th>Resolved Qty</th><th>Low-stock qty</th><th title="Pin = exact price. Floor = never below this price (market/tier can go higher). A pin wins over a floor.">Pin / floor</th><th>Qty Limit pin</th><th>Actions</th>
                    </tr></thead>
                    <tbody>${rows.map(r => rowHTML(r)).join('')}</tbody>
                </table>
            ` : `<p style="color:var(--text-secondary); font-size:13px; padding:10px 14px;">No cards here yet.</p>`}
        </div>
    `;
}

function rowHTML(r) {
    const listingRow = state.listingRowsByPLId[r.platform_listing_id] || {};
    const diff = pushDiff(r);
    const stale = r.status === 'active' && diff.needsPush;
    const isActive = r.status === 'active';
    return `
        <tr data-row-id="${r.row_id}" ${stale ? 'style="background:rgba(245,166,35,0.06);"' : ''}>
            <td><input type="checkbox" class="lp-row-checkbox" data-row-id="${r.row_id}" ${state.selected.has(r.row_id) ? 'checked' : ''} /></td>
            <td>${(r.status === 'queued' || r.status === 'active')
                ? `<div class="lp-thumb-upload" data-row-id="${r.row_id}" style="cursor:pointer; position:relative; width:fit-content;"
                        title="${escapeHtml(thumbTitle(r))}">
                      ${thumbInnerHTML(r)}
                  </div>`
                : imgHtml(r.image_url)}</td>
            <td>${r.status === 'queued'
                ? `<input type="text" class="lp-custom-name-input" data-row-id="${r.row_id}"
                          value="${escapeHtml(r.custom_name || '')}"
                          placeholder="${escapeHtml(r.preview_name || cardLabel(r))}"
                          title="${escapeHtml(r.preview_name || 'eBay variation name at push time — leave blank to keep auto-generating from name_format')}"
                          style="width:100%; font-size:13px; background:transparent; border:1px solid var(--border); border-radius:3px; padding:2px 4px;" />`
                : escapeHtml(listingRow.external_id || cardLabel(r))}
                <div style="font-size:11px; color:var(--text-secondary);">${escapeHtml(r.derived_label)}</div>
            </td>
            <td style="font-size:12px; color:var(--text-secondary);">${escapeHtml(r.set_name || '-')}</td>
            <td>${statusBadge(r.status)}</td>
            <td><input type="number" step="0.01" class="lp-market-price-input" data-variant-id="${r.variant_id}" data-row-id="${r.row_id}"
                       value="${r.market_price ?? ''}" placeholder="none"
                       title="${r.market_price_source === 'manual' ? 'Manually set' : ''}"
                       style="width:70px; ${r.market_price_source === 'manual' ? 'background:rgba(167,139,250,0.12); border-color:#a78bfa;' : ''}" />
                       ${marketPriceChangeHTML(r)}</td>
            <td class="lp-resolved-price-cell">${resolvedPriceCellHTML(r, diff)}</td>
            <td class="lp-source-cell">${sourceBadge(r.price_source)}</td>
            <td class="lp-synced-cell">${isActive
                ? (isGatedIn(r) ? '<span style="color:var(--success); font-size:12px;">yes</span>' : '<span style="color:var(--text-secondary); font-size:12px;">no</span>')
                : '<span style="color:var(--text-secondary); font-size:12px;">n/a</span>'}</td>
            <td><span class="lp-available-cell" title="Available for this listing / total owned in inventory">${availableQtyText(r)}</span>
                ${onTheWayBadgeHTML(r)}
                <a href="#" class="lp-balance-qty-link" data-variant-id="${r.variant_id}" data-card-label="${escapeHtml(cardLabel(r))}" data-row-id="${r.row_id}"
                   style="font-size:10px; margin-left:4px; color:var(--accent);" title="Balance quantity across every listing that offers this card">Balance</a>
            </td>
            <td class="lp-resolved-qty-cell">${resolvedQtyCellHTML(r, diff)}</td>
            <td><input type="number" class="lp-low-stock-input" data-row-id="${r.row_id}"
                       value="${r.row_low_stock_qty ?? ''}" placeholder="-" style="width:60px;" /></td>
            <td>
                <input type="number" step="0.01" class="lp-pin-input" data-row-id="${r.row_id}"
                       value="${r.manual_price ?? ''}" placeholder="pin (exact)" title="Pin: exact price" style="width:90px; display:block;" />
                <input type="number" step="0.01" class="lp-floor-input" data-row-id="${r.row_id}"
                       value="${r.floor_price ?? ''}" placeholder="floor (min)" title="Floor: never below this price (ignored while a pin is set)" style="width:90px; display:block; margin-top:3px;" />
            </td>
            <td><input type="number" class="lp-qty-limit-input" data-row-id="${r.row_id}"
                       value="${r.row_quantity_limit ?? ''}" placeholder="default" style="width:70px;" /></td>
            <td style="white-space:nowrap;">${actionsHTML(r)}</td>
        </tr>
    `;
}

function actionsHTML(r) {
    if (r.status === 'active') {
        return `<button class="btn lp-remove-card-btn" data-row-id="${r.row_id}" style="font-size:11px; padding:2px 8px; color:var(--danger);">Remove</button>`;
    }
    if (r.status === 'queued') {
        // "Push live" adds ONE variation to an ALREADY-LIVE listing —
        // meaningless (and would fail server-side) for a draft template
        // that has no listing_id yet. Those cards go live as a batch via
        // the "Create listing" flow instead (see draftMetadataHTML()).
        const isDraft = !state.template?.listing_id;
        return `
            <button class="btn lp-fill-name-btn" data-row-id="${r.row_id}" title="Fill the auto-generated eBay name into the name box above so you can correct it" style="font-size:11px; padding:2px 6px;">&#10024;</button>
            ${isDraft ? '' : `<button class="btn lp-push-card-btn" data-row-id="${r.row_id}" style="font-size:11px; padding:2px 8px;">Push live</button>`}
            <button class="btn lp-fix-card-btn" data-row-id="${r.row_id}" data-current-label="${escapeHtml(cardLabel(r))}" style="font-size:11px; padding:2px 8px;">Fix card</button>
            <button class="btn lp-delete-roster-btn" data-row-id="${r.row_id}" title="Remove from roster" style="font-size:11px; padding:2px 6px; color:var(--danger);">&#128465;&#65039;</button>
        `;
    }
    // sold_out_retained — already off eBay, nothing left to push live again for this row.
    return `<button class="btn lp-delete-roster-btn" data-row-id="${r.row_id}" title="Remove from roster" style="font-size:11px; padding:2px 6px; color:var(--danger);">&#128465;&#65039;</button>`;
}

// Fills the auto-generated eBay variation name into a row's name input (and
// saves it as custom_name) so it's a starting point the user can correct in
// place instead of a preview-only placeholder they'd have to retype.
// Reuses preview_name if loadListing()'s batched render_variation_names()
// call already rendered one for this row; rows that already had a
// custom_name were skipped by that batch (see loadListing()), so those
// render one fresh here via the same RPC.
async function fillGeneratedName(container, rowId) {
    const row = state.resolvedRows.find(r => r.row_id === rowId);
    if (!row) return;

    let name = row.preview_name;
    if (!name) {
        const { data, error } = await supabase.rpc('render_variation_names', {
            p_template_id: state.template.id,
            p_variant_ids: [row.variant_id],
        });
        if (error) { window.alert(`Failed to generate name: ${error.message}`); return; }
        name = data?.[0]?.rendered_name || cardLabel(row);
    }

    const input = container.querySelector(`.lp-custom-name-input[data-row-id="${rowId}"]`);
    if (input) { input.value = name; input.focus(); input.select(); }
    await saveCustomName(container, rowId, name);
}

// Custom eBay variation name (migration 012) — only ever editable for
// queued rows (see rowHTML). When set, push_single_card_live() /
// _do_promotions()'s promotion path use it verbatim instead of computing
// one via _render_variation_name(). Clearing it reverts to auto-generation
// at push time.
async function saveCustomName(container, rowId, raw) {
    const { error } = await supabase.from('listing_card_assignments')
        .update({ custom_name: raw === '' ? null : raw }).eq('id', rowId);
    if (error) { window.alert(`Failed to save custom name: ${error.message}`); return; }
    await refreshRowDerivedCells(container, rowId);
}

// ----------------------------------------------------------------
// Wiring
// ----------------------------------------------------------------

function wireControls(container, body) {
    body.querySelector('#lp-back-to-templates-btn').addEventListener('click', () => renderTemplatesList(container));

    // Shift-click range select: click (not change, so we can read e.shiftKey)
    // on a checkbox with shift held toggles every checkbox between it and
    // the last one clicked, matching the state the just-clicked box ended
    // up in — same convention as file-manager-style multi-select.
    const checkboxes = [...body.querySelectorAll('.lp-row-checkbox')];
    checkboxes.forEach((cb, index) => {
        cb.addEventListener('click', (e) => {
            if (e.shiftKey && lastClickedCheckboxIndex !== null) {
                const [start, end] = [lastClickedCheckboxIndex, index].sort((a, b) => a - b);
                const checked = cb.checked;
                for (let i = start; i <= end; i++) {
                    checkboxes[i].checked = checked;
                    if (checked) state.selected.add(checkboxes[i].dataset.rowId);
                    else state.selected.delete(checkboxes[i].dataset.rowId);
                }
            } else {
                if (cb.checked) state.selected.add(cb.dataset.rowId);
                else state.selected.delete(cb.dataset.rowId);
            }
            lastClickedCheckboxIndex = index;
            renderBody(container);
        });
    });

    body.querySelectorAll('.lp-group-select-all').forEach(cb => {
        cb.addEventListener('change', () => {
            const rowCheckboxes = [...cb.closest('.lp-group').querySelectorAll('.lp-row-checkbox')];
            rowCheckboxes.forEach(rcb => {
                rcb.checked = cb.checked;
                if (cb.checked) state.selected.add(rcb.dataset.rowId);
                else state.selected.delete(rcb.dataset.rowId);
            });
            renderBody(container);
        });
    });

    // Shared by the toolbar's "Assign selected to group" dropdown and the
    // one duplicated into the "(no group)" section header (#2, Fei
    // 2026-10-26) — both just set group_id on whatever's in
    // state.selected, so there's one write path regardless of which
    // control the click came from.
    const assignSelectedToGroup = async (value) => {
        if (!value) return;
        const groupId = value === '__none__' ? null : value;
        const { error } = await supabase.from('listing_card_assignments')
            .update({ group_id: groupId })
            .in('id', [...state.selected]);
        if (error) {
            window.alert(`Failed to assign group: ${error.message}`);
            return;
        }
        state.selected = new Set();
        await loadListing(container);
    };

    body.querySelector('#lp-bulk-group-select').addEventListener('change', (e) => assignSelectedToGroup(e.target.value));
    body.querySelector('#lp-nogroup-assign-select')?.addEventListener('change', (e) => assignSelectedToGroup(e.target.value));

    // sync_enabled lives on platform_listings, only meaningful for
    // 'active' rows (queued rows have no platform_listings row at all)
    // — a mixed selection just silently skips the queued ones rather
    // than erroring, same as clicking Push already tolerates a mixed
    // roster.
    const bulkSetSyncEnabled = async (enabled) => {
        const plIds = state.resolvedRows
            .filter(r => state.selected.has(r.row_id) && r.status === 'active' && r.platform_listing_id)
            .map(r => r.platform_listing_id);
        if (!plIds.length) {
            window.alert('None of the selected rows are active — sync only applies to active (live) rows.');
            return;
        }
        const { error } = await supabase.from('platform_listings')
            .update({ sync_enabled: enabled })
            .in('id', plIds);
        if (error) {
            window.alert(`Failed to ${enabled ? 'enable' : 'disable'} sync: ${error.message}`);
            return;
        }
        state.selected = new Set();
        await loadListing(container);
    };

    body.querySelector('#lp-bulk-sync-on-btn').addEventListener('click', () => bulkSetSyncEnabled(true));
    body.querySelector('#lp-bulk-sync-off-btn').addEventListener('click', () => bulkSetSyncEnabled(false));

    // Same permanent-delete semantics as the single-row trashcan
    // (deleteRosterRow) — never offered for 'active' rows there either,
    // so a mixed selection just skips them (same tolerance
    // bulkSetSyncEnabled already uses) rather than erroring the whole
    // batch. Typical use: clear out a batch of queued cards to re-add
    // via "+ Batch add cards" after changing set/template config.
    body.querySelector('#lp-bulk-delete-btn').addEventListener('click', async () => {
        const removable = state.resolvedRows.filter(r =>
            state.selected.has(r.row_id) && (r.status === 'queued' || r.status === 'sold_out_retained'));
        const skippedActive = state.selected.size - removable.length;
        if (!removable.length) {
            window.alert('None of the selected rows can be removed — Remove selected only applies to queued/sold-out rows, not active (live) ones.');
            return;
        }
        const note = skippedActive > 0 ? ` (${skippedActive} active row(s) in your selection will be skipped)` : '';
        if (!window.confirm(`Permanently remove ${removable.length} card(s) from the roster?${note} This cannot be undone — `
            + `you'd need to re-add them via "Add card to listing" or "Batch add cards." Continue?`)) return;

        const { error } = await supabase.from('listing_card_assignments')
            .delete().in('id', removable.map(r => r.row_id));
        if (error) { window.alert(`Failed to remove selected: ${error.message}`); return; }
        state.selected = new Set();
        await loadListing(container);
    });

    body.querySelector('#lp-new-group-btn').addEventListener('click', () => openNewGroupModal(container, body));

    body.querySelector('#lp-toggle-changed-btn').addEventListener('click', () => {
        state.rowFilters.onlyChanged = !state.rowFilters.onlyChanged;
        renderBody(container);
    });
    body.querySelector('#lp-toggle-market-changed-btn').addEventListener('click', () => {
        state.rowFilters.onlyMarketChanged = !state.rowFilters.onlyMarketChanged;
        renderBody(container);
    });

    body.querySelectorAll('.lp-edit-tiers-btn').forEach(btn => {
        btn.addEventListener('click', () => openEditTiersModal(container, body, btn.dataset.profileId));
    });

    body.querySelectorAll('.lp-rename-group-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            const group = state.groups.find(g => g.id === btn.dataset.groupId);
            const name = window.prompt('Rename group:', group?.name || '');
            if (!name || !name.trim()) return;
            const { error } = await supabase.from('listing_card_groups').update({ name: name.trim() }).eq('id', btn.dataset.groupId);
            if (error) { window.alert(`Failed to rename: ${error.message}`); return; }
            await loadListing(container);
        });
    });

    body.querySelectorAll('.lp-delete-group-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
            if (!window.confirm('Delete this group? Cards in it become ungrouped, not deleted.')) return;
            const { error } = await supabase.from('listing_card_groups').delete().eq('id', btn.dataset.groupId);
            if (error) { window.alert(`Failed to delete: ${error.message}`); return; }
            await loadListing(container);
        });
    });

    body.querySelectorAll('.lp-group-profile-picker').forEach(sel => {
        sel.addEventListener('change', async () => {
            if (sel.value === '__new__') {
                openNewProfileModal(container, body, sel.dataset.groupId);
                return;
            }
            const { error } = await supabase.from('listing_card_groups')
                .update({ profile_id: sel.value || null }).eq('id', sel.dataset.groupId);
            if (error) { window.alert(`Failed to assign profile: ${error.message}`); return; }
            await loadListing(container);
        });
    });

    // Custom eBay variation name — see saveCustomName().
    body.querySelectorAll('.lp-custom-name-input').forEach(input => {
        input.addEventListener('change', async () => {
            await saveCustomName(container, input.dataset.rowId, input.value.trim());
        });
    });

    // "Fill" icon (actionsHTML) — pulls the same auto-generated eBay name
    // shown as the input's placeholder/title into the input itself (and
    // saves it as custom_name) so it's a starting point the user can then
    // hand-correct, instead of a preview they'd have to retype from scratch.
    body.querySelectorAll('.lp-fill-name-btn').forEach(btn => {
        btn.addEventListener('click', () => fillGeneratedName(container, btn.dataset.rowId));
    });

    // Market price edit — writes the REAL market price (migration 011),
    // not a scoped-to-this-page override. market_prices is keyed by
    // (variant_id, condition); every existing row in the table uses
    // condition='Near Mint' (confirmed live, no exceptions), so that's
    // the row this updates — the exact same one v_inventory (Inventory
    // tab) and every other market_prices consumer already reads. Editing
    // it here changes what shows up there too. Clearing the input
    // deletes the row entirely (no price data at all, same as any other
    // never-priced card) rather than reverting to some separate
    // "automatic" value — there isn't a separate one anymore.
    body.querySelectorAll('.lp-market-price-input').forEach(input => {
        input.addEventListener('change', async () => {
            const variantId = input.dataset.variantId;
            const rowId = input.dataset.rowId;
            const raw = input.value.trim();
            if (raw === '') {
                const { error } = await supabase.from('market_prices').delete()
                    .eq('variant_id', variantId).eq('condition', 'Near Mint');
                if (error) { window.alert(`Failed to clear market price: ${error.message}`); return; }
            } else {
                const { error } = await supabase.from('market_prices').upsert({
                    variant_id: variantId, condition: 'Near Mint', market_price: parseFloat(raw),
                    source: 'manual', updated_at: new Date().toISOString(),
                }, { onConflict: 'variant_id,condition' });
                if (error) { window.alert(`Failed to save market price: ${error.message}`); return; }
            }
            await refreshRowDerivedCells(container, rowId);
        });
    });

    // Pins (manual_price/low_stock_qty/quantity_limit) live on
    // listing_card_assignments (docs/plans/listing-pricing-system.md
    // migration 010) — the roster row, which exists for a card regardless
    // of status, unlike platform_listings which only exists once live.
    // Editable for queued rows too, so a pin set before going live carries
    // straight through once it does (same row id, no copying needed).
    body.querySelectorAll('.lp-pin-input').forEach(input => {
        input.addEventListener('change', async () => {
            const rowId = input.dataset.rowId;
            const raw = input.value.trim();
            const manualPrice = raw === '' ? null : parseFloat(raw);
            const { error } = await supabase.from('listing_card_assignments').update({ manual_price: manualPrice }).eq('id', rowId);
            if (error) { window.alert(`Failed to save pin: ${error.message}`); return; }
            await refreshRowDerivedCells(container, rowId);
        });
    });

    // Floor (floor_price): the price never drops below this, but the market/tier
    // price can go higher. A manual pin still wins over a floor.
    body.querySelectorAll('.lp-floor-input').forEach(input => {
        input.addEventListener('change', async () => {
            const rowId = input.dataset.rowId;
            const raw = input.value.trim();
            const floorPrice = raw === '' ? null : parseFloat(raw);
            if (floorPrice !== null && !(floorPrice > 0)) { window.alert('Floor price must be more than 0.'); return; }
            const { error } = await supabase.from('listing_card_assignments').update({ floor_price: floorPrice }).eq('id', rowId);
            if (error) { window.alert(`Failed to save floor price: ${error.message}`); return; }
            await refreshRowDerivedCells(container, rowId);
        });
    });

    body.querySelectorAll('.lp-low-stock-input').forEach(input => {
        input.addEventListener('change', async () => {
            const rowId = input.dataset.rowId;
            const raw = input.value.trim();
            const lowStockQty = raw === '' ? null : parseInt(raw, 10);
            const { error } = await supabase.from('listing_card_assignments').update({ low_stock_qty: lowStockQty }).eq('id', rowId);
            if (error) { window.alert(`Failed to save low-stock qty: ${error.message}`); return; }
            await refreshRowDerivedCells(container, rowId);
        });
    });

    body.querySelectorAll('.lp-qty-limit-input').forEach(input => {
        input.addEventListener('change', async () => {
            const rowId = input.dataset.rowId;
            const raw = input.value.trim();
            const quantityLimit = raw === '' ? null : parseInt(raw, 10);
            const { error } = await supabase.from('listing_card_assignments').update({ quantity_limit: quantityLimit }).eq('id', rowId);
            if (error) { window.alert(`Failed to save qty limit pin: ${error.message}`); return; }
            await refreshRowDerivedCells(container, rowId);
        });
    });

    const importBtn = body.querySelector('#lp-import-existing-btn');
    if (importBtn) importBtn.addEventListener('click', () => importExisting(container));

    body.querySelector('#lp-add-card-btn').addEventListener('click', () => openAddCardModal(container, body));
    body.querySelector('#lp-batch-add-btn').addEventListener('click', () => openBatchAddModal(container, body));

    // Not rendered at all for a draft template (no listing_id yet) — see
    // wireDraftControls() for the "Create listing" equivalent.
    const pushBtn = body.querySelector('#lp-push-btn');
    const pushDryBtn = body.querySelector('#lp-push-dryrun-btn');
    if (pushBtn) pushBtn.addEventListener('click', () => doPush(container, false));
    if (pushDryBtn) pushDryBtn.addEventListener('click', () => doPush(container, true));

    const pullLiveListingBtn = body.querySelector('#lp-pull-live-listing-btn');
    if (pullLiveListingBtn) pullLiveListingBtn.addEventListener('click', () => doPullLiveListing(container));

    body.querySelectorAll('.lp-push-card-btn').forEach(btn => {
        btn.addEventListener('click', () => pushCardLive(container, btn));
    });

    body.querySelectorAll('.lp-remove-card-btn').forEach(btn => {
        btn.addEventListener('click', () => removeCardLive(container, btn));
    });

    body.querySelectorAll('.lp-delete-roster-btn').forEach(btn => {
        btn.addEventListener('click', () => deleteRosterRow(container, btn));
    });

    body.querySelectorAll('.lp-fix-card-btn').forEach(btn => {
        btn.addEventListener('click', () => openAddCardModal(container, body, {
            rowId: btn.dataset.rowId,
            currentLabel: btn.dataset.currentLabel,
        }));
    });

    body.querySelectorAll('.lp-thumb-upload').forEach(el => {
        el.addEventListener('click', () => openStagePictureModal(container, body, el.dataset.rowId));
    });

    body.querySelectorAll('.lp-balance-qty-link').forEach(el => {
        el.addEventListener('click', (e) => {
            e.preventDefault();
            openBalanceQtyModal(container, body, el.dataset.variantId, el.dataset.cardLabel, el.dataset.rowId);
        });
    });

    body.querySelectorAll('.lp-balance-group-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const group = state.groups.find(g => g.id === btn.dataset.groupId);
            openGroupBalanceQtyModal(container, body, btn.dataset.groupId, group?.name || '(group)');
        });
    });
}

// ----------------------------------------------------------------
// Import existing platform_listings rows into the roster
// ----------------------------------------------------------------

async function importExisting(container) {
    const { data: existing, error: fetchErr } = await supabase
        .from('platform_listings')
        .select('id, variant_id')
        .eq('platform', state.platform).eq('listing_id', state.listingId).neq('status', 'delisted');
    if (fetchErr) {
        window.alert(`Failed to fetch existing listings: ${fetchErr.message}`);
        return;
    }

    const { data: existingRoster } = await supabase
        .from('listing_card_assignments')
        .select('platform_listing_id')
        .eq('template_id', state.template.id);
    const already = new Set((existingRoster || []).map(r => r.platform_listing_id));

    const toImport = (existing || []).filter(r => !already.has(r.id));
    if (!toImport.length) {
        window.alert('Nothing new to import.');
        return;
    }
    if (!window.confirm(`Import ${toImport.length} existing card(s) into the roster as 'active'?`)) return;

    const rows = toImport.map((r, i) => ({
        template_id: state.template.id,
        platform_listing_id: r.id,
        variant_id: r.variant_id,
        priority_rank: i,
        status: 'active',
    }));
    const { error } = await supabase.from('listing_card_assignments').insert(rows);
    if (error) {
        window.alert(`Import failed: ${error.message}`);
        return;
    }
    await loadListing(container);
}

// ----------------------------------------------------------------
// New group — group NAMES are reusable/consistent across listings (a
// custom dropdown, expanded on focus, suggests every name used anywhere),
// but each pick always creates a separate row scoped to THIS template,
// with its own profile assignment. This intentionally does NOT share
// pricing across listings — see the conversation in the plan doc for why.
//
// Uses a hand-rolled dropdown instead of a native <datalist>: datalists
// only reliably show suggestions once you start typing in most browsers,
// and Fei specifically wants the full list on focus.
// ----------------------------------------------------------------

async function openNewGroupModal(container, body) {
    const { data } = await supabase.from('listing_card_groups').select('name');
    const names = [...new Set((data || []).map(r => r.name))].sort();

    const root = body.querySelector('#lp-modal-root');
    root.innerHTML = `
        <div style="position:fixed; inset:0; background:rgba(0,0,0,0.5); display:flex; align-items:center; justify-content:center; z-index:100;">
            <div style="background:var(--bg-secondary); border:1px solid var(--border); border-radius:8px; padding:20px; width:400px; max-width:90vw;">
                <h3 style="margin:0 0 12px;">New group</h3>
                <p style="color:var(--text-secondary); font-size:12px; margin:0 0 10px;">
                    Type a new name or pick a name you've used on another listing to stay consistent —
                    this always creates a separate group scoped to this listing, with its own profile.
                </p>
                <div style="position:relative;">
                    <input type="text" id="lp-new-group-name" placeholder="e.g. Bulk Holos" autocomplete="off" style="width:100%;" />
                    <div id="lp-group-name-dropdown" style="display:none; position:absolute; top:100%; left:0; right:0;
                         background:var(--bg-tertiary); border:1px solid var(--border); border-radius:4px;
                         max-height:180px; overflow-y:auto; z-index:10;"></div>
                </div>
                <div id="lp-new-group-error" style="color:var(--danger); font-size:12px; margin-top:8px;"></div>
                <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:16px;">
                    <button type="button" class="btn" id="lp-new-group-cancel">Cancel</button>
                    <button type="button" class="btn btn-primary" id="lp-new-group-create">Create</button>
                </div>
            </div>
        </div>
    `;

    const input = root.querySelector('#lp-new-group-name');
    const dropdown = root.querySelector('#lp-group-name-dropdown');

    function showSuggestions(filterText) {
        const filtered = filterText
            ? names.filter(n => n.toLowerCase().includes(filterText.toLowerCase()))
            : names;
        if (!filtered.length) { dropdown.style.display = 'none'; return; }
        dropdown.innerHTML = filtered.map(n => `
            <div class="lp-group-suggestion" data-name="${escapeHtml(n)}"
                 style="padding:6px 10px; cursor:pointer; font-size:13px;">${escapeHtml(n)}</div>
        `).join('');
        dropdown.style.display = 'block';
        dropdown.querySelectorAll('.lp-group-suggestion').forEach(el => {
            // mousedown (not click) fires before the input's blur, so the
            // selection registers before we hide the dropdown on blur.
            el.addEventListener('mousedown', (e) => {
                e.preventDefault();
                input.value = el.dataset.name;
                dropdown.style.display = 'none';
            });
        });
    }

    input.addEventListener('focus', () => showSuggestions(input.value));
    input.addEventListener('input', () => showSuggestions(input.value));
    input.addEventListener('blur', () => setTimeout(() => { dropdown.style.display = 'none'; }, 150));

    root.querySelector('#lp-new-group-cancel').addEventListener('click', () => { root.innerHTML = ''; });
    root.querySelector('#lp-new-group-create').addEventListener('click', async () => {
        const name = input.value.trim();
        const errBox = root.querySelector('#lp-new-group-error');
        if (!name) { errBox.textContent = 'Enter a name.'; return; }

        const { error } = await supabase.from('listing_card_groups').insert({
            template_id: state.template.id, name,
        });
        if (error) {
            errBox.textContent = error.code === '23505' ? `A group named "${name}" already exists on this listing.` : error.message;
            return;
        }
        root.innerHTML = '';
        await loadListing(container);
    });
}

// ----------------------------------------------------------------
// New profile — quick inline creation so you don't have to leave the
// page to set up pricing for a new group. Includes at least one tier
// (a profile with none would silently fall through to the platform
// default formula, which is technically safe but a confusing result
// right after creating and assigning it).
// ----------------------------------------------------------------

function openNewProfileModal(container, body, groupId) {
    const root = body.querySelector('#lp-modal-root');
    let tierCount = 1;

    const tierRowHTML = (i) => `
        <div class="lp-new-profile-tier-row" data-i="${i}" style="border:1px solid var(--border); border-radius:6px; padding:8px; margin-bottom:6px;">
            <div style="display:flex; gap:8px; align-items:flex-end;">
                <label style="font-size:11px; color:var(--text-secondary); flex:1;">Min market ($)
                    <input type="number" step="0.01" class="lp-tier-min" value="0.00" style="width:100%; margin-top:2px;" />
                </label>
                <label style="font-size:11px; color:var(--text-secondary); flex:1;">Max market ($, blank=open-ended)
                    <input type="number" step="0.01" class="lp-tier-max" style="width:100%; margin-top:2px;" />
                </label>
                <label style="font-size:11px; color:var(--text-secondary); flex:1;">Pricing
                    <select class="lp-tier-mode" style="width:100%; margin-top:2px;">
                        <option value="flat">Flat price</option>
                        <option value="formula">Formula</option>
                    </select>
                </label>
            </div>
            <div class="lp-tier-flat-fields" style="display:flex; gap:8px; align-items:flex-end; margin-top:6px;">
                <label style="font-size:11px; color:var(--text-secondary); flex:1;">List price ($)
                    <input type="number" step="0.01" class="lp-tier-price" style="width:100%; margin-top:2px;" />
                </label>
            </div>
            <div class="lp-tier-formula-fields" style="display:none; gap:8px; align-items:flex-end; margin-top:6px;">
                <label style="font-size:11px; color:var(--text-secondary); flex:1;">Multiplier (× market)
                    <input type="number" step="0.01" class="lp-tier-multiplier" style="width:100%; margin-top:2px;" />
                </label>
                <label style="font-size:11px; color:var(--text-secondary); flex:1;">Plus ($)
                    <input type="number" step="0.01" class="lp-tier-plus" style="width:100%; margin-top:2px;" />
                </label>
            </div>
        </div>
    `;

    root.innerHTML = `
        <div style="position:fixed; inset:0; background:rgba(0,0,0,0.5); display:flex; align-items:center; justify-content:center; z-index:100;">
            <div style="background:var(--bg-secondary); border:1px solid var(--border); border-radius:8px; padding:20px; width:460px; max-width:90vw; max-height:85vh; overflow-y:auto;">
                <h3 style="margin:0 0 12px;">New pricing profile</h3>
                <label style="font-size:12px; color:var(--text-secondary); display:block; margin-bottom:10px;">Name
                    <input type="text" id="lp-new-profile-name" placeholder="e.g. double_rare_common" style="width:100%; margin-top:4px;" />
                </label>
                <label style="font-size:12px; color:var(--text-secondary); display:block; margin-bottom:10px;">Default low-stock qty (optional)
                    <input type="number" id="lp-new-profile-lowstock" style="width:100%; margin-top:4px;" />
                </label>
                <label style="font-size:12px; color:var(--text-secondary); display:block; margin-bottom:10px;">Default quantity limit (optional)
                    <input type="number" id="lp-new-profile-qty-limit" placeholder="falls back to the listing's default, then 24" style="width:100%; margin-top:4px;" />
                </label>
                <div style="font-size:11px; text-transform:uppercase; letter-spacing:0.03em; color:var(--text-secondary); margin:12px 0 6px;">
                    Tiers (min inclusive, max exclusive)
                </div>
                <div id="lp-new-profile-tiers">${tierRowHTML(0)}</div>
                <button type="button" class="btn" id="lp-add-tier-row-btn" style="font-size:12px; margin-top:6px;">+ Add tier</button>
                <div id="lp-new-profile-error" style="color:var(--danger); font-size:12px; margin-top:10px;"></div>
                <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:16px;">
                    <button type="button" class="btn" id="lp-new-profile-cancel">Cancel</button>
                    <button type="button" class="btn btn-primary" id="lp-new-profile-create">Create & assign</button>
                </div>
            </div>
        </div>
    `;

    root.querySelector('#lp-add-tier-row-btn').addEventListener('click', () => {
        root.querySelector('#lp-new-profile-tiers').insertAdjacentHTML('beforeend', tierRowHTML(tierCount++));
    });

    // Delegated listener so it keeps working for rows added later via + Add tier.
    root.querySelector('#lp-new-profile-tiers').addEventListener('change', (e) => {
        if (!e.target.classList.contains('lp-tier-mode')) return;
        const rowEl = e.target.closest('.lp-new-profile-tier-row');
        const isFormula = e.target.value === 'formula';
        rowEl.querySelector('.lp-tier-flat-fields').style.display = isFormula ? 'none' : 'flex';
        rowEl.querySelector('.lp-tier-formula-fields').style.display = isFormula ? 'flex' : 'none';
    });

    root.querySelector('#lp-new-profile-cancel').addEventListener('click', async () => {
        root.innerHTML = '';
        // The <select> was left on "__new__" — reload to reset it to whatever's actually assigned.
        await loadListing(container);
    });

    root.querySelector('#lp-new-profile-create').addEventListener('click', async () => {
        const errBox = root.querySelector('#lp-new-profile-error');
        errBox.textContent = '';
        const name = root.querySelector('#lp-new-profile-name').value.trim();
        if (!name) { errBox.textContent = 'Enter a name.'; return; }

        const tierRows = [...root.querySelectorAll('.lp-new-profile-tier-row')].map(rowEl => {
            const isFormula = rowEl.querySelector('.lp-tier-mode').value === 'formula';
            const multiplierRaw = rowEl.querySelector('.lp-tier-multiplier').value;
            const plusRaw = rowEl.querySelector('.lp-tier-plus').value;
            return {
                min_market: parseFloat(rowEl.querySelector('.lp-tier-min').value),
                max_market: rowEl.querySelector('.lp-tier-max').value ? parseFloat(rowEl.querySelector('.lp-tier-max').value) : null,
                list_price: isFormula ? null : parseFloat(rowEl.querySelector('.lp-tier-price').value),
                multiplier: isFormula && multiplierRaw ? parseFloat(multiplierRaw) : null,
                plus: isFormula && plusRaw ? parseFloat(plusRaw) : null,
            };
        }).filter(t => !isNaN(t.min_market) && (t.list_price != null ? !isNaN(t.list_price) : t.multiplier != null));

        if (!tierRows.length) { errBox.textContent = 'Add at least one complete tier (min market + a list price or multiplier).'; return; }

        // Generate the id client-side (standard crypto.randomUUID()) rather
        // than relying on reading it back after insert — keeps this to the
        // plain insert-with-no-return-value pattern used everywhere else in
        // this codebase instead of an unproven .select().single() chain.
        const profileId = crypto.randomUUID();
        const lowStockRaw = root.querySelector('#lp-new-profile-lowstock').value;
        const qtyLimitRaw = root.querySelector('#lp-new-profile-qty-limit').value;
        const { error: profileErr } = await supabase.from('pricing_profiles').insert({
            id: profileId,
            name,
            default_low_stock_qty: lowStockRaw ? parseInt(lowStockRaw, 10) : null,
            default_quantity_limit: qtyLimitRaw ? parseInt(qtyLimitRaw, 10) : null,
        });
        if (profileErr) {
            errBox.textContent = profileErr.code === '23505' ? `A profile named "${name}" already exists.` : profileErr.message;
            return;
        }

        const { error: tiersErr } = await supabase.from('pricing_profile_tiers')
            .insert(tierRows.map(t => ({ ...t, profile_id: profileId })));
        if (tiersErr) {
            errBox.textContent = tiersErr.message;
            return;
        }

        const { error: assignErr } = await supabase.from('listing_card_groups')
            .update({ profile_id: profileId }).eq('id', groupId);
        if (assignErr) {
            errBox.textContent = `Profile created, but failed to assign it: ${assignErr.message}`;
            return;
        }

        root.innerHTML = '';
        await loadListing(container);
    });
}

// ----------------------------------------------------------------
// Edit tiers — inline tier editing for a group's assigned profile, so you
// don't have to leave the Listing pricing page to fix a price. Mirrors
// configuration.js's per-profile Tiers modal (including the flat/formula
// toggle from migration 007), but stands alone here rather than importing
// it — same duplication convention already used for openNewProfileModal
// vs. Configuration's "New pricing profile" modal in this codebase.
// ----------------------------------------------------------------

function tierPriceLabel(t) {
    if (t.list_price != null) return formatPrice(t.list_price);
    const plusPart = t.plus ? ` + ${formatPrice(t.plus)}` : '';
    return `market × ${t.multiplier}${plusPart}`;
}

// Mirrors configuration.js's ROUNDING_OPTIONS — same duplication
// convention already used for openNewProfileModal vs. Configuration's
// "New pricing profile" modal. Keep the two in sync if a mode is added.
const LP_ROUNDING_OPTIONS = [
    ['none', 'None — use the exact formula result'],
    ['up_99', 'Round up to the nearest $.99'],
];

// Ensures every tier's max_market is exactly the next tier's min_market
// (or null for the highest tier), after any add/edit/delete -- since the
// form only ever collects "From" (min_market) now, this is what keeps
// the two columns from drifting apart the way the 54-gap bug happened
// (found 2026-09-12: tiers hand-entered with e.g. max=$0.15 next to
// min=$0.16, leaving the exact value $0.15 matching no tier at all).
// Safe to call after any write: only ever shrinks a boundary to meet an
// existing neighbor exactly, never creates a new overlap, so it can't
// trip check_pricing_tier_no_overlap.
async function recomputeTierBoundaries(profileId) {
    const { data: tiers, error } = await supabase
        .from('pricing_profile_tiers')
        .select('id, min_market, max_market')
        .eq('profile_id', profileId)
        .order('min_market');
    if (error || !tiers) return;

    for (let i = 0; i < tiers.length; i++) {
        const correctMax = i < tiers.length - 1 ? tiers[i + 1].min_market : null;
        if (tiers[i].max_market !== correctMax) {
            await supabase.from('pricing_profile_tiers').update({ max_market: correctMax }).eq('id', tiers[i].id);
        }
    }
}

async function openEditTiersModal(container, body, profileId, editingTierId = null) {
    const root = body.querySelector('#lp-modal-root');
    const [{ data: profile }, { data: tiers }] = await Promise.all([
        supabase.from('pricing_profiles').select('*').eq('id', profileId).single(),
        supabase.from('pricing_profile_tiers').select('*').eq('profile_id', profileId).order('min_market'),
    ]);
    if (!profile) { root.innerHTML = ''; return; }

    const editingTier = editingTierId ? (tiers || []).find(t => t.id === editingTierId) : (editingTierId === 'new' ? {} : null);
    const isFormOpen = editingTierId !== null;
    const tierMode = editingTier && editingTier.list_price == null && editingTier.multiplier != null ? 'formula' : 'flat';

    root.innerHTML = `
        <div style="position:fixed; inset:0; background:rgba(0,0,0,0.5); display:flex; align-items:center; justify-content:center; z-index:100;">
            <div style="background:var(--bg-secondary); border:1px solid var(--border); border-radius:8px; padding:20px; width:460px; max-width:90vw; max-height:85vh; overflow-y:auto;">
                <h3 style="margin:0 0 4px;">Tiers — ${escapeHtml(profile.name)}</h3>
                <p style="color:var(--text-secondary); font-size:12px; margin:0 0 12px;">
                    Each tier applies from its own price until the next tier's "From" begins. The highest tier is open-ended automatically.
                </p>

                <details id="lp-profile-settings" style="border:1px solid var(--border); border-radius:6px; padding:8px 10px; margin-bottom:14px;">
                    <summary style="font-size:12px; color:var(--text-secondary); cursor:pointer;">Profile settings — quantity limit, low stock, rounding</summary>
                    <div style="display:flex; flex-direction:column; gap:10px; margin-top:10px;">
                        <div style="display:flex; gap:10px;">
                            <label style="font-size:12px; color:var(--text-secondary); flex:1;">Default quantity limit
                                <input type="number" id="lp-profile-qty-limit" value="${profile.default_quantity_limit ?? ''}"
                                       placeholder="falls back to the listing's default, then 24" style="width:100%; margin-top:4px;" />
                            </label>
                            <label style="font-size:12px; color:var(--text-secondary); flex:1;">Default low-stock qty
                                <input type="number" id="lp-profile-low-stock" value="${profile.default_low_stock_qty ?? ''}"
                                       placeholder="holds back this many units" style="width:100%; margin-top:4px;" />
                            </label>
                        </div>
                        <fieldset style="border:1px solid var(--border); border-radius:6px; padding:8px 10px; margin:0;">
                            <legend style="font-size:12px; color:var(--text-secondary); padding:0 4px;">Formula-tier rounding</legend>
                            ${LP_ROUNDING_OPTIONS.map(([val, label]) => `
                                <label style="display:flex; align-items:center; gap:6px; font-size:13px; padding:2px 0; cursor:pointer; color:var(--text);">
                                    <input type="radio" name="lp-round-to" value="${val}" ${(profile.round_to || 'up_99') === val ? 'checked' : ''} />
                                    ${label}
                                </label>
                            `).join('')}
                        </fieldset>
                        <div style="display:flex; gap:8px; align-items:center;">
                            <button type="button" class="btn btn-primary" id="lp-save-profile-settings" style="font-size:12px;">Save profile settings</button>
                            <span id="lp-profile-settings-msg" style="font-size:12px;"></span>
                        </div>
                    </div>
                </details>
                ${(tiers || []).length ? `
                    <table style="margin-bottom:12px;">
                        <thead><tr><th>From</th><th>Price</th><th style="width:110px;"></th></tr></thead>
                        <tbody>
                            ${tiers.map(t => `
                                <tr>
                                    <td>${formatPrice(t.min_market)}</td>
                                    <td>${tierPriceLabel(t)}</td>
                                    <td>
                                        <button type="button" class="btn lp-edit-tier-row-btn" data-id="${t.id}" style="padding:2px 8px; font-size:12px;">Edit</button>
                                        <button type="button" class="btn lp-delete-tier-row-btn" data-id="${t.id}" style="padding:2px 8px; font-size:12px; color:var(--danger);">×</button>
                                    </td>
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                ` : `<p style="color:var(--text-secondary); font-size:13px;">No tiers yet.</p>`}

                ${isFormOpen ? `
                    <form id="lp-tier-form" style="border-top:1px solid var(--border); padding-top:12px; display:flex; flex-direction:column; gap:10px;">
                        <label style="font-size:12px; color:var(--text-secondary);">From ($) — applies until the next tier's "From" begins
                            <input type="number" step="0.01" name="min_market" value="${editingTier?.min_market ?? '0.00'}" style="width:100%; margin-top:4px;" />
                        </label>
                        <label style="font-size:12px; color:var(--text-secondary);">Pricing
                            <select id="lp-tier-pricing-mode" name="pricing_mode" style="width:100%; margin-top:4px;">
                                <option value="flat" ${tierMode === 'flat' ? 'selected' : ''}>Flat price</option>
                                <option value="formula" ${tierMode === 'formula' ? 'selected' : ''}>Formula (market × multiplier + plus)</option>
                            </select>
                        </label>
                        <div id="lp-tier-flat-fields" style="${tierMode === 'flat' ? '' : 'display:none;'}">
                            <label style="font-size:12px; color:var(--text-secondary); display:block;">List price ($)
                                <input type="number" step="0.01" name="list_price" value="${editingTier?.list_price ?? ''}" style="width:100%; margin-top:4px;" />
                            </label>
                        </div>
                        <div id="lp-tier-formula-fields" style="display:flex; gap:10px; ${tierMode === 'formula' ? '' : 'display:none;'}">
                            <label style="font-size:12px; color:var(--text-secondary); flex:1;">Multiplier
                                <input type="number" step="0.01" name="multiplier" value="${editingTier?.multiplier ?? ''}" style="width:100%; margin-top:4px;" />
                            </label>
                            <label style="font-size:12px; color:var(--text-secondary); flex:1;">Plus ($)
                                <input type="number" step="0.01" name="plus" value="${editingTier?.plus ?? ''}" style="width:100%; margin-top:4px;" />
                            </label>
                        </div>
                        <div id="lp-tier-form-error" style="color:var(--danger); font-size:12px;"></div>
                        <div style="display:flex; gap:8px;">
                            <button type="submit" class="btn btn-primary">${editingTierId === 'new' ? 'Add tier' : 'Save tier'}</button>
                            <button type="button" class="btn" id="lp-tier-form-cancel">Cancel</button>
                        </div>
                    </form>
                ` : `<button type="button" class="btn btn-primary" id="lp-add-tier-btn">+ Add tier</button>`}

                <div style="display:flex; justify-content:flex-end; margin-top:16px;">
                    <button type="button" class="btn" id="lp-tiers-modal-close">Close</button>
                </div>
            </div>
        </div>
    `;

    root.querySelector('#lp-tiers-modal-close').addEventListener('click', async () => {
        root.innerHTML = '';
        await loadListing(container);
    });

    // Profile-level settings save — independent of the tier form below, so
    // it stays available whether or not a tier is being edited.
    root.querySelector('#lp-save-profile-settings').addEventListener('click', async () => {
        const msgEl = root.querySelector('#lp-profile-settings-msg');
        const qtyRaw = root.querySelector('#lp-profile-qty-limit').value;
        const lowRaw = root.querySelector('#lp-profile-low-stock').value;
        const { error } = await supabase.from('pricing_profiles').update({
            default_quantity_limit: qtyRaw ? parseInt(qtyRaw, 10) : null,
            default_low_stock_qty: lowRaw ? parseInt(lowRaw, 10) : null,
            round_to: root.querySelector('input[name="lp-round-to"]:checked')?.value || 'up_99',
        }).eq('id', profileId);
        msgEl.style.color = error ? 'var(--danger)' : 'var(--success)';
        msgEl.textContent = error ? `Failed: ${error.message}` : 'Saved.';
    });

    if (!isFormOpen) {
        root.querySelector('#lp-add-tier-btn').addEventListener('click', () => openEditTiersModal(container, body, profileId, 'new'));
        root.querySelectorAll('.lp-edit-tier-row-btn').forEach(btn => {
            btn.addEventListener('click', () => openEditTiersModal(container, body, profileId, btn.dataset.id));
        });
        root.querySelectorAll('.lp-delete-tier-row-btn').forEach(btn => {
            btn.addEventListener('click', async () => {
                if (!window.confirm('Delete this tier?')) return;
                const { error } = await supabase.from('pricing_profile_tiers').delete().eq('id', btn.dataset.id);
                if (error) { window.alert(`Failed to delete: ${error.message}`); return; }
                await recomputeTierBoundaries(profileId);
                await openEditTiersModal(container, body, profileId);
            });
        });
        return;
    }

    root.querySelector('#lp-tier-pricing-mode').addEventListener('change', (e) => {
        const isFormula = e.target.value === 'formula';
        root.querySelector('#lp-tier-flat-fields').style.display = isFormula ? 'none' : '';
        root.querySelector('#lp-tier-formula-fields').style.display = isFormula ? 'flex' : 'none';
    });

    root.querySelector('#lp-tier-form-cancel').addEventListener('click', () => openEditTiersModal(container, body, profileId));
    root.querySelector('#lp-tier-form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const errBox = root.querySelector('#lp-tier-form-error');
        errBox.textContent = '';
        const fd = new FormData(e.target);
        const mode = fd.get('pricing_mode');
        if (mode === 'flat' && !fd.get('list_price')) {
            errBox.textContent = 'List price is required for a flat tier.';
            return;
        }
        if (mode === 'formula' && !fd.get('multiplier')) {
            errBox.textContent = 'Multiplier is required for a formula tier.';
            return;
        }
        const newMin = parseFloat(fd.get('min_market'));

        // The form only collects "From" now -- derive this tier's max_market
        // (the next sibling's "From", or open-ended) instead of asking for it.
        // The immediate predecessor also needs shrinking to meet this tier's
        // new start BEFORE this row is written, or the no-overlap trigger
        // rejects the write (a transient overlap against the predecessor's
        // still-too-wide old range) -- see recomputeTierBoundaries() below,
        // same reasoning.
        const siblings = (tiers || []).filter(t => t.id !== editingTierId);
        const next = siblings.filter(t => t.min_market > newMin).sort((a, b) => a.min_market - b.min_market)[0];
        const prev = siblings.filter(t => t.min_market < newMin).sort((a, b) => b.min_market - a.min_market)[0];
        const newMax = next ? next.min_market : null;

        const payload = {
            profile_id: profileId,
            min_market: newMin,
            max_market: newMax,
            list_price: mode === 'flat' ? parseFloat(fd.get('list_price')) : null,
            multiplier: mode === 'formula' ? parseFloat(fd.get('multiplier')) : null,
            plus: mode === 'formula' && fd.get('plus') ? parseFloat(fd.get('plus')) : null,
        };
        const saveTier = async () => {
            const { error } = editingTierId === 'new'
                ? await supabase.from('pricing_profile_tiers').insert(payload)
                : await supabase.from('pricing_profile_tiers').update(payload).eq('id', editingTierId);
            if (error) {
                // The non-overlap trigger raises a plain RAISE EXCEPTION message — surface it directly.
                errBox.textContent = error.message || 'Failed to save tier.';
                return false;
            }
            return true;
        };
        const adjustPrev = async () => {
            if (!prev || prev.max_market === newMin) return true;
            const { error: prevErr } = await supabase.from('pricing_profile_tiers').update({ max_market: newMin }).eq('id', prev.id);
            if (prevErr) {
                errBox.textContent = `Failed to adjust the tier below: ${prevErr.message}`;
                return false;
            }
            return true;
        };

        // Moving this tier's start UP means the predecessor must grow into
        // the freed range, so this row has to move first; every other case
        // (new tier, moving down) needs the predecessor shrunk first.
        const oldMin = (tiers || []).find(t => t.id === editingTierId)?.min_market;
        const movingUp = editingTierId !== 'new' && oldMin != null && newMin > oldMin;
        if (movingUp) {
            if (!(await saveTier()) || !(await adjustPrev())) return;
        } else {
            if (!(await adjustPrev()) || !(await saveTier())) return;
        }
        await recomputeTierBoundaries(profileId);
        await openEditTiersModal(container, body, profileId);
    });
}

// ----------------------------------------------------------------
// Advanced card search — generic multi-axis filter (era/set/name/
// evolution-line/related-Pokémon/rarity/variant axes), backed by the
// search_roster_candidates() RPC (Card-Board-MasterMind migration 032).
// Built as its own self-contained function group rather than logic
// hard-wired into openBatchAddModal() below — Fei wants this reusable as
// a general "advanced search" for future callers, not a one-off. Element
// ids are namespaced `acs-` (not `lp-`) for the same reason.
// ----------------------------------------------------------------

// Must match search_roster_candidates()'s p_limit default (migration 034).
// Passed explicitly rather than relying on the RPC's own default so this
// constant is the single place that has to change if the cap ever does.
const ACS_SEARCH_LIMIT = 500;

const VARIANT_AXES = [
    { key: 'foil_type', label: 'Foil type' },
    { key: 'foil_pattern', label: 'Foil pattern' },
    { key: 'texture', label: 'Texture' },
    { key: 'material', label: 'Material' },
    { key: 'size', label: 'Size' },
    { key: 'stamp_type', label: 'Stamp type' },
    { key: 'source_type', label: 'Source type' },
];

// card_master (~5.8k rows) / card_variants (~9.4k rows) both exceed
// Supabase's default 1,000-row REST response cap — an earlier version of
// this function fetched the whole rarity/axis column and deduped
// client-side, which silently truncated to whatever happened to be in
// the first 1,000 rows (no ORDER BY), so values only present later in
// the table — e.g. Double Rare/Ultra Rare, common on the newer
// Mega Evolution-era cards — never showed up in the filter at all. Fixed
// by computing DISTINCT server-side via advanced_search_filter_options()
// (migration 033) instead, correct regardless of table size.
async function loadAdvancedSearchOptions() {
    const [setsRes, filterOptsRes] = await Promise.all([
        supabase.from('card_sets').select('id, name, series').order('series').order('name'),
        supabase.rpc('advanced_search_filter_options'),
    ]);

    const byAxis = {};
    (filterOptsRes.data || []).forEach(r => { (byAxis[r.axis] ??= []).push(r); });

    const axisValues = {};
    const axisLabelByKey = {};
    VARIANT_AXES.forEach(a => {
        const rows = byAxis[a.key] || [];
        axisValues[a.key] = rows.map(r => r.code);
        axisLabelByKey[a.key] = Object.fromEntries(rows.map(r => [r.code, r.display_label]));
    });

    return {
        sets: setsRes.data || [],
        series: [...new Set((setsRes.data || []).map(s => s.series).filter(Boolean))].sort(),
        rarities: (byAxis.rarity || []).map(r => r.code),
        axisValues,
        axisLabel: (axis, code) => axisLabelByKey[axis.key]?.[code] || code,
    };
}

function advancedCardSearchFilterHTML(opts) {
    const multiSelect = (id, label, values, labelFn = (v) => v) => `
        <label style="font-size:12px; color:var(--text-secondary); display:block; margin-bottom:8px;">
            ${label}
            <select id="${id}" multiple size="${Math.min(5, Math.max(2, values.length))}" style="width:100%; margin-top:4px;">
                ${values.map(v => `<option value="${escapeHtml(v)}">${escapeHtml(labelFn(v))}</option>`).join('')}
            </select>
        </label>
    `;
    return `
        <label style="font-size:12px; color:var(--text-secondary); display:block; margin-bottom:8px;">
            Era
            <select id="acs-era" style="width:100%; margin-top:4px;">
                <option value="">Any</option>
                ${opts.series.map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('')}
            </select>
        </label>
        ${multiSelect('acs-sets', 'Set(s) — narrows within the chosen era, or across all sets if Any',
            opts.sets.map(s => s.id), (id) => opts.sets.find(s => s.id === id)?.name || id)}
        <label style="font-size:12px; color:var(--text-secondary); display:block; margin-bottom:8px;">
            Name / Pokémon (comma-separated, matches any)
            <input type="text" id="acs-name-terms" placeholder="e.g. Charizard, Pikachu" style="width:100%; margin-top:4px;" />
        </label>
        <div style="margin-bottom:8px;">
            <label style="font-size:12px; color:var(--text-secondary); display:block;">Evolution line</label>
            <input type="search" id="acs-evo-search" placeholder="Search a Pokémon to pull in its whole line..." style="width:100%; margin-top:4px;" />
            <div id="acs-evo-results" style="max-height:140px; overflow-y:auto;"></div>
            <div id="acs-evo-chips" style="display:flex; flex-wrap:wrap; gap:6px; margin-top:6px;"></div>
        </div>
        <label style="font-size:12px; color:var(--text-secondary); display:block; margin-bottom:8px;">
            Related Pokémon (comma-separated — matches cards tagged with these in their art;
            empty today until scenes data is backfilled)
            <input type="text" id="acs-related-pokemon" style="width:100%; margin-top:4px;" />
        </label>
        ${multiSelect('acs-rarities', 'Rarity', opts.rarities)}
        ${VARIANT_AXES.filter(a => opts.axisValues[a.key].length > 0).map(a =>
            multiSelect(`acs-axis-${a.key}`, a.label, opts.axisValues[a.key], (v) => opts.axisLabel(a, v))).join('')}
        <label style="font-size:12px; display:flex; align-items:center; gap:6px; margin-bottom:4px;">
            <input type="checkbox" id="acs-exclude-secret-rare" checked /> Exclude secret rares (numbered above set total)
        </label>
    `;
}

// Evolution-line chip state: name -> included(bool). Rebuilt fresh each
// time a new species is picked from the search results (picking a second
// species REPLACES the chips, doesn't merge — one line at a time keeps
// this predictable; nothing stops running two separate searches and
// combining via the plain Name field if a real multi-line case comes up).
function wireEvolutionLinePicker(root) {
    let evoChips = {}; // name -> checked
    let debounceTimer = null;
    const toggleChip = (name) => {
        evoChips[name] = !evoChips[name];
        renderEvoChips(root, evoChips, toggleChip);
    };

    root.querySelector('#acs-evo-search').addEventListener('input', (e) => {
        clearTimeout(debounceTimer);
        const q = e.target.value.trim();
        const resultsEl = root.querySelector('#acs-evo-results');
        if (!q) { resultsEl.innerHTML = ''; return; }
        debounceTimer = setTimeout(async () => {
            const { data: matches, error } = await supabase.from('pokemon').select('id, name').ilike('name', `%${q}%`).limit(10);
            if (error) { resultsEl.innerHTML = `<p style="color:var(--danger); font-size:12px;">${escapeHtml(error.message)}</p>`; return; }
            resultsEl.innerHTML = (matches || []).map(m =>
                `<div class="acs-evo-result" data-pokemon-id="${m.id}" style="padding:6px; border-bottom:1px solid var(--border); cursor:pointer; font-size:12px;">${escapeHtml(m.name)}</div>`
            ).join('');
            resultsEl.querySelectorAll('.acs-evo-result').forEach(el => {
                el.addEventListener('click', async () => {
                    resultsEl.innerHTML = '<p style="font-size:12px; color:var(--text-secondary);">Resolving line...</p>';
                    evoChips = await resolveEvolutionLineChips(Number(el.dataset.pokemonId));
                    resultsEl.innerHTML = '';
                    root.querySelector('#acs-evo-search').value = '';
                    renderEvoChips(root, evoChips, toggleChip);
                });
            });
        }, 250);
    });

    return {
        getCheckedNames: () => Object.keys(evoChips).filter(n => evoChips[n]),
    };
}

function renderEvoChips(root, chips, onToggle) {
    const el = root.querySelector('#acs-evo-chips');
    el.innerHTML = Object.entries(chips).map(([name, checked]) => `
        <span class="acs-evo-chip" data-name="${escapeHtml(name)}" style="cursor:pointer; user-select:none; display:inline-block; padding:4px 10px; border-radius:12px; font-size:12px;
            background:${checked ? 'var(--accent)' : 'transparent'}; color:${checked ? '#fff' : 'var(--text-secondary)'}; border:1px solid ${checked ? 'var(--accent)' : 'var(--border)'};">
            ${escapeHtml(name)}
        </span>
    `).join('');
    el.querySelectorAll('.acs-evo-chip').forEach(chip => {
        chip.addEventListener('click', () => onToggle(chip.dataset.name));
    });
}

// Base stages (via pokemon_evolutions, chained off the picked species'
// evolution_chain_id) UNION alt forms (Mega/regional/Gmax/etc. — separate
// `pokemon` rows with base_pokemon_id pointing at one of those base
// stages, evolution_chain_id NULL on the alt-form row itself). Fei wants
// alt forms surfaced as their own toggleable entries, not silently
// folded into the base name's substring match.
async function resolveEvolutionLineChips(pokemonId) {
    const { data: picked } = await supabase.from('pokemon').select('id, name, evolution_chain_id, base_pokemon_id').eq('id', pokemonId).maybeSingle();
    if (!picked) return {};

    const chainId = picked.evolution_chain_id;
    let baseIds = new Set([picked.id]);
    if (chainId) {
        const { data: evo } = await supabase.from('pokemon_evolutions').select('from_pokemon_id, to_pokemon_id').eq('chain_id', chainId);
        (evo || []).forEach(e => { baseIds.add(e.from_pokemon_id); baseIds.add(e.to_pokemon_id); });
    } else if (picked.base_pokemon_id) {
        // Picked an alt form directly — resolve its base species too so the whole line still shows up.
        baseIds.add(picked.base_pokemon_id);
    }

    const { data: altForms } = await supabase.from('pokemon').select('id, name').in('base_pokemon_id', [...baseIds]);
    const { data: baseForms } = await supabase.from('pokemon').select('id, name').in('id', [...baseIds]);

    const chips = {};
    [...(baseForms || []), ...(altForms || [])].forEach(p => { chips[p.name] = true; });
    return chips;
}

function collectAdvancedSearchFilters(root, evoPicker) {
    const era = root.querySelector('#acs-era').value.trim();
    const selectedValues = (id) => [...root.querySelector(id).selectedOptions].map(o => o.value);
    const splitTerms = (id) => root.querySelector(id).value.split(',').map(s => s.trim()).filter(Boolean);

    const nameTerms = [...splitTerms('#acs-name-terms'), ...evoPicker.getCheckedNames()];
    const relatedPokemon = splitTerms('#acs-related-pokemon');
    const setIds = selectedValues('#acs-sets');
    const rarities = selectedValues('#acs-rarities');

    const filters = {
        p_series: era ? [era] : null,
        p_set_ids: setIds.length ? setIds : null,
        p_name_terms: nameTerms.length ? nameTerms : null,
        p_related_pokemon: relatedPokemon.length ? relatedPokemon : null,
        p_rarities: rarities.length ? rarities : null,
        p_exclude_secret_rare: root.querySelector('#acs-exclude-secret-rare').checked,
    };
    VARIANT_AXES.forEach(a => {
        const el = root.querySelector(`#acs-axis-${a.key}`);
        if (!el) return; // axis had zero in-use values, never rendered
        const vals = [...el.selectedOptions].map(o => o.value);
        filters[`p_${a.key}s`] = vals.length ? vals : null;
    });
    return filters;
}

async function runAdvancedCardSearch(templateId, filters) {
    const { data, error } = await supabase.rpc('search_roster_candidates',
        { p_template_id: templateId, p_limit: ACS_SEARCH_LIMIT, ...filters });
    if (error) throw error;
    return data || [];
}

function candidateLabel(c) {
    const axisParts = [c.foil_type_display, c.foil_pattern_display, c.texture_display, c.material_display, c.size, c.stamp_type, c.source_type]
        .filter(Boolean).join(' · ');
    return `#${c.card_number ?? '?'} ${c.card_name} — ${c.set_name}${c.rarity ? ` · ${c.rarity}` : ''}${axisParts ? ` · ${axisParts}` : ''}${c.is_secret_rare ? ' · secret rare' : ''}`;
}

// ----------------------------------------------------------------
// Batch add cards (queued) — the advanced search above, wired to a
// preview-then-confirm bulk insert into listing_card_assignments. First
// real caller: populating a themed listing's roster (e.g. every "Mega
// ___ ex" card) without hand-picking each one via "Add card to listing".
// ----------------------------------------------------------------

function openBatchAddModal(container, body) {
    const root = body.querySelector('#lp-modal-root');
    root.innerHTML = `
        <div style="position:fixed; inset:0; background:rgba(0,0,0,0.5); display:flex; align-items:center; justify-content:center; z-index:100; overflow-y:auto;">
            <div style="background:var(--bg-secondary); border:1px solid var(--border); border-radius:8px; padding:20px; width:560px; max-width:92vw; max-height:88vh; overflow-y:auto;">
                <h3 style="margin:0 0 12px;">Batch add cards</h3>
                <p style="color:var(--text-secondary); font-size:12px; margin:0 0 12px;">
                    Adds matches as <strong>queued</strong> (planned, not live on eBay yet). Filter, preview, uncheck
                    anything you don't want, then add the rest in one go.
                </p>
                <div id="acs-filter-panel"><p style="font-size:12px; color:var(--text-secondary);">Loading filters...</p></div>
                <div style="display:flex; gap:8px; margin:12px 0;">
                    <button type="button" class="btn btn-primary" id="acs-preview-btn">Preview</button>
                    <span id="acs-result-count" style="font-size:12px; color:var(--text-secondary); align-self:center;"></span>
                </div>
                <div id="acs-results" style="max-height:280px; overflow-y:auto; border-top:1px solid var(--border); padding-top:8px;"></div>
                <div id="acs-error" style="color:var(--danger); font-size:12px; margin-top:8px;"></div>
                <div style="display:flex; justify-content:flex-end; gap:8px; margin-top:14px;">
                    <button type="button" class="btn" id="acs-cancel">Close</button>
                    <button type="button" class="btn btn-primary" id="acs-add-btn" disabled>Add 0 cards</button>
                </div>
            </div>
        </div>
    `;
    root.querySelector('#acs-cancel').addEventListener('click', () => { root.innerHTML = ''; });

    let candidates = []; // last preview results
    let checked = new Set(); // variant_ids still checked

    const updateAddBtn = () => {
        const btn = root.querySelector('#acs-add-btn');
        btn.textContent = `Add ${checked.size} card${checked.size === 1 ? '' : 's'}`;
        btn.disabled = checked.size === 0;
    };

    const renderResults = () => {
        const el = root.querySelector('#acs-results');
        el.innerHTML = candidates.map(c => `
            <label style="display:flex; align-items:center; gap:8px; padding:5px 2px; font-size:12px; border-bottom:1px solid var(--border);">
                <input type="checkbox" class="acs-result-checkbox" data-variant-id="${c.variant_id}" ${checked.has(c.variant_id) ? 'checked' : ''} />
                ${escapeHtml(candidateLabel(c))}
            </label>
        `).join('');
        el.querySelectorAll('.acs-result-checkbox').forEach(cb => {
            cb.addEventListener('change', () => {
                if (cb.checked) checked.add(cb.dataset.variantId); else checked.delete(cb.dataset.variantId);
                updateAddBtn();
            });
        });
        // search_roster_candidates() caps itself at ACS_SEARCH_LIMIT server-side
        // (migration 034 — an unfiltered/broad query can match thousands of
        // rows, well past Supabase's default 1,000-row REST cap, so the RPC
        // truncates deterministically instead of relying on that invisible
        // cutoff). Hitting the cap exactly is the only client-side signal
        // available that there may be more than what's shown.
        const countEl = root.querySelector('#acs-result-count');
        countEl.textContent = candidates.length === ACS_SEARCH_LIMIT
            ? `${candidates.length}+ matches — narrow your filters to see the rest`
            : `${candidates.length} match(es)`;
        updateAddBtn();
    };

    loadAdvancedSearchOptions().then(opts => {
        root.querySelector('#acs-filter-panel').innerHTML = advancedCardSearchFilterHTML(opts);
        const evoPicker = wireEvolutionLinePicker(root);

        root.querySelector('#acs-era').addEventListener('change', (e) => {
            const era = e.target.value;
            const setsSelect = root.querySelector('#acs-sets');
            [...setsSelect.options].forEach(o => {
                const set = opts.sets.find(s => s.id === o.value);
                o.hidden = !!era && set?.series !== era;
            });
        });

        root.querySelector('#acs-preview-btn').addEventListener('click', async () => {
            const errBox = root.querySelector('#acs-error');
            errBox.textContent = '';
            root.querySelector('#acs-preview-btn').disabled = true;
            try {
                const filters = collectAdvancedSearchFilters(root, evoPicker);
                candidates = await runAdvancedCardSearch(state.template.id, filters);
                checked = new Set(candidates.map(c => c.variant_id)); // all pre-checked
                renderResults();
            } catch (err) {
                errBox.textContent = err.message || 'Search failed.';
            } finally {
                root.querySelector('#acs-preview-btn').disabled = false;
            }
        });

        root.querySelector('#acs-add-btn').addEventListener('click', async () => {
            const errBox = root.querySelector('#acs-error');
            errBox.textContent = '';
            const addBtn = root.querySelector('#acs-add-btn');
            addBtn.disabled = true;
            try {
                const { data: existingRows } = await supabase.from('listing_card_assignments')
                    .select('priority_rank').eq('template_id', state.template.id)
                    .order('priority_rank', { ascending: false }).limit(1);
                let nextRank = (existingRows?.[0]?.priority_rank ?? -1) + 1;

                const toAdd = candidates.filter(c => checked.has(c.variant_id));
                // Batch-resolve default photo groups (migration 043) in one
                // round trip instead of one RPC call per card — same
                // auto-default behavior as the single "Add card to listing"
                // flow, zero new EPS uploads for cards that already have one.
                const { data: defaultPhotos } = await supabase.rpc('default_card_photo_ids', {
                    p_variant_ids: toAdd.map(c => c.variant_id),
                    p_target_finish_kind: state.template.finish_kind || null,
                });
                const photoIdByVariantId = Object.fromEntries((defaultPhotos || []).map(p => [p.variant_id, p.card_photo_id]));

                const rows = toAdd.map(c => ({
                    template_id: state.template.id,
                    variant_id: c.variant_id,
                    priority_rank: nextRank++,
                    status: 'queued',
                    card_photo_id: photoIdByVariantId[c.variant_id] || null,
                }));
                if (!rows.length) return;
                const { error } = await supabase.from('listing_card_assignments').insert(rows);
                if (error) throw error;
                root.innerHTML = '';
                await loadListing(container);
            } catch (err) {
                errBox.textContent = err.message || 'Failed to add cards.';
                addBtn.disabled = false;
            }
        });
    });
}

// ----------------------------------------------------------------
// Add card to listing (queued — not live yet)
// ----------------------------------------------------------------

// `editRow` is null for the normal "add a new card" flow, or
// {rowId, currentLabel} to instead re-point an EXISTING roster row's
// variant_id — used by the "Fix card" action for correcting a wrong
// search-result click (search requires an explicit click, there's no
// auto-pick, so a wrong card here is a manual misclick, not a matching
// bug — see docs/plans/listing-pricing-system.md). Deliberately only
// ever offered for queued/sold_out_retained rows, never active: an
// active row's live eBay variation text won't change just because we
// repoint variant_id here, and reconciling that mismatch is a separate,
// bigger problem (same class as the existing "needs manual reconcile in
// Seller Hub" cases elsewhere in this codebase).
function openAddCardModal(container, body, editRow = null) {
    const root = body.querySelector('#lp-modal-root');
    root.innerHTML = `
        <div style="position:fixed; inset:0; background:rgba(0,0,0,0.5); display:flex; align-items:center; justify-content:center; z-index:100;">
            <div style="background:var(--bg-secondary); border:1px solid var(--border); border-radius:8px; padding:20px; width:480px; max-width:90vw; max-height:80vh; overflow-y:auto;">
                <h3 style="margin:0 0 12px;">${editRow ? 'Fix card' : 'Add card to listing'}</h3>
                <p style="color:var(--text-secondary); font-size:12px; margin:0 0 10px;">
                    ${editRow
                        ? `Currently mapped to <strong>${escapeHtml(editRow.currentLabel)}</strong> — search and pick the correct card below.`
                        : `Adds as <strong>queued</strong> (planned, not live on eBay yet). Search by card name.`}
                </p>
                <input type="search" id="lp-card-search" placeholder="Card name..." style="width:100%; margin-bottom:10px;" />
                <div id="lp-card-search-results" style="max-height:320px; overflow-y:auto;"></div>
                <div style="display:flex; justify-content:flex-end; margin-top:14px;">
                    <button type="button" class="btn" id="lp-add-card-cancel">Close</button>
                </div>
            </div>
        </div>
    `;
    root.querySelector('#lp-add-card-cancel').addEventListener('click', () => { root.innerHTML = ''; });

    let debounceTimer = null;
    root.querySelector('#lp-card-search').addEventListener('input', (e) => {
        clearTimeout(debounceTimer);
        const q = e.target.value.trim();
        debounceTimer = setTimeout(() => runCardSearch(container, root, q, editRow), 300);
    });
}

async function runCardSearch(container, root, query, editRow = null) {
    const resultsEl = root.querySelector('#lp-card-search-results');
    if (!query) { resultsEl.innerHTML = ''; return; }

    const { data: cards, error } = await supabase
        .from('card_master').select('id, name, card_number, card_number_numeric, set_id')
        .ilike('name', `%${query}%`).limit(15);
    if (error) {
        resultsEl.innerHTML = `<p style="color:var(--danger); font-size:12px;">${escapeHtml(error.message)}</p>`;
        return;
    }
    if (!cards || !cards.length) {
        resultsEl.innerHTML = `<p style="color:var(--text-secondary); font-size:12px;">No matches.</p>`;
        return;
    }

    const setIds = [...new Set(cards.map(c => c.set_id).filter(Boolean))];
    const { data: sets } = await supabase.from('card_sets').select('id, name').in('id', setIds);
    const setNameById = Object.fromEntries((sets || []).map(s => [s.id, s.name]));

    // Sort by set then card number — an unsorted list is exactly what
    // made it easy to misclick an adjacent card in the same promo set.
    const sorted = [...cards].sort((a, b) => {
        const setA = setNameById[a.set_id] || '';
        const setB = setNameById[b.set_id] || '';
        if (setA !== setB) return setA.localeCompare(setB);
        return (a.card_number_numeric ?? 0) - (b.card_number_numeric ?? 0);
    });

    resultsEl.innerHTML = sorted.map(c => `
        <div class="lp-card-result" data-card-id="${c.id}" style="padding:8px; border-bottom:1px solid var(--border); cursor:pointer; font-size:13px;">
            <span style="color:var(--accent); font-weight:600;">#${escapeHtml(c.card_number || '?')}</span>
            ${escapeHtml(c.name)}
            <div style="font-size:11px; color:var(--text-secondary);">${escapeHtml(setNameById[c.set_id] || '')}</div>
        </div>
    `).join('');

    resultsEl.querySelectorAll('.lp-card-result').forEach(el => {
        el.addEventListener('click', () => showVariantPicker(container, root, el.dataset.cardId, editRow));
    });
}

async function showVariantPicker(container, root, cardId, editRow = null) {
    const resultsEl = root.querySelector('#lp-card-search-results');
    const { data: variants, error } = await supabase
        .from('card_variants').select('id, foil_type, foil_pattern, texture, stamp_type')
        .eq('card_id', cardId);
    if (error) {
        resultsEl.innerHTML = `<p style="color:var(--danger); font-size:12px;">${escapeHtml(error.message)}</p>`;
        return;
    }

    resultsEl.innerHTML = `
        <p style="font-size:12px; color:var(--text-secondary);">Pick a variant:</p>
        ${(variants || []).map(v => {
            const parts = [v.foil_type, v.foil_pattern, v.texture, v.stamp_type].filter(Boolean);
            return `<div class="lp-variant-result" data-variant-id="${v.id}" style="padding:8px; border-bottom:1px solid var(--border); cursor:pointer; font-size:13px;">
                ${escapeHtml(parts.join(' · ') || 'Standard')}
            </div>`;
        }).join('')}
    `;

    resultsEl.querySelectorAll('.lp-variant-result').forEach(el => {
        el.addEventListener('click', async () => {
            if (editRow) {
                const { error: updErr } = await supabase.from('listing_card_assignments')
                    .update({ variant_id: el.dataset.variantId }).eq('id', editRow.rowId);
                if (updErr) {
                    window.alert(`Failed to update card: ${updErr.message}`);
                    return;
                }
            } else {
                const { count } = await supabase.from('listing_card_assignments')
                    .select('id', { count: 'exact', head: true }).eq('template_id', state.template.id);
                // Auto-default to an existing photo group for this variant
                // (migration 041/043) if one exists — zero new EPS upload
                // needed, whichever listing it's being added to. Always
                // changeable afterward via the roster table's thumbnail.
                const { data: defaultPhotoId } = await supabase.rpc('default_card_photo_id', {
                    p_variant_id: el.dataset.variantId,
                    p_target_finish_kind: state.template.finish_kind || null,
                });
                const { error: insErr } = await supabase.from('listing_card_assignments').insert({
                    template_id: state.template.id,
                    variant_id: el.dataset.variantId,
                    priority_rank: count || 0,
                    status: 'queued',
                    card_photo_id: defaultPhotoId || null,
                });
                if (insErr) {
                    window.alert(`Failed to add card: ${insErr.message}`);
                    return;
                }
            }
            root.innerHTML = '';
            await loadListing(container);
        });
    });
}

// ----------------------------------------------------------------
// Push
// ----------------------------------------------------------------

async function callPushPrices(dryRun) {
    const resp = await fetch(`${PICKING_API_URL}/api/push-prices`, {
        method: 'POST',
        headers: { 'x-picking-token': PICKING_API_TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify({ listing_id: state.listingId, account_num: state.accountNum, dry_run: dryRun }),
    });
    if (!resp.ok) {
        const detail = await resp.text().catch(() => '');
        throw new Error(`${resp.status} ${detail}`);
    }
    return resp.json();
}

async function doPush(container, dryRun) {
    const body = container.querySelector('#lp-body');
    const msg = body.querySelector('#lp-push-msg');
    const pushBtn = body.querySelector('#lp-push-btn');
    const dryBtn = body.querySelector('#lp-push-dryrun-btn');

    pushBtn.disabled = true;
    dryBtn.disabled = true;

    try {
        if (!dryRun) {
            // Silent dry-run first so the confirm dialog can call out
            // exactly how many cards are going live for the first time —
            // a normal price sync can now also add brand-new variations
            // via 250-cap promotion, and that shouldn't be buried in a
            // routine-looking confirm.
            msg.innerHTML = `<span style="color:var(--text-secondary);">Checking...</span>`;
            const preview = await callPushPrices(true);
            if (!preview.pushed) {
                msg.innerHTML = `<span style="color:var(--text-secondary);">Nothing to push.</span>`;
                return;
            }
            const promoted = preview.promoted || 0;
            const priceQtyChanges = preview.pushed - promoted;
            const parts = [];
            if (priceQtyChanges > 0) parts.push(`${priceQtyChanges} price/qty change(s)`);
            if (promoted > 0) parts.push(`${promoted} card(s) going live for the first time`);
            const confirmed = window.confirm(
                `This will send live changes to eBay listing ${state.listingId}: `
                + `${parts.join(' + ')}. Continue?`
            );
            if (!confirmed) { msg.innerHTML = ''; return; }
        }

        msg.innerHTML = `<span style="color:var(--text-secondary);">${dryRun ? 'Checking' : 'Pushing'}...</span>`;
        const result = await callPushPrices(dryRun);
        const hasWarnings = result.warnings && result.warnings.length > 0;
        const promotedNote = result.promoted ? ` (${result.promoted} newly live)` : '';

        const stillBroken = result.still_broken || 0;
        const autoFixed = result.auto_fixed || 0;

        let resultHtml;
        if (dryRun) {
            resultHtml = `<span style="color:var(--success);">
                Would push ${result.pushed} of ${result.resolved} row(s)${promotedNote}
            </span>`;
        } else if (stillBroken > 0) {
            // At least one row eBay dropped couldn't be fixed even by the
            // automatic small-batch retry (see push_prices()'s
            // _retry_dropped_variations()) — this genuinely needs a human
            // to look, so it's deliberately the most alarming styling.
            resultHtml = `<span style="color:var(--warning);">
                ⚠ Pushed ${result.pushed} of ${result.resolved} row(s)${promotedNote}, but ${stillBroken}
                still need manual reconcile (auto-retry couldn't fix ${stillBroken === 1 ? 'it' : 'them'}):
            </span>
            <ul style="margin:4px 0 0; padding-left:20px; color:var(--warning); font-size:13px;">
                ${result.warnings.map(w => `<li>${escapeHtml(w)}</li>`).join('')}
            </ul>`;
        } else if (hasWarnings) {
            // Everything either auto-fixed cleanly or is a routine,
            // already-known note (e.g. a not-synced row) — nothing needs
            // action, so this stays informational rather than alarming,
            // while still listing what happened for transparency.
            const fixedNote = autoFixed > 0
                ? `${autoFixed} row(s) eBay dropped on the first try were automatically retried and confirmed fixed. `
                : '';
            resultHtml = `<span style="color:var(--accent);">
                ℹ Pushed ${result.pushed} of ${result.resolved} row(s)${promotedNote}. ${fixedNote}${result.warnings.length}
                note(s):
            </span>
            <ul style="margin:4px 0 0; padding-left:20px; color:var(--text-secondary); font-size:13px;">
                ${result.warnings.map(w => `<li>${escapeHtml(w)}</li>`).join('')}
            </ul>`;
        } else {
            resultHtml = `<span style="color:var(--success);">
                ✓ Pushed and verified — ${result.pushed} of ${result.resolved} row(s)${promotedNote} confirmed live on eBay.
            </span>`;
        }

        if (!dryRun) {
            // loadListing() rebuilds #lp-body from scratch (its first line
            // is body.innerHTML = 'Loading...') — including a fresh, empty
            // #lp-push-msg. Writing the result onto the OLD msg element
            // before reloading just gets thrown away the instant the
            // reload starts, which is why the result never appeared to
            // show up. Reload first, then write onto the new element.
            await loadListing(container);
            const freshMsg = container.querySelector('#lp-push-msg');
            if (freshMsg) freshMsg.innerHTML = resultHtml;
        } else {
            msg.innerHTML = resultHtml;
        }
    } catch (err) {
        console.error(err);

        // A failed push (e.g. eBay itself rejecting the Revise call) means
        // nothing was written to eBay OR the DB — push_prices() only writes
        // after a successful Revise, so the failure is atomic. But a bare
        // error string doesn't reassure anyone of that, so follow up with a
        // real (read-only) dry-run to show the actual current state instead
        // of asking the user to just trust that nothing broke.
        let confirmNote;
        try {
            const followUp = await callPushPrices(true);
            confirmNote = `Nothing was changed — a follow-up check confirms ${followUp.pushed || 0} row(s) `
                + `still pending, same as before this attempt.`;
        } catch (followUpErr) {
            console.error(followUpErr);
            confirmNote = `Could not confirm current state — ${PICKING_API_URL} may be unreachable.`;
        }

        msg.innerHTML = `<span style="color:var(--danger)">Push failed: ${escapeHtml(err.message)}
            — is picking_api.py running and reachable at ${PICKING_API_URL}?</span>
            <br/><span style="color:var(--text-secondary);">${escapeHtml(confirmNote)}</span>`;
    } finally {
        pushBtn.disabled = false;
        dryBtn.disabled = false;
    }
}

// Whole-listing read-only refresh — no ReviseFixedPriceItem call, nothing
// pushed. Corrects every tracked row's pushed_price/pushed_qty/
// quantity_listed to what's actually live on eBay right now, in one
// GetItem call (see pull_live_listing_state()'s docstring for why this is
// one API call for the whole listing, not one per row).
async function doPullLiveListing(container) {
    const body = container.querySelector('#lp-body');
    const msg = body.querySelector('#lp-push-msg');
    const btn = body.querySelector('#lp-pull-live-listing-btn');

    btn.disabled = true;
    msg.innerHTML = `<span style="color:var(--text-secondary);">Pulling live state from eBay...</span>`;

    try {
        const resp = await fetch(`${PICKING_API_URL}/api/pull-live-listing`, {
            method: 'POST',
            headers: { 'x-picking-token': PICKING_API_TOKEN, 'content-type': 'application/json' },
            body: JSON.stringify({ listing_id: state.listingId, account_num: state.accountNum }),
        });
        if (!resp.ok) {
            const detail = await resp.text().catch(() => '');
            throw new Error(`${resp.status} ${detail}`);
        }
        const result = await resp.json();
        const notFoundNote = result.not_found && result.not_found.length
            ? ` (${result.not_found.length} tracked row(s) not found live — mismatch, needs manual reconcile)`
            : '';
        const resultHtml = `<span style="color:var(--success);">
            ✓ Pulled live state for ${result.refreshed.length} row(s)${notFoundNote}.
        </span>`;

        // loadListing() rebuilds #lp-body from scratch (see doPush's same
        // comment above) — reload first, then write onto the fresh element.
        await loadListing(container);
        const freshMsg = container.querySelector('#lp-push-msg');
        if (freshMsg) freshMsg.innerHTML = resultHtml;
    } catch (err) {
        console.error(err);
        msg.innerHTML = `<span style="color:var(--danger)">Pull failed: ${escapeHtml(err.message)}
            — is picking_api.py running and reachable at ${PICKING_API_URL}?</span>`;
        btn.disabled = false;
    }
}

async function callPushCard(rowId, dryRun) {
    const resp = await fetch(`${PICKING_API_URL}/api/push-card`, {
        method: 'POST',
        headers: { 'x-picking-token': PICKING_API_TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify({ row_id: rowId, account_num: state.accountNum, dry_run: dryRun }),
    });
    if (!resp.ok) {
        const detail = await resp.text().catch(() => '');
        throw new Error(`${resp.status} ${detail}`);
    }
    return resp.json();
}

async function callPushCardPhoto(rowId, dryRun) {
    const resp = await fetch(`${PICKING_API_URL}/api/push-card-photo`, {
        method: 'POST',
        headers: { 'x-picking-token': PICKING_API_TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify({ row_id: rowId, account_num: state.accountNum, dry_run: dryRun }),
    });
    if (!resp.ok) {
        const detail = await resp.text().catch(() => '');
        throw new Error(`${resp.status} ${detail}`);
    }
    return resp.json();
}

async function pushCardLive(container, btn) {
    const rowId = btn.dataset.rowId;
    const originalLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Checking...';

    try {
        const preview = await callPushCard(rowId, true);
        if (preview.error) {
            window.alert(`Can't push this card live: ${preview.error}`);
            return;
        }
        const confirmed = window.confirm(
            `Push "${preview.external_id}" live on eBay listing ${state.listingId} at `
            + `${formatPrice(preview.resolved_price)}, qty ${preview.qty_to_push}? `
            + `This adds ONLY this one card as a new variation — no other variation's `
            + `price or quantity is touched. Continue?`
        );
        if (!confirmed) return;

        btn.textContent = 'Pushing...';
        const result = await callPushCard(rowId, false);
        if (result.error) {
            window.alert(`Push failed: ${result.error}`);
            return;
        }
        await loadListing(container);
    } catch (err) {
        console.error(err);
        window.alert(`Push failed: ${err.message} — is picking_api.py running and reachable at ${PICKING_API_URL}?`);
    } finally {
        btn.disabled = false;
        btn.textContent = originalLabel;
    }
}

async function callRemoveCard(rowId, dryRun) {
    const resp = await fetch(`${PICKING_API_URL}/api/remove-card`, {
        method: 'POST',
        headers: { 'x-picking-token': PICKING_API_TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify({ row_id: rowId, account_num: state.accountNum, dry_run: dryRun }),
    });
    if (!resp.ok) {
        const detail = await resp.text().catch(() => '');
        throw new Error(`${resp.status} ${detail}`);
    }
    return resp.json();
}

// Pulls a live card's variation off eBay — the reverse of pushCardLive().
// Roster row goes back to 'queued' (handled server-side), NOT deleted —
// permanently removing it from the roster is a separate action
// (deleteRosterRow), only offered once a row is no longer live.
async function removeCardLive(container, btn) {
    const rowId = btn.dataset.rowId;
    const originalLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Checking...';

    try {
        const preview = await callRemoveCard(rowId, true);
        if (preview.error) {
            window.alert(`Can't remove this card: ${preview.error}`);
            return;
        }
        const confirmed = window.confirm(
            `Remove "${preview.external_id}" from live eBay listing ${state.listingId}? `
            + `It goes back to queued and can be pushed live again later — no other `
            + `variation's price or quantity is touched. Continue?`
        );
        if (!confirmed) return;

        btn.textContent = 'Removing...';
        const result = await callRemoveCard(rowId, false);
        if (result.error) {
            window.alert(`Remove failed: ${result.error}`);
            return;
        }
        await loadListing(container);
    } catch (err) {
        console.error(err);
        window.alert(`Remove failed: ${err.message} — is picking_api.py running and reachable at ${PICKING_API_URL}?`);
    } finally {
        btn.disabled = false;
        btn.textContent = originalLabel;
    }
}

// Permanently deletes a listing_card_assignments row — only ever shown
// for 'queued'/'sold_out_retained' rows (never 'active'), so this never
// needs to touch eBay: nothing live is pointing at this row by the time
// the button exists.
async function deleteRosterRow(container, btn) {
    const rowId = btn.dataset.rowId;
    if (!window.confirm('Permanently remove this card from the roster? This cannot be undone — '
        + 'you would need to re-add it via "Add card to listing." Continue?')) return;

    btn.disabled = true;
    try {
        const { error } = await supabase.from('listing_card_assignments').delete().eq('id', rowId);
        if (error) { window.alert(`Failed to remove from roster: ${error.message}`); return; }
        await loadListing(container);
    } catch (err) {
        console.error(err);
        window.alert(`Failed to remove from roster: ${err.message}`);
    } finally {
        btn.disabled = false;
    }
}

// ----------------------------------------------------------------
// Manage photos for a queued row (per-copy photo library, migration
// 041) — pick an existing card_photos group for this card_variants row
// (zero new EPS upload, works identically no matter which listing added
// it — this is the whole point, see docs/plans/listing-pricing-system.md)
// or upload a new group (front + optional additional photos). Nothing
// changes on the live listing yet; the assigned/uploaded group rides
// along automatically the next time this row actually gets pushed live
// (resolve_photo_urls(), importer/card_photos.py).
// ----------------------------------------------------------------

function openStagePictureModal(container, body, rowId) {
    const row = state.resolvedRows.find(r => r.row_id === rowId);
    if (!row) return;
    const isActive = row.status === 'active';
    const root = body.querySelector('#lp-modal-root');

    root.innerHTML = `
        <div style="position:fixed; inset:0; background:rgba(0,0,0,0.5); display:flex; align-items:center; justify-content:center; z-index:100; overflow-y:auto;">
            <div style="background:var(--bg-secondary); border:1px solid var(--border); border-radius:8px; padding:20px; width:480px; max-width:92vw; max-height:88vh; overflow-y:auto;">
                <h3 style="margin:0 0 8px;">Manage photos</h3>
                <p style="color:var(--text-secondary); font-size:12px; margin:0 0 12px;">
                    Pick an existing photo group for this card, or upload a new one.
                    ${isActive
                        ? 'This card is already live — you\'ll be asked to confirm pushing the picture to eBay right after you pick or upload one.'
                        : 'The listing itself isn\'t touched until this card is pushed live.'}
                </p>
                <div id="lp-photo-existing"><p style="font-size:12px; color:var(--text-secondary);">Loading existing photos...</p></div>
                <div style="border-top:1px solid var(--border); margin:14px 0 10px; padding-top:12px;">
                    <strong style="font-size:13px; display:block; margin-bottom:8px;">+ New photo group</strong>
                    <label style="font-size:12px; color:var(--text-secondary); display:block; margin-bottom:8px;">Label (optional, e.g. "Copy A — NM")
                        <input type="text" id="lp-photo-label" style="width:100%; margin-top:4px;" />
                    </label>
                    <label style="font-size:12px; color:var(--text-secondary); display:block; margin-bottom:6px;">Front photo — Image URL
                        <input type="url" id="lp-photo-front-url" placeholder="https://..." style="width:100%; margin-top:4px;" />
                    </label>
                    <div style="text-align:center; font-size:11px; color:var(--text-secondary); margin:4px 0;">— or —</div>
                    <label style="font-size:12px; color:var(--text-secondary); display:block; margin-bottom:10px;">Upload a file
                        <input type="file" id="lp-photo-front-file" accept="image/*" style="width:100%; margin-top:4px;" />
                    </label>
                    <div id="lp-photo-additional"></div>
                    <button type="button" class="btn" id="lp-photo-add-another" style="font-size:11px; margin-bottom:10px;">+ Add another photo (back, close-up, etc.)</button>
                    <div id="lp-photo-error" style="color:var(--danger); font-size:12px; margin-bottom:10px;"></div>
                    <div style="display:flex; justify-content:flex-end; gap:8px;">
                        <button type="button" class="btn" id="lp-photo-cancel">Close</button>
                        <button type="button" class="btn btn-primary" id="lp-photo-upload">Create group</button>
                    </div>
                </div>
            </div>
        </div>
    `;

    root.querySelector('#lp-photo-cancel').addEventListener('click', () => { root.innerHTML = ''; });

    // Front URL and front file are mutually exclusive, same convention
    // the old single-picture flow used — picking one clears the other.
    const frontUrlInput = root.querySelector('#lp-photo-front-url');
    const frontFileInput = root.querySelector('#lp-photo-front-file');
    frontUrlInput.addEventListener('input', () => { if (frontUrlInput.value.trim()) frontFileInput.value = ''; });
    frontFileInput.addEventListener('change', () => { if (frontFileInput.files.length) frontUrlInput.value = ''; });

    // Additional photos: URL or file, same mutually-exclusive convention
    // as the front photo — each row can independently be either. Routed
    // through /api/card-photos-file (multipart) whenever any file is
    // involved anywhere in the group, /api/card-photos (JSON) otherwise.
    const additionalEl = root.querySelector('#lp-photo-additional');
    const addAdditionalRow = () => {
        const rowEl = document.createElement('div');
        rowEl.className = 'lp-photo-additional-row';
        rowEl.style.cssText = 'border:1px solid var(--border); border-radius:6px; padding:8px; margin-bottom:8px;';
        rowEl.innerHTML = `
            <div style="display:flex; gap:6px; margin-bottom:6px;">
                <input type="url" class="lp-photo-additional-url" placeholder="https://... (e.g. back)" style="flex:1;" />
                <input type="text" class="lp-photo-additional-label" placeholder="Label" style="width:90px;" />
                <button type="button" class="btn lp-photo-additional-remove" style="font-size:11px;">&times;</button>
            </div>
            <div style="text-align:center; font-size:10px; color:var(--text-secondary); margin:2px 0;">— or —</div>
            <input type="file" class="lp-photo-additional-file" accept="image/*" style="width:100%;" />
        `;
        const urlInput = rowEl.querySelector('.lp-photo-additional-url');
        const fileInput = rowEl.querySelector('.lp-photo-additional-file');
        urlInput.addEventListener('input', () => { if (urlInput.value.trim()) fileInput.value = ''; });
        fileInput.addEventListener('change', () => { if (fileInput.files.length) urlInput.value = ''; });
        rowEl.querySelector('.lp-photo-additional-remove').addEventListener('click', () => rowEl.remove());
        additionalEl.appendChild(rowEl);
    };
    root.querySelector('#lp-photo-add-another').addEventListener('click', addAdditionalRow);

    // For an already-live row, assigning a new card_photo_id only changes
    // what the roster THINKS this card's picture is — nothing reaches
    // eBay until push-card-photo actually revises the live variation.
    // Offered as an immediate follow-up confirm so this never silently
    // looks "done" while eBay still shows the old picture.
    const pushPhotoLiveIfActive = async () => {
        if (!isActive) return;
        const confirmed = window.confirm(
            `Push this photo live to eBay now for "${row.derived_label || rowId}"? `
            + `Only this card's picture changes — no other variation's price, qty, or picture is touched.`
        );
        if (!confirmed) return;
        try {
            const result = await callPushCardPhoto(rowId, false);
            if (result.error) window.alert(`Failed to push photo live: ${result.error}`);
        } catch (err) {
            window.alert(`Failed to push photo live: ${err.message}`);
        }
    };

    // Browsing/picking an EXISTING photo group is a plain DB read+write —
    // no eBay call involved — so it goes straight through Supabase rather
    // than picking_api.py (unlike the "+ New photo group" upload below,
    // which genuinely needs picking_api.py for the real EPS upload).
    // Keeps the modal usable even when the desktop's CBMPickingAPI
    // scheduled task is down (2026-08-18, see build log).
    const assignExisting = async (cardPhotoId) => {
        const { error } = await supabase.rpc('assign_card_photo', { p_row_id: rowId, p_card_photo_id: cardPhotoId });
        if (error) {
            window.alert(`Failed to assign photo: ${error.message}`);
            return;
        }
        root.innerHTML = '';
        await pushPhotoLiveIfActive();
        await refreshRowDerivedCells(container, rowId);
    };

    (async () => {
        const existingEl = root.querySelector('#lp-photo-existing');
        const { data: photos, error } = await supabase
            .from('card_photos')
            .select('id, front_eps_url, label')
            .eq('variant_id', row.variant_id)
            .order('created_at', { ascending: false });
        if (error) {
            existingEl.innerHTML = `<p style="color:var(--danger); font-size:12px;">Failed to load existing photos: ${escapeHtml(error.message)}</p>`;
            return;
        }
        if (!photos.length) {
            existingEl.innerHTML = `<p style="font-size:12px; color:var(--text-secondary);">No existing photos for this card yet — upload one below.</p>`;
            return;
        }
        existingEl.innerHTML = `
            <p style="font-size:12px; color:var(--text-secondary); margin-bottom:8px;">Existing photos for this card:</p>
            <div style="display:flex; flex-wrap:wrap; gap:8px; margin-bottom:4px;">
                ${photos.map(p => `
                    <div class="lp-photo-existing-option" data-photo-id="${p.id}"
                         style="cursor:pointer; border:2px solid ${p.id === row.card_photo_id ? 'var(--accent)' : 'var(--border)'}; border-radius:6px; padding:6px; width:100px; text-align:center;">
                        <img src="${escapeHtml(p.front_eps_url)}" style="width:100%; height:70px; object-fit:cover; border-radius:3px; display:block;" />
                        <span style="font-size:10px; color:var(--text-secondary); display:block; margin-top:4px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
                            ${escapeHtml(p.label || (p.id === row.card_photo_id ? 'Current' : 'Untitled'))}
                        </span>
                    </div>
                `).join('')}
            </div>
        `;
        existingEl.querySelectorAll('.lp-photo-existing-option').forEach(el => {
            el.addEventListener('click', () => assignExisting(el.dataset.photoId));
        });
    })();

    root.querySelector('#lp-photo-upload').addEventListener('click', async () => {
        const errBox = root.querySelector('#lp-photo-error');
        errBox.textContent = '';
        const frontUrl = frontUrlInput.value.trim();
        const frontFile = frontFileInput.files[0];
        if (!frontUrl && !frontFile) { errBox.textContent = 'Enter a front photo URL or choose a file.'; return; }

        const label = root.querySelector('#lp-photo-label').value.trim() || null;
        const additionalUrlItems = [];
        const additionalFileItems = [];
        for (const rowEl of additionalEl.querySelectorAll('.lp-photo-additional-row')) {
            const url = rowEl.querySelector('.lp-photo-additional-url')?.value.trim();
            const file = rowEl.querySelector('.lp-photo-additional-file')?.files[0];
            const rowLabel = rowEl.querySelector('.lp-photo-additional-label')?.value.trim() || '';
            if (file) additionalFileItems.push({ file, label: rowLabel });
            else if (url) additionalUrlItems.push({ source_url: url, label: rowLabel });
        }

        const uploadBtn = root.querySelector('#lp-photo-upload');
        uploadBtn.disabled = true;
        uploadBtn.textContent = 'Uploading...';

        try {
            let resp;
            if (frontFile || additionalFileItems.length) {
                const form = new FormData();
                form.append('variant_id', row.variant_id);
                form.append('account_num', String(state.accountNum));
                if (label) form.append('label', label);
                if (state.template.finish_kind) form.append('source_finish_kind', state.template.finish_kind);
                if (frontFile) form.append('front_file', frontFile);
                else form.append('front_url', frontUrl);
                for (const { source_url, label: l } of additionalUrlItems) {
                    form.append('additional_urls', source_url);
                    form.append('additional_url_labels', l);
                }
                for (const { file, label: l } of additionalFileItems) {
                    form.append('additional_files', file);
                    form.append('additional_file_labels', l);
                }
                resp = await fetch(`${PICKING_API_URL}/api/card-photos-file`, {
                    method: 'POST',
                    headers: { 'x-picking-token': PICKING_API_TOKEN },
                    body: form,
                });
            } else {
                resp = await fetch(`${PICKING_API_URL}/api/card-photos`, {
                    method: 'POST',
                    headers: { 'x-picking-token': PICKING_API_TOKEN, 'content-type': 'application/json' },
                    body: JSON.stringify({
                        variant_id: row.variant_id, front_source_url: frontUrl, label,
                        additional: additionalUrlItems.map(a => ({ source_url: a.source_url, label: a.label || null })),
                        source_finish_kind: state.template.finish_kind || null,
                        account_num: state.accountNum,
                    }),
                });
            }
            if (!resp.ok) {
                const detail = await resp.text().catch(() => '');
                throw new Error(`${resp.status} ${detail}`);
            }
            const result = await resp.json();
            if (result.error) {
                errBox.textContent = result.error;
                return;
            }
            const assignResp = await fetch(`${PICKING_API_URL}/api/assign-card-photo`, {
                method: 'POST',
                headers: { 'x-picking-token': PICKING_API_TOKEN, 'content-type': 'application/json' },
                body: JSON.stringify({ row_id: rowId, card_photo_id: result.card_photo.id }),
            });
            if (!assignResp.ok) {
                errBox.textContent = `Photo created but failed to assign it to this card: ${await assignResp.text().catch(() => assignResp.status)}`;
                return;
            }
            root.innerHTML = '';
            await pushPhotoLiveIfActive();
            await refreshRowDerivedCells(container, rowId);
        } catch (err) {
            console.error(err);
            errBox.textContent = `Upload failed: ${err.message} — is picking_api.py running and reachable at ${PICKING_API_URL}?`;
        } finally {
            uploadBtn.disabled = false;
            uploadBtn.textContent = 'Create group';
        }
    });
}

// ----------------------------------------------------------------
// Upload a nav image (eBay EPS) for a listing template's nav_image_url —
// same EPS-upload mechanics as openStagePictureModal, but this writes to
// listing_templates.nav_image_url immediately (no push required, it's
// read directly by family_nav/era_nav on every description render) and
// is opened from INSIDE the "Edit listing metadata" modal, so it can't
// reuse #lp-modal-root (that's already occupied by the parent modal) —
// appended straight to document.body instead, stacked on top via z-index.
// ----------------------------------------------------------------

function openStageNavImageModal(templateId, onUploaded) {
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed; inset:0; background:rgba(0,0,0,0.5); display:flex; align-items:center; justify-content:center; z-index:200;';
    overlay.innerHTML = `
        <div style="background:var(--bg-secondary); border:1px solid var(--border); border-radius:8px; padding:20px; width:420px; max-width:90vw;">
            <h3 style="margin:0 0 8px;">Upload nav image to eBay hub</h3>
            <p style="color:var(--text-secondary); font-size:12px; margin:0 0 12px;">
                Uploads to eBay's own image hosting (EPS) right now and sets it as this
                template's nav image immediately.
            </p>
            <label style="font-size:12px; color:var(--text-secondary); display:block; margin-bottom:10px;">Image URL
                <input type="url" id="lp-nav-img-url" placeholder="https://..." style="width:100%; margin-top:4px;" />
            </label>
            <div style="text-align:center; font-size:11px; color:var(--text-secondary); margin:6px 0;">— or —</div>
            <label style="font-size:12px; color:var(--text-secondary); display:block; margin-bottom:10px;">Upload a file
                <input type="file" id="lp-nav-img-file" accept="image/*" style="width:100%; margin-top:4px;" />
            </label>
            <div id="lp-nav-img-error" style="color:var(--danger); font-size:12px; margin-bottom:10px;"></div>
            <div style="display:flex; justify-content:flex-end; gap:8px;">
                <button type="button" class="btn" id="lp-nav-img-cancel">Cancel</button>
                <button type="button" class="btn btn-primary" id="lp-nav-img-upload">Upload</button>
            </div>
        </div>
    `;
    document.body.appendChild(overlay);

    overlay.querySelector('#lp-nav-img-cancel').addEventListener('click', () => { overlay.remove(); });

    const urlInput = overlay.querySelector('#lp-nav-img-url');
    const fileInput = overlay.querySelector('#lp-nav-img-file');
    urlInput.addEventListener('input', () => { if (urlInput.value.trim()) fileInput.value = ''; });
    fileInput.addEventListener('change', () => { if (fileInput.files.length) urlInput.value = ''; });

    overlay.querySelector('#lp-nav-img-upload').addEventListener('click', async () => {
        const errBox = overlay.querySelector('#lp-nav-img-error');
        errBox.textContent = '';
        const url = urlInput.value.trim();
        const file = fileInput.files[0];
        if (!url && !file) { errBox.textContent = 'Enter an image URL or choose a file.'; return; }

        const uploadBtn = overlay.querySelector('#lp-nav-img-upload');
        uploadBtn.disabled = true;
        uploadBtn.textContent = 'Uploading...';

        try {
            let resp;
            if (file) {
                const form = new FormData();
                form.append('template_id', templateId);
                form.append('account_num', String(state.accountNum));
                form.append('file', file);
                resp = await fetch(`${PICKING_API_URL}/api/upload-nav-image-file`, {
                    method: 'POST',
                    headers: { 'x-picking-token': PICKING_API_TOKEN },
                    body: form,
                });
            } else {
                resp = await fetch(`${PICKING_API_URL}/api/upload-nav-image`, {
                    method: 'POST',
                    headers: { 'x-picking-token': PICKING_API_TOKEN, 'content-type': 'application/json' },
                    body: JSON.stringify({ template_id: templateId, image_url: url, account_num: state.accountNum }),
                });
            }
            if (!resp.ok) {
                const detail = await resp.text().catch(() => '');
                throw new Error(`${resp.status} ${detail}`);
            }
            const result = await resp.json();
            if (result.error) {
                errBox.textContent = result.error;
                return;
            }
            overlay.remove();
            onUploaded(result.nav_image_url);
        } catch (err) {
            console.error(err);
            errBox.textContent = `Upload failed: ${err.message} — is picking_api.py running and reachable at ${PICKING_API_URL}?`;
        } finally {
            uploadBtn.disabled = false;
            uploadBtn.textContent = 'Upload';
        }
    });
}

// ----------------------------------------------------------------
// Balance Qty — redistribute a card's shared inventory across every
// listing that currently offers it, including ones with no
// listing_templates row at all. Reads/writes platform_listings directly
// (LEFT-JOIN-style lookup against listing_templates just for a display
// name) rather than going through resolve_listing_prices()/the roster —
// same reasoning as revise_single_variation_qty() on the backend: this
// needs to work for listings that were never onboarded into a template.
// ----------------------------------------------------------------

// Evenly split totalInventory across rows (by platform_listings.id), giving
// any remainder to the leading rows. Shared by the single-card and
// group-level Balance flows so both compute a split identically.
function evenSplitQty(rows, totalInventory) {
    const n = rows.length;
    const base = Math.floor(totalInventory / n);
    const remainder = totalInventory - base * n;
    return new Map(rows.map((r, i) => [r.id, base + (i < remainder ? 1 : 0)]));
}

// Formats a {old_qty,new_qty,old_price,new_price} result (or the local
// newQty/newPrice we sent, as a fallback when the backend didn't echo
// them back) into one detail string covering whichever of qty/price
// actually changed. Shared by both push helpers below.
function qtyPriceDetail(oldQty, newQty, oldPrice, newPrice) {
    const parts = [`qty ${oldQty ?? 0} → ${newQty}`];
    if (newPrice != null) parts.push(`price ${formatPrice(oldPrice)} → ${formatPrice(newPrice)}`);
    return parts.join(', ');
}

// Push one listing's new quantity/price to eBay via the Picking API and
// normalize the outcome to {listingId, ok, detail}. Shared by the
// single-card and group-level Balance flows so both apply/report changes
// identically. newPrice is optional — omit/null leaves the live price
// untouched, same as before this parameter existed.
async function pushQtyChange(row, newQty, newPrice) {
    try {
        const resp = await fetch(`${PICKING_API_URL}/api/revise-variation-qty`, {
            method: 'POST',
            headers: { 'x-picking-token': PICKING_API_TOKEN, 'content-type': 'application/json' },
            body: JSON.stringify({ platform_listing_id: row.id, new_qty: newQty, new_price: newPrice ?? null, account_num: state.accountNum, dry_run: false }),
        });
        if (!resp.ok) {
            const detail = await resp.text().catch(() => '');
            throw new Error(`${resp.status} ${detail}`);
        }
        const result = await resp.json();
        return {
            listingId: row.listing_id, ok: !result.error,
            detail: result.error || qtyPriceDetail(result.old_qty ?? row.quantity_listed, newQty, result.old_price ?? row.pushed_price, result.new_price ?? newPrice),
        };
    } catch (err) {
        return { listingId: row.listing_id, ok: false, detail: err.message };
    }
}

// Push MULTIPLE variations' new quantities/prices for ONE listing in a
// single live eBay call (one ReviseFixedPriceItem instead of one per
// variation). Used by the group-level Balance flow, where several cards
// in a group can share the same listing — batching by listing_id here is
// what keeps that flow at one push per listing instead of one push per
// (card, listing) pair. `changes` is [{row, newQty, newPrice}, ...] all
// sharing listingId; returns one {listingId, plId, ok, detail} per input
// change.
async function pushQtyChangeBatch(listingId, changes) {
    try {
        const resp = await fetch(`${PICKING_API_URL}/api/revise-variation-qty-batch`, {
            method: 'POST',
            headers: { 'x-picking-token': PICKING_API_TOKEN, 'content-type': 'application/json' },
            body: JSON.stringify({
                listing_id: listingId,
                changes: changes.map(({ row, newQty, newPrice }) => ({ platform_listing_id: row.id, new_qty: newQty, new_price: newPrice ?? null })),
                account_num: state.accountNum,
                dry_run: false,
            }),
        });
        if (!resp.ok) {
            const detail = await resp.text().catch(() => '');
            throw new Error(`${resp.status} ${detail}`);
        }
        const result = await resp.json();
        const byPlId = Object.fromEntries((result.results || []).map(r => [r.platform_listing_id, r]));
        return changes.map(({ row, newQty, newPrice }) => {
            const r = byPlId[row.id];
            if (!r) return { listingId, plId: row.id, ok: false, detail: 'no result returned for this listing' };
            return {
                listingId, plId: row.id, ok: !!r.revised,
                detail: r.error || qtyPriceDetail(r.old_qty ?? row.quantity_listed, r.new_qty ?? newQty, r.old_price ?? row.pushed_price, r.new_price ?? newPrice),
            };
        });
    } catch (err) {
        return changes.map(({ row }) => ({ listingId, plId: row.id, ok: false, detail: err.message }));
    }
}

// Table markup for one variant's live listings + editable qty/price
// inputs. Shared by the single-card and group-level Balance flows.
// rosterRowIdByPlId (platform_listing_id -> listing_card_assignments.id)
// is only used to decide whether a price edit here can also be saved as
// a manual_price pin (see Apply handlers below) — a live variation
// adopted outside this app's roster has no row to pin to, so its price
// input is flagged instead of silently pretending it'll stick.
function balanceRowsTableHTML(rows, templateNameByListingId, rosterRowIdByPlId) {
    return `
        <table style="margin-bottom:10px;">
            <thead><tr><th>Listing</th><th style="width:90px;">Qty</th><th style="width:90px;">List price</th></tr></thead>
            <tbody>
                ${rows.map(r => `
                    <tr>
                        <td>
                            <div>${escapeHtml(templateNameByListingId[r.listing_id] || '(no template)')}${r.status === 'out_of_stock' ? ' <span style="color:var(--warning, var(--text-secondary)); font-size:11px;">(out of stock)</span>' : ''}</div>
                            <div style="font-size:11px; color:var(--text-secondary);">${escapeHtml(r.listing_id)}${r.account ? ` · ${escapeHtml(r.account)}` : ''}</div>
                        </td>
                        <td><input type="number" min="0" class="lp-balance-qty-input" data-pl-id="${r.id}" value="${r.quantity_listed ?? 0}" style="width:70px;" /></td>
                        <td><input type="number" step="0.01" min="0.01" class="lp-balance-price-input" data-pl-id="${r.id}"
                                   value="${r.pushed_price ?? ''}" placeholder="none"
                                   title="${rosterRowIdByPlId[r.id] ? '' : 'Not on any roster — price pushes live but won’t be pinned'}"
                                   style="width:80px; ${rosterRowIdByPlId[r.id] ? '' : 'border-color:var(--warning);'}" /></td>
                    </tr>
                `).join('')}
            </tbody>
        </table>
    `;
}

async function openBalanceQtyModal(container, body, variantId, cardLabelText, rowId) {
    const root = body.querySelector('#lp-modal-root');
    root.innerHTML = `
        <div style="position:fixed; inset:0; background:rgba(0,0,0,0.5); display:flex; align-items:center; justify-content:center; z-index:100;">
            <div style="background:var(--bg-secondary); border:1px solid var(--border); border-radius:8px; padding:20px; width:520px; max-width:90vw; max-height:85vh; overflow-y:auto;">
                <h3 style="margin:0 0 4px;">Balance Qty — ${escapeHtml(cardLabelText)}</h3>
                <p id="lp-balance-loading" style="color:var(--text-secondary); font-size:12px;">Loading listings...</p>
                <div id="lp-balance-body"></div>
            </div>
        </div>
    `;

    const [{ data: invRows, error: invErr }, { data: plRows, error: plErr }] = await Promise.all([
        supabase.from('inventory').select('quantity, quantity_sold').eq('variant_id', variantId).eq('is_graded', false),
        // 'active' AND 'out_of_stock' — an OOS listing is still live on eBay
        // (revise_single_variation_qty can still find and update its
        // variation), it just currently shows 0. Excluding it here meant a
        // listing that sold out silently dropped out of the balance pool
        // and could never receive a fair share back on a later "Evenly
        // split" — 'delisted' is the only status genuinely excluded, since
        // that variation isn't live on eBay at all anymore to revise.
        supabase.from('platform_listings').select('id, platform, listing_id, account, quantity_listed, pushed_price, external_id, status')
            .eq('variant_id', variantId).in('status', ['active', 'out_of_stock']).order('listing_id'),
    ]);
    if (invErr || plErr) {
        root.querySelector('#lp-balance-loading').textContent = `Failed to load: ${(invErr || plErr).message}`;
        return;
    }

    const totalInventory = (invRows || []).reduce((sum, r) => sum + (r.quantity - (r.quantity_sold || 0)), 0);
    const rows = plRows || [];

    if (!rows.length) {
        root.querySelector('#lp-balance-loading').textContent = 'No live listings currently offer this card — nothing to balance yet.';
        return;
    }

    const listingIds = [...new Set(rows.map(r => r.listing_id))];
    const [{ data: templates }, { data: rosterRows }] = await Promise.all([
        supabase.from('listing_templates').select('listing_id, name').in('listing_id', listingIds),
        // Resolves each platform_listings row back to its owning roster row
        // (if any) so a price edit here can also be saved as that row's
        // manual_price pin — see the Apply handler below. A live variation
        // adopted outside this app's roster (importer.ebay_pushprices
        // .adopt_untracked_live_variations) may have no roster row at all.
        supabase.from('listing_card_assignments').select('id, platform_listing_id').in('platform_listing_id', rows.map(r => r.id)),
    ]);
    const templateNameByListingId = Object.fromEntries((templates || []).map(t => [t.listing_id, t.name]));
    const rosterRowIdByPlId = Object.fromEntries((rosterRows || []).map(r => [r.platform_listing_id, r.id]));

    root.querySelector('#lp-balance-loading').remove();
    renderBalanceQtyBody(root, container, rows, totalInventory, templateNameByListingId, rosterRowIdByPlId, rowId);
}

function renderBalanceQtyBody(root, container, rows, totalInventory, templateNameByListingId, rosterRowIdByPlId, rowId) {
    const bodyEl = root.querySelector('#lp-balance-body');
    bodyEl.innerHTML = `
        <p style="font-size:12px; color:var(--text-secondary); margin:8px 0;">
            Total inventory: <strong>${totalInventory}</strong> — currently split across ${rows.length} live listing(s).
        </p>
        ${balanceRowsTableHTML(rows, templateNameByListingId, rosterRowIdByPlId)}
        <div id="lp-balance-total-note" style="font-size:12px; margin-bottom:10px;"></div>
        <div id="lp-balance-error" style="color:var(--danger); font-size:12px; margin-bottom:10px;"></div>
        <div id="lp-balance-results" style="font-size:12px; margin-bottom:10px;"></div>
        <div style="display:flex; justify-content:space-between; gap:8px;">
            <button type="button" class="btn" id="lp-balance-even-btn">Evenly split</button>
            <div style="display:flex; gap:8px;">
                <button type="button" class="btn" id="lp-balance-cancel">Close</button>
                <button type="button" class="btn btn-primary" id="lp-balance-apply">Apply</button>
            </div>
        </div>
    `;

    const updateTotalNote = () => {
        const inputs = [...bodyEl.querySelectorAll('.lp-balance-qty-input')];
        const sum = inputs.reduce((s, el) => s + (parseInt(el.value, 10) || 0), 0);
        const note = bodyEl.querySelector('#lp-balance-total-note');
        note.textContent = `Entered total: ${sum} / ${totalInventory} in stock`;
        note.style.color = sum > totalInventory ? 'var(--danger)' : 'var(--text-secondary)';
    };
    bodyEl.querySelectorAll('.lp-balance-qty-input').forEach(el => el.addEventListener('input', updateTotalNote));
    updateTotalNote();

    bodyEl.querySelector('#lp-balance-even-btn').addEventListener('click', () => {
        const shares = evenSplitQty(rows, totalInventory);
        rows.forEach(r => {
            const input = bodyEl.querySelector(`.lp-balance-qty-input[data-pl-id="${r.id}"]`);
            if (input) input.value = shares.get(r.id);
        });
        updateTotalNote();
    });

    root.querySelector('#lp-balance-cancel').addEventListener('click', () => {
        root.innerHTML = '';
    });

    bodyEl.querySelector('#lp-balance-apply').addEventListener('click', async () => {
        const errBox = bodyEl.querySelector('#lp-balance-error');
        const resultsBox = bodyEl.querySelector('#lp-balance-results');
        errBox.textContent = '';
        resultsBox.innerHTML = '';

        const sum = [...bodyEl.querySelectorAll('.lp-balance-qty-input')]
            .reduce((s, el) => s + (parseInt(el.value, 10) || 0), 0);
        if (sum > totalInventory) {
            errBox.textContent = `Entered total (${sum}) exceeds actual stock (${totalInventory}) — reduce before applying.`;
            return;
        }

        const changes = rows
            .map(r => {
                const qtyInput = bodyEl.querySelector(`.lp-balance-qty-input[data-pl-id="${r.id}"]`);
                const priceInput = bodyEl.querySelector(`.lp-balance-price-input[data-pl-id="${r.id}"]`);
                const newQty = parseInt(qtyInput.value, 10) || 0;
                const priceRaw = priceInput.value.trim();
                const priceEntered = priceRaw === '' ? null : parseFloat(priceRaw);
                const qtyChanged = newQty !== (r.quantity_listed ?? 0);
                const priceChanged = priceEntered !== (r.pushed_price ?? null);
                return { row: r, newQty, newPrice: priceChanged ? priceEntered : null, qtyChanged, priceChanged };
            })
            .filter(({ qtyChanged, priceChanged }) => qtyChanged || priceChanged);

        if (!changes.length) {
            errBox.textContent = 'Nothing changed.';
            return;
        }

        const summary = changes.map(({ row, newQty, newPrice, qtyChanged, priceChanged }) => {
            const parts = [];
            if (qtyChanged) parts.push(`qty ${row.quantity_listed ?? 0} → ${newQty}`);
            if (priceChanged) parts.push(`price ${formatPrice(row.pushed_price)} → ${formatPrice(newPrice)}`);
            return `${templateNameByListingId[row.listing_id] || row.listing_id}: ${parts.join(', ')}`;
        }).join('\n');
        const hasPriceChange = changes.some(c => c.priceChanged);
        if (!window.confirm(`This will send live ${hasPriceChange ? 'quantity/price' : 'quantity'} changes to ${changes.length} eBay listing(s):\n\n${summary}\n\nContinue?`)) return;

        const applyBtn = bodyEl.querySelector('#lp-balance-apply');
        applyBtn.disabled = true;
        applyBtn.textContent = 'Applying...';

        const results = [];
        for (const { row, newQty, newPrice, priceChanged } of changes) {
            // Save the pin FIRST so it never disagrees with what actually
            // goes live — if this fails, skip pushing so the pin and the
            // live price can't drift apart.
            if (priceChanged) {
                const rosterRowId = rosterRowIdByPlId[row.id];
                if (rosterRowId) {
                    const { error } = await supabase.from('listing_card_assignments')
                        .update({ manual_price: newPrice }).eq('id', rosterRowId);
                    if (error) {
                        results.push({ listingId: row.listing_id, ok: false, detail: `failed to save price pin: ${error.message}` });
                        continue;
                    }
                }
            }
            results.push(await pushQtyChange(row, newQty, priceChanged ? newPrice : null));
        }

        resultsBox.innerHTML = results.map(r => `
            <div style="color:${r.ok ? 'var(--success)' : 'var(--danger)'};">
                ${r.ok ? '✓' : '✗'} ${escapeHtml(templateNameByListingId[r.listingId] || r.listingId)}: ${escapeHtml(r.detail)}
            </div>
        `).join('');

        applyBtn.disabled = false;
        applyBtn.textContent = 'Apply';

        if (results.every(r => r.ok)) {
            setTimeout(async () => {
                root.innerHTML = '';
                await refreshRowDerivedCells(container, rowId);
            }, 1200);
        }
    });
}

// ----------------------------------------------------------------
// Group-level Balance Qty — runs the same per-variant balance as
// openBalanceQtyModal/renderBalanceQtyBody above, independently for every
// card in a listing_card_groups group, in one combined modal. Inventory is
// never pooled across different variants (that isn't meaningful — different
// cards aren't interchangeable); each variant's own stock is still only
// split across that variant's own live listings, same math and same push
// path (evenSplitQty/pushQtyChange), just batched into one review/apply
// step instead of one modal per card row.
// ----------------------------------------------------------------

async function openGroupBalanceQtyModal(container, body, groupId, groupName) {
    const root = body.querySelector('#lp-modal-root');
    root.innerHTML = `
        <div style="position:fixed; inset:0; background:rgba(0,0,0,0.5); display:flex; align-items:center; justify-content:center; z-index:100;">
            <div style="background:var(--bg-secondary); border:1px solid var(--border); border-radius:8px; padding:20px; width:640px; max-width:90vw; max-height:85vh; overflow-y:auto;">
                <h3 style="margin:0 0 4px;">Balance Group — ${escapeHtml(groupName)}</h3>
                <p id="lp-group-balance-loading" style="color:var(--text-secondary); font-size:12px;">Loading listings...</p>
                <div id="lp-group-balance-body"></div>
            </div>
        </div>
    `;

    const groupRows = state.resolvedRows.filter(r => r.group_id === groupId);
    const variantIds = [...new Set(groupRows.map(r => r.variant_id))];
    const cardLabelByVariantId = Object.fromEntries(groupRows.map(r => [r.variant_id, cardLabel(r)]));

    if (!variantIds.length) {
        root.querySelector('#lp-group-balance-loading').textContent = 'No cards in this group — nothing to balance.';
        return;
    }

    const [{ data: invRows, error: invErr }, { data: plRows, error: plErr }] = await Promise.all([
        supabase.from('inventory').select('variant_id, quantity, quantity_sold').in('variant_id', variantIds).eq('is_graded', false),
        supabase.from('platform_listings').select('id, variant_id, platform, listing_id, account, quantity_listed, pushed_price, external_id, status')
            .in('variant_id', variantIds).in('status', ['active', 'out_of_stock']).order('listing_id'),
    ]);
    if (invErr || plErr) {
        root.querySelector('#lp-group-balance-loading').textContent = `Failed to load: ${(invErr || plErr).message}`;
        return;
    }

    const invByVariant = {};
    for (const r of invRows || []) (invByVariant[r.variant_id] ??= []).push(r);
    const plByVariant = {};
    for (const r of plRows || []) (plByVariant[r.variant_id] ??= []).push(r);

    const sections = variantIds
        .map(vid => ({
            variantId: vid,
            cardLabel: cardLabelByVariantId[vid],
            totalInventory: (invByVariant[vid] || []).reduce((sum, r) => sum + (r.quantity - (r.quantity_sold || 0)), 0),
            rows: plByVariant[vid] || [],
        }))
        .filter(s => s.rows.length); // no live listings for this variant — nothing to balance, omit it

    if (!sections.length) {
        root.querySelector('#lp-group-balance-loading').textContent = 'No live listings currently offer any card in this group — nothing to balance yet.';
        return;
    }

    const listingIds = [...new Set(sections.flatMap(s => s.rows.map(r => r.listing_id)))];
    const allPlIds = sections.flatMap(s => s.rows.map(r => r.id));
    const [{ data: templates }, { data: rosterRows }] = await Promise.all([
        supabase.from('listing_templates').select('listing_id, name').in('listing_id', listingIds),
        // Same purpose as the single-card modal's rosterRowIdByPlId — lets a
        // price edit here also be saved as that row's manual_price pin.
        supabase.from('listing_card_assignments').select('id, platform_listing_id').in('platform_listing_id', allPlIds),
    ]);
    const templateNameByListingId = Object.fromEntries((templates || []).map(t => [t.listing_id, t.name]));
    const rosterRowIdByPlId = Object.fromEntries((rosterRows || []).map(r => [r.platform_listing_id, r.id]));

    root.querySelector('#lp-group-balance-loading').remove();
    renderGroupBalanceQtyBody(root, container, groupRows, sections, templateNameByListingId, rosterRowIdByPlId);
}

function renderGroupBalanceQtyBody(root, container, groupRows, sections, templateNameByListingId, rosterRowIdByPlId) {
    const bodyEl = root.querySelector('#lp-group-balance-body');

    const sectionHTML = (s) => `
        <div class="lp-group-balance-section" data-variant-id="${s.variantId}" style="margin-bottom:16px; padding-bottom:12px; border-bottom:1px solid var(--border);">
            <p style="font-size:13px; margin:0 0 6px;"><strong>${escapeHtml(s.cardLabel)}</strong>
                <span style="color:var(--text-secondary); font-size:12px;"> — Owned ${s.totalInventory}, Listed ${s.rows.reduce((sum, r) => sum + (r.quantity_listed ?? 0), 0)}</span>
            </p>
            ${balanceRowsTableHTML(s.rows, templateNameByListingId, rosterRowIdByPlId)}
            <div class="lp-group-balance-total-note" style="font-size:12px;"></div>
        </div>
    `;

    bodyEl.innerHTML = `
        <div style="display:flex; justify-content:flex-end; margin-bottom:10px;">
            <button type="button" class="btn" id="lp-group-balance-even-btn">Balance</button>
        </div>
        ${sections.map(sectionHTML).join('')}
        <div id="lp-group-balance-error" style="color:var(--danger); font-size:12px; margin-bottom:10px;"></div>
        <div id="lp-group-balance-results" style="font-size:12px; margin-bottom:10px;"></div>
        <div style="display:flex; justify-content:flex-end; gap:8px;">
            <button type="button" class="btn" id="lp-group-balance-cancel">Close</button>
            <button type="button" class="btn btn-primary" id="lp-group-balance-confirm">Confirm</button>
        </div>
    `;

    const sectionEl = (s) => bodyEl.querySelector(`.lp-group-balance-section[data-variant-id="${s.variantId}"]`);

    const updateSectionNote = (s) => {
        const el = sectionEl(s);
        const inputs = [...el.querySelectorAll('.lp-balance-qty-input')];
        const sum = inputs.reduce((acc, input) => acc + (parseInt(input.value, 10) || 0), 0);
        const note = el.querySelector('.lp-group-balance-total-note');
        note.textContent = `Entered total: ${sum} / ${s.totalInventory} in stock`;
        note.style.color = sum > s.totalInventory ? 'var(--danger)' : 'var(--text-secondary)';
    };
    sections.forEach(s => {
        sectionEl(s).querySelectorAll('.lp-balance-qty-input').forEach(el => el.addEventListener('input', () => updateSectionNote(s)));
        updateSectionNote(s);
    });

    bodyEl.querySelector('#lp-group-balance-even-btn').addEventListener('click', () => {
        sections.forEach(s => {
            const shares = evenSplitQty(s.rows, s.totalInventory);
            const el = sectionEl(s);
            s.rows.forEach(r => {
                const input = el.querySelector(`.lp-balance-qty-input[data-pl-id="${r.id}"]`);
                if (input) input.value = shares.get(r.id);
            });
            updateSectionNote(s);
        });
    });

    root.querySelector('#lp-group-balance-cancel').addEventListener('click', () => {
        root.innerHTML = '';
    });

    bodyEl.querySelector('#lp-group-balance-confirm').addEventListener('click', async () => {
        const errBox = bodyEl.querySelector('#lp-group-balance-error');
        const resultsBox = bodyEl.querySelector('#lp-group-balance-results');
        errBox.textContent = '';
        resultsBox.innerHTML = '';

        const overStock = sections.filter(s => {
            const el = sectionEl(s);
            const sum = [...el.querySelectorAll('.lp-balance-qty-input')].reduce((acc, input) => acc + (parseInt(input.value, 10) || 0), 0);
            return sum > s.totalInventory;
        });
        if (overStock.length) {
            errBox.textContent = `Entered total exceeds actual stock for: ${overStock.map(s => s.cardLabel).join(', ')} — reduce before confirming.`;
            return;
        }

        // Flat list of every changed (variant, listing) row, tagged with
        // which card/section it belongs to (for display + row-refresh).
        const allChanges = sections.flatMap(s => {
            const el = sectionEl(s);
            return s.rows
                .map(r => {
                    const qtyInput = el.querySelector(`.lp-balance-qty-input[data-pl-id="${r.id}"]`);
                    const priceInput = el.querySelector(`.lp-balance-price-input[data-pl-id="${r.id}"]`);
                    const newQty = parseInt(qtyInput.value, 10) || 0;
                    const priceRaw = priceInput.value.trim();
                    const priceEntered = priceRaw === '' ? null : parseFloat(priceRaw);
                    const qtyChanged = newQty !== (r.quantity_listed ?? 0);
                    const priceChanged = priceEntered !== (r.pushed_price ?? null);
                    return { section: s, row: r, newQty, newPrice: priceChanged ? priceEntered : null, qtyChanged, priceChanged };
                })
                .filter(({ qtyChanged, priceChanged }) => qtyChanged || priceChanged);
        });

        if (!allChanges.length) {
            errBox.textContent = 'Nothing changed.';
            return;
        }

        // Group by listing_id — one live eBay call per LISTING covering
        // every card's change on it, not one call per (card, listing) pair.
        const changesByListing = new Map();
        for (const change of allChanges) {
            const key = change.row.listing_id;
            if (!changesByListing.has(key)) changesByListing.set(key, []);
            changesByListing.get(key).push(change);
        }

        const cardCount = new Set(allChanges.map(c => c.section.variantId)).size;
        const hasPriceChange = allChanges.some(c => c.priceChanged);
        const summary = [...changesByListing.entries()]
            .map(([listingId, changes]) => `${templateNameByListingId[listingId] || listingId}: ${changes.length} card(s) changing`)
            .join('\n');
        if (!window.confirm(`This will send live ${hasPriceChange ? 'quantity/price' : 'quantity'} changes to ${changesByListing.size} eBay listing(s), covering ${allChanges.length} card change(s) across ${cardCount} card(s):\n\n${summary}\n\nContinue?`)) return;

        const confirmBtn = bodyEl.querySelector('#lp-group-balance-confirm');
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Applying...';

        // Save price pins first (same "pin before push" ordering as the
        // single-card modal) — a change with no roster row for its
        // platform_listing_id (adopted/untracked variation) just skips the
        // pin and still pushes live.
        const pinFailures = new Set(); // row.id (platform_listing_id) whose pin failed to save
        for (const change of allChanges) {
            if (!change.priceChanged) continue;
            const rosterRowId = rosterRowIdByPlId[change.row.id];
            if (!rosterRowId) continue;
            const { error } = await supabase.from('listing_card_assignments')
                .update({ manual_price: change.newPrice }).eq('id', rosterRowId);
            if (error) pinFailures.add(change.row.id);
        }

        const allResults = []; // {listingId, plId, ok, detail}
        for (const [listingId, changes] of changesByListing) {
            const pushable = changes.filter(c => !pinFailures.has(c.row.id));
            const skipped = changes.filter(c => pinFailures.has(c.row.id))
                .map(c => ({ listingId, plId: c.row.id, ok: false, detail: 'failed to save price pin — not pushed' }));
            allResults.push(...skipped);
            if (pushable.length) allResults.push(...await pushQtyChangeBatch(listingId, pushable));
        }

        const resultByPlId = Object.fromEntries(allResults.map(r => [r.plId, r]));
        const succeededRowIds = new Set();
        for (const { section, row } of allChanges) {
            const r = resultByPlId[row.id];
            if (r && r.ok) {
                groupRows.filter(gr => gr.variant_id === section.variantId).forEach(gr => succeededRowIds.add(gr.row_id));
            }
        }

        const okCount = allResults.filter(r => r.ok).length;
        const totalCount = allResults.length;
        const allOk = okCount === totalCount;

        // Group results back by card for display, same layout as before.
        const resultsBySection = sections
            .map(s => ({
                section: s,
                results: allChanges.filter(c => c.section === s).map(c => resultByPlId[c.row.id]).filter(Boolean),
            }))
            .filter(({ results }) => results.length);

        resultsBox.innerHTML = `
            <div style="color:${allOk ? 'var(--success)' : 'var(--danger)'}; margin-bottom:6px;">
                <strong>${okCount}/${totalCount} succeeded</strong> across ${changesByListing.size} listing push(es)
            </div>
            ${resultsBySection.map(({ section, results }) => `
                <div style="margin-bottom:6px;">
                    <div style="color:var(--text-secondary);">${escapeHtml(section.cardLabel)}</div>
                    ${results.map(r => `
                        <div style="color:${r.ok ? 'var(--success)' : 'var(--danger)'}; padding-left:10px;">
                            ${r.ok ? '✓' : '✗'} ${escapeHtml(templateNameByListingId[r.listingId] || r.listingId)}: ${escapeHtml(r.detail)}
                        </div>
                    `).join('')}
                </div>
            `).join('')}
        `;

        confirmBtn.disabled = false;
        confirmBtn.textContent = 'Confirm';

        if (allOk) {
            setTimeout(async () => {
                root.innerHTML = '';
                for (const rowId of succeededRowIds) {
                    await refreshRowDerivedCells(container, rowId);
                }
            }, 1200);
        } else {
            // Leave the modal open on partial failure so the user can see
            // which listings still need a retry, same as a fully-failed
            // single-card Apply would (root.innerHTML is only cleared on
            // full success there too).
            for (const rowId of succeededRowIds) {
                await refreshRowDerivedCells(container, rowId);
            }
        }
    });
}
