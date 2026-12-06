import { db, newId, requestPersistence } from './db.js';
import { parseReceipt, joinPages } from './parser.js';
import { search } from './search.js';
import { CATEGORIES, categoryById } from './categorizer.js';
import { formatAmount, formatDate, todayISO, normalize } from './text.js';
import { h, toast, busy, dialog, sheet, pickFile } from './ui.js';
import { t, tp, locale, monthName, getLang, setLang, LANGUAGES } from './i18n.js';
import { icon } from './icons.js';
import * as drive from './drive.js';
import * as lock from './lock.js';
import {
  WARRANTY_OPTIONS, defaultWarranty, warrantyEnd, daysLeft, expiringWarranties, formatLeft, inWarranty,
  findDuplicate, budgetStatus, EMPTY_FILTER, isFilterActive, applyFilter, allTags,
  effectiveTotal, returnedAmount, priceHistory, detectRecurring,
} from './features.js';

const APP_VERSION = '0.3';
const $app = document.getElementById('app');
const DOC_ACCEPT = 'application/pdf,image/*,.pdf,.eml,.html,.htm,.txt,.isdoc,.xml,message/rfc822,text/plain,text/html';
const AUTO_FIELDS = ['merchant', 'ico', 'date', 'total', 'currency', 'category', 'items', 'invoiceNumber', 'warrantyMonths'];

const state = {
  receipts: [],
  query: '',
  category: null,
  view: 'home',
  current: null,
  draft: null,
  statsMonth: todayISO().slice(0, 7),
  filter: { ...EMPTY_FILTER },
  budgets: {},
  userName: '',
  syncStatus: '',
};

/** Vykreslí obsah stránky. (Nativní replaceChildren by z null udělal text „null“.) */
function mount(...nodes) {
  $app.replaceChildren(...nodes.flat(Infinity).filter((n) => n != null && n !== false));
}

// ---------- Data ----------

/** Starší účtenky měly jen jeden soubor (fileId) – převod na seznam stran. */
function migrate(r) {
  if (!r.files) {
    r.files = r.fileId ? [{ id: r.fileId, type: r.fileType, driveFileId: r.driveFileId, thumb: r.thumb }] : [];
    delete r.fileId; delete r.fileType; delete r.driveFileId;
  }
  return r;
}

async function load() {
  state.receipts = (await db.allReceipts()).map(migrate).sort(byDateDesc);
  state.budgets = (await db.getMeta('budgets')) || {};
  state.userName = (await db.getMeta('userName')) || '';
}

function byDateDesc(a, b) {
  return (b.date || '').localeCompare(a.date || '') || (b.createdAt || 0) - (a.createdAt || 0);
}

// ---------- Navigace ----------

function go(view, data = {}, push = true) {
  Object.assign(state, { view }, data);
  if (push) history.pushState({ view, id: state.current?.id }, '');
  render();
  window.scrollTo(0, 0);
}

function switchTab(view) {
  if (state.view === view) { window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
  history.replaceState({ view }, '');
  go(view, {}, false);
}

window.addEventListener('popstate', async (e) => {
  const s = e.state || { view: 'home' };
  if (state.view === 'edit' && state.draft) {
    const d = state.draft;
    if (d._dirty || d.isNew) {
      const ok = await dialog({
        title: d.isNew ? t('Zahodit účtenku?') : t('Zahodit změny?'),
        text: d.isNew ? t('Účtenka ještě není uložená.') : t('Neuložené úpravy se ztratí.'),
        buttons: [{ label: t('Zahodit'), value: true, style: 'danger' }, { label: t('Pokračovat v úpravách'), value: false, style: 'plain' }],
      });
      if (!ok) { history.pushState({ view: 'edit' }, ''); return; }
    }
    discardDraftFiles(d);
    state.draft = null;
  }
  const current = s.id ? state.receipts.find((r) => r.id === s.id) : null;
  go(s.view === 'edit' ? 'home' : s.view, { current }, false);
});

function discardDraftFiles(d) {
  for (const f of d._added || []) db.deleteFile(f);
}

// ---------- Přidání účtenky ----------

function addOptions(draft = null) {
  const then = (files) => files.length && handleFiles(files, draft);
  return [
    { icon: icon('camera'), label: t('Vyfotit účtenku'), hint: t('Fotoaparát'), action: () => pickFile({ accept: 'image/*', capture: 'environment' }).then(then) },
    { icon: icon('image'), label: t('Vybrat z fotek'), hint: t('Více fotek = jedna dlouhá účtenka'), action: () => pickFile({ accept: 'image/*', multiple: true }).then(then) },
    { icon: icon('file'), label: t('Soubor'), hint: t('PDF, faktura, e-mail (.eml), ISDOC'), action: () => pickFile({ accept: DOC_ACCEPT, multiple: !!draft }).then(then) },
    ...(draft ? [] : [
      { icon: icon('paste'), label: t('Vložit text z e-mailu'), hint: t('Zkopírujte text potvrzení a vložte'), action: pasteText },
      { icon: icon('pen'), label: t('Zadat ručně'), action: () => startDraft() },
    ]),
  ];
}

function openAddSheet() {
  sheet(t('Přidat účtenku'), addOptions());
}

function emptyDraft() {
  return {
    id: newId(), createdAt: Date.now(), isNew: true, files: [], pageTexts: [], rawText: '',
    merchant: '', ico: '', invoiceNumber: '', date: todayISO(), total: null, currency: 'CZK',
    category: 'ostatni', items: [], note: '', tags: [], warrantyMonths: 0, recurring: false, returnedAll: false,
    addedBy: state.userName || '', _touched: new Set(), _added: [], _removed: [],
  };
}

function startDraft(d = emptyDraft()) {
  state.draft = d;
  go('edit');
}

/** Zpracuje soubory (fotky, PDF…) a přidá je jako strany nové nebo rozpracované účtenky. */
async function handleFiles(files, draft = null) {
  const d = draft || emptyDraft();
  let added = 0;
  for (const [i, file] of files.entries()) {
    const label = files.length > 1 ? ` (${i + 1}/${files.length})` : '';
    const res = await processWithQualityCheck(file, label);
    if (!res) continue;
    const id = newId();
    await db.putFile(id, res.blob);
    d._added.push(id);
    d.files.push({ id, type: res.type, thumb: res.thumb });
    d.pageTexts.push(res.text || '');
    if (res.structured) d._structured = res.structured.parsed;
    added++;
  }
  busy();
  if (!added) { if (!draft) toast(t('Nic nebylo přidáno')); return; }
  applyParse(d);
  if (draft) { d._dirty = true; render(); toast(added > 1 ? t("Přidáno částí: {0}", [added]) : t('Část přidána')); }
  else startDraft(d);
}

async function processWithQualityCheck(file, label = '', force = false) {
  const { processFile, QualityError } = await import('./ocr.js');
  try {
    busy(t('Načítám') + label + '…');
    return await processFile(file, (m) => busy(m + label), { force });
  } catch (e) {
    busy();
    if (!(e instanceof QualityError)) {
      console.error(e);
      toast(t('Soubor se nepodařilo zpracovat: ') + e.message, 5000);
      return null;
    }
    const choice = await dialog({
      icon: e.reason === 'dark' ? '🌙' : '🔍',
      title: e.reason === 'dark' ? t('Fotka je moc tmavá') : t('Fotka není dost ostrá'),
      text: e.message,
      buttons: [
        { label: t('Vyfotit znovu'), style: 'primary', value: () => pickFile({ accept: 'image/*', capture: 'environment' }) },
        { label: t('Použít i tak'), value: 'force' },
        { label: t('Zrušit'), value: null, style: 'plain' },
      ],
    });
    if (choice === 'force') return processWithQualityCheck(file, label, true);
    if (Array.isArray(choice) && choice[0]) return processWithQualityCheck(choice[0], label);
    return null;
  }
}

/** Z textu všech stran doplní údaje – ty, které uživatel ručně neměnil. */
function applyParse(d) {
  d.rawText = joinPages(d.pageTexts);
  const p = d._structured || parseReceipt(d.rawText);
  // u více fotek mohou být na hranici stejné položky dvakrát
  if (!d._structured && d.pageTexts.length > 1) {
    p.items = p.items.filter((it, i, arr) => i === 0 || it.name !== arr[i - 1].name || it.price !== arr[i - 1].price);
  }
  for (const f of AUTO_FIELDS) {
    if (d._touched.has(f)) continue;
    if (f === 'date') { d.date = p.date || d.date || todayISO(); d.dateGuessed = !p.date; continue; }
    if (f === 'warrantyMonths') { d.warrantyMonths = defaultWarranty(d.category); continue; }
    if (p[f] != null && p[f] !== '') d[f] = p[f];
  }
}

async function pasteText() {
  let clip = '';
  try { clip = (await navigator.clipboard?.readText?.()) || ''; } catch { /* bez oprávnění */ }
  const ta = h('textarea', { rows: 9, class: 'paste-area', placeholder: t('Sem vložte text potvrzení objednávky nebo účtenky z e-mailu…') }, clip);
  const text = await dialog({
    icon: '📋',
    title: t('Vložit text z e-mailu'),
    text: t('V e-mailu podržte prst na textu, zvolte Vybrat vše a Kopírovat, pak ho vložte sem.'),
    content: ta,
    buttons: [{ label: t('Rozpoznat'), style: 'primary', value: () => ta.value }, { label: t('Zrušit'), value: null, style: 'plain' }],
  });
  if (!text?.trim()) return;
  const d = emptyDraft();
  const id = newId();
  await db.putFile(id, new Blob([text], { type: 'text/plain' }));
  d._added.push(id);
  d.files.push({ id, type: 'text/plain', thumb: null });
  d.pageTexts.push(text);
  applyParse(d);
  startDraft(d);
}

// ---------- Záloha na Google Disk ----------

let syncing = false;
async function markDirtyAndSync() {
  await db.setMeta('driveDirty', true);
  trySync();
}

async function trySync({ interactive = false, pull = false } = {}) {
  if (syncing || !(await drive.isConnected())) { renderSyncBar(); return; }
  if (!navigator.onLine) { state.syncStatus = 'offline'; renderSyncBar(); return; }
  try {
    if (!(await drive.hasValidToken())) {
      if (!interactive) { state.syncStatus = (await db.getMeta('driveDirty')) ? 'login' : ''; renderSyncBar(); return; }
      await drive.connect({ silent: true });
    }
    if (!interactive && !pull && !(await db.getMeta('driveDirty'))) return;
    syncing = true;
    state.syncStatus = 'syncing';
    renderSyncBar();
    const { makeThumb } = await import('./ocr.js');
    const res = await drive.sync(() => {}, makeThumb);
    state.syncStatus = 'ok';
    await load();
    // něco přibylo z jiného telefonu (domácnost) → překreslit, pokud zrovna nic neupravujeme
    if ((res.downloaded || res.removed) && state.view !== 'edit') {
      if (state.current) state.current = state.receipts.find((r) => r.id === state.current.id) || null;
      render();
    }
  } catch (e) {
    console.error(e);
    state.syncStatus = e.needsLogin ? 'login' : 'error';
    if (interactive) toast(e.message, 5000);
  } finally {
    syncing = false;
    renderSyncBar();
  }
}

function renderSyncBar() {
  const bar = document.getElementById('syncbar');
  if (!bar) return;
  bar.replaceChildren();
  const s = state.syncStatus;
  if (s === 'login' || s === 'error') {
    bar.append(h('button', { class: 'syncbar warn', onclick: () => trySync({ interactive: true }) },
      icon('cloud', 18), s === 'login' ? t('Záloha čeká – klepněte pro přihlášení ke Googlu') : t('Záloha se nepovedla – klepněte pro opakování')));
  } else if (s === 'syncing') {
    bar.append(h('div', { class: 'syncbar' }, icon('cloud', 18), t('Zálohuji na Google Disk…')));
  } else if (s === 'offline') {
    bar.append(h('div', { class: 'syncbar' }, icon('cloud', 18), t('Offline – zazálohuji, až budete online')));
  }
}
window.addEventListener('online', () => trySync());

// ---------- Společné části ----------

function tabbar() {
  const tab = (view, ic, label) => h('button', {
    class: 'tab' + (state.view === view ? ' active' : ''), onclick: () => switchTab(view), 'aria-label': label,
  }, icon(ic, 24), h('span', {}, label));
  return h('nav', { class: 'tabbar' },
    tab('home', 'receipt', t('Účtenky')),
    tab('stats', 'chart', t('Přehled')),
    h('button', { class: 'tab-add', 'aria-label': t('Přidat účtenku'), onclick: openAddSheet }, icon('plus', 30)),
    tab('share', 'share', t('Sdílet')),
    tab('settings', 'settings', t('Nastavení')));
}

function topbar(title, { back = false, right = null } = {}) {
  return h('header', { class: 'navbar' },
    back ? h('button', { class: 'nav-back', onclick: () => history.back() }, icon('back', 22), t('Zpět')) : h('span'),
    h('h1', {}, title),
    right || h('span'));
}

function monthLabel(m, withYear = true) {
  if (!m || m === 'bez data') return t('Bez data');
  const [y, mo] = m.split('-').map(Number);
  const name = monthName(mo);
  return withYear ? `${name} ${y}` : name;
}
function shiftMonth(m, delta) {
  const [y, mo] = m.split('-').map(Number);
  const d = new Date(y, mo - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
function sumCZK(list) {
  return list.reduce((s, r) => s + (r.currency === 'CZK' && r.total != null ? effectiveTotal(r) : 0), 0);
}
const czk = (v) => formatAmount(v, 'CZK');

function catBadge(c, size = '') {
  return h('span', { class: 'cat-badge ' + size, 'data-cat': c.id }, c.icon);
}

// ---------- Domů: seznam účtenek ----------

function renderHome() {
  const now = new Date();
  const thisMonth = todayISO().slice(0, 7);
  const monthList = state.receipts.filter((r) => r.date?.startsWith(thisMonth));
  const prevList = state.receipts.filter((r) => r.date?.startsWith(shiftMonth(thisMonth, -1)));
  const total = sumCZK(monthList);
  const prev = sumCZK(prevList);
  const diff = prev > 0 ? Math.round(((total - prev) / prev) * 100) : null;

  const hero = h('section', { class: 'hero' },
    h('div', { class: 'hero-label' }, t("Útrata · {0}", [getLang() === 'de' || getLang() === 'en' ? monthLabel(thisMonth, false) : monthLabel(thisMonth, false).toLowerCase()])),
    h('div', { class: 'hero-amount' }, czk(total)),
    h('div', { class: 'hero-sub' },
      tp(monthList.length, 'účtenka'),
      diff != null ? h('span', { class: 'pill' }, t("{0} {1} % oproti minulému měsíci", [diff > 0 ? '▲' : '▼', Math.abs(diff)])) : null),
    h('button', { class: 'hero-link', onclick: () => switchTab('stats') }, t('Přehled útrat'), icon('next', 16)));

  const quick = h('section', { class: 'quick' },
    addOptions().slice(0, 4).map((o) => h('button', { class: 'quick-btn', onclick: () => o.action() },
      h('span', { class: 'quick-ico' }, o.icon), h('span', {}, o.label.replace(t('Vyfotit účtenku'), t('Vyfotit')).replace(t('Vybrat z fotek'), t('Fotky')).replace(t('Vložit text z e-mailu'), t('Z e-mailu'))))));

  const results = h('div', { id: 'results' });
  const renderResults = () => results.replaceChildren(...resultNodes());
  const searchBox = h('div', { class: 'search-row' },
    h('label', { class: 'searchbox' }, icon('search', 18),
      h('input', {
        type: 'search', placeholder: t('Hledat zboží, obchod, částku…'), value: state.query, 'aria-label': t('Hledat'),
        enterkeyhint: 'search', oninput: (e) => { state.query = e.target.value; renderResults(); },
      })),
    h('button', { class: 'filter-btn' + (isFilterActive(state.filter) ? ' active' : ''), 'aria-label': t('Filtry'), onclick: openFilter }, icon('settings', 20)));

  // upozornění: končící záruky a rozpočty
  const alerts = [];
  const expiring = expiringWarranties(state.receipts, 60);
  if (expiring.length) {
    const { r, left } = expiring[0];
    alerts.push(h('button', { class: 'alert', onclick: () => go('detail', { current: r }) },
      h('span', { class: 'alert-ico' }, '🛡️'),
      h('span', { class: 'alert-txt' }, h('strong', {}, expiring.length > 1 ? t("Brzy končí záruky ({0})", [expiring.length]) : t('Brzy končí záruka')),
        h('small', {}, `${r.items?.[0]?.name || r.merchant || t('Účtenka')} – ${formatLeft(left)}`)),
      icon('next', 18)));
  }
  for (const b of budgetStatus(state.receipts, state.budgets, thisMonth).filter((x) => x.ratio >= 0.8).slice(0, 2)) {
    const c = categoryById(b.category);
    alerts.push(h('button', { class: 'alert' + (b.ratio >= 1 ? ' over' : ''), onclick: () => switchTab('stats') },
      h('span', { class: 'alert-ico' }, c.icon),
      h('span', { class: 'alert-txt' }, h('strong', {}, b.ratio >= 1 ? t("Rozpočet překročen: {0}", [c.name]) : t("Rozpočet téměř vyčerpán: {0}", [c.name])),
        h('small', {}, `${czk(b.spent)} z ${czk(b.limit)} (${Math.round(b.ratio * 100)} %)`)),
      icon('next', 18)));
  }

  const usedCats = CATEGORIES.filter((c) => state.receipts.some((r) => r.category === c.id));
  const chips = usedCats.length > 1 ? h('div', { class: 'chips' },
    h('button', { class: 'chip' + (!state.category ? ' active' : ''), onclick: () => { state.category = null; render(); } }, t('Vše')),
    usedCats.map((c) => h('button', {
      class: 'chip' + (state.category === c.id ? ' active' : ''),
      onclick: () => { state.category = state.category === c.id ? null : c.id; render(); },
    }, `${c.icon} ${c.name}`))) : null;

  mount(
    h('header', { class: 'home-head' },
      h('div', {},
        h('p', { class: 'eyebrow' }, now.toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'long' })),
        h('h1', { class: 'large-title' }, t('Účtenky')))),
    h('div', { id: 'syncbar' }),
    hero,
    alerts.length ? h('div', { class: 'alerts' }, alerts) : null,
    quick,
    state.receipts.length ? h('div', { class: 'sticky-search' }, searchBox) : null,
    chips,
    isFilterActive(state.filter) ? filterChips() : null,
    results,
    tabbar(),
  );
  renderResults();
  renderSyncBar();
}

function resultNodes() {
  if (!state.receipts.length) {
    return [h('div', { class: 'empty' },
      h('div', { class: 'empty-art' }, icon('receipt', 44)),
      h('h3', {}, t('Zatím žádné účtenky')),
      h('p', {}, t('Vyfoťte první účtenku nebo nahrajte PDF či fakturu z e-mailu. Údaje se doplní samy.')),
      h('button', { class: 'btn primary', onclick: openAddSheet }, t('Přidat první účtenku')))];
  }
  const list = applyFilter(search(state.receipts, state.query), { ...state.filter, category: state.category });
  if (!list.length) return [h('div', { class: 'empty small' }, h('p', {}, state.query ? t("Pro „{0}“ nic nenalezeno.", [state.query]) : t('Filtru neodpovídá žádná účtenka.')))];

  const nodes = [];
  const sorted = state.filter.sort !== 'new';
  if (state.query || state.category || isFilterActive(state.filter)) {
    nodes.push(h('p', { class: 'result-count' }, `${tp(list.length, 'výsledek')} · ${czk(sumCZK(list))}`));
  }
  let month = null;
  let group = null;
  if (sorted && (state.filter.sort === 'high' || state.filter.sort === 'low')) {
    nodes.push(h('div', { class: 'group' }, list.map(receiptRow)));
    return nodes;
  }
  for (const r of list) {
    const m = r.date ? r.date.slice(0, 7) : 'bez data';
    if (m !== month) {
      month = m;
      const inMonth = list.filter((x) => (x.date ? x.date.slice(0, 7) : 'bez data') === m);
      nodes.push(h('div', { class: 'group-head' }, h('span', {}, monthLabel(m)), h('span', {}, czk(sumCZK(inMonth)))));
      group = h('div', { class: 'group' });
      nodes.push(group);
    }
    group.append(receiptRow(r));
  }
  return nodes;
}

function receiptRow(r) {
  const cat = categoryById(r.category);
  const thumb = r.files?.[0]?.thumb || r.thumb;
  return h('button', { class: 'row', onclick: () => go('detail', { current: r }) },
    thumb ? h('img', { class: 'row-thumb', src: thumb, alt: '' }) : catBadge(cat),
    h('div', { class: 'row-body' },
      h('div', { class: 'row-title' }, r.merchant || t('Neznámý prodejce')),
      h('div', { class: 'row-sub' }, [formatDate(r.date), cat.name, r.files?.length > 1 ? `${r.files.length} strany` : null,
        inWarranty(r) ? '🛡️' : null, r.addedBy && r.addedBy !== state.userName ? `👤 ${r.addedBy}` : null].filter(Boolean).join(' · ')),
      state.query ? matchSnippet(r) : null),
    h('div', { class: 'row-amount' },
      r.total != null ? formatAmount(effectiveTotal(r), r.currency) : '–',
      returnedAmount(r) > 0 ? h('small', { class: 'row-returned' }, r.returnedAll ? t('vráceno') : `−${formatAmount(returnedAmount(r), r.currency)}`) : null));
}

function filterChips() {
  const f = state.filter;
  const chip = (label, clear) => h('button', { class: 'chip active removable', onclick: () => { clear(); render(); } }, label, icon('x', 14));
  const sortNames = { old: t('Od nejstarších'), high: t('Od nejdražších'), low: t('Od nejlevnějších') };
  return h('div', { class: 'chips' },
    f.from || f.to ? chip(`📅 ${f.from ? formatDate(f.from) : '…'} – ${f.to ? formatDate(f.to) : '…'}`, () => { f.from = ''; f.to = ''; }) : null,
    f.min != null || f.max != null ? chip(`💰 ${f.min ?? 0} – ${f.max ?? '∞'} Kč`, () => { f.min = null; f.max = null; }) : null,
    f.tag ? chip(`🏷️ ${f.tag}`, () => { f.tag = ''; }) : null,
    f.warranty ? chip(t('🛡️ V záruce'), () => { f.warranty = false; }) : null,
    f.sort !== 'new' ? chip(`↕ ${sortNames[f.sort]}`, () => { f.sort = 'new'; }) : null);
}

async function openFilter() {
  const f = { ...state.filter };
  const tags = allTags(state.receipts);
  const num = (v) => { const n = parseNum(v); return n == null ? null : n; };
  const inputs = {
    from: h('input', { type: 'date', value: f.from }),
    to: h('input', { type: 'date', value: f.to }),
    min: h('input', { inputmode: 'decimal', placeholder: '0', value: f.min ?? '' }),
    max: h('input', { inputmode: 'decimal', placeholder: '∞', value: f.max ?? '' }),
    tag: h('select', {}, h('option', { value: '' }, t('Všechny')), tags.map((tg) => h('option', { value: tg, selected: tg === f.tag }, tg))),
    sort: h('select', {}, [['new', t('Od nejnovějších')], ['old', t('Od nejstarších')], ['high', t('Od nejdražších')], ['low', t('Od nejlevnějších')]]
      .map(([v, l]) => h('option', { value: v, selected: v === f.sort }, l))),
    warranty: h('input', { type: 'checkbox', checked: f.warranty, class: 'switch' }),
  };
  const content = h('div', { class: 'filter-form' },
    h('div', { class: 'row2' }, field(t('Datum od'), inputs.from), field(t('Datum do'), inputs.to)),
    h('div', { class: 'row2' }, field(t('Částka od (Kč)'), inputs.min), field(t('Částka do (Kč)'), inputs.max)),
    h('div', { class: 'row2' }, field(t('Štítek'), inputs.tag), field(t('Řazení'), inputs.sort)),
    h('label', { class: 'switch-row' }, h('span', {}, t('🛡️ Jen zboží v záruce')), inputs.warranty));
  const res = await dialog({
    title: t('Filtry'),
    content,
    buttons: [
      { label: t('Použít'), style: 'primary', value: 'apply' },
      { label: t('Zrušit filtry'), value: 'clear' },
      { label: t('Zavřít'), style: 'plain', value: null },
    ],
  });
  if (res === 'clear') state.filter = { ...EMPTY_FILTER };
  else if (res === 'apply') {
    state.filter = {
      from: inputs.from.value, to: inputs.to.value, min: num(inputs.min.value), max: num(inputs.max.value),
      tag: inputs.tag.value, sort: inputs.sort.value, warranty: inputs.warranty.checked, category: null,
    };
  } else return;
  render();
}

function matchSnippet(r) {
  const tokens = normalize(state.query).split(/\s+/).filter(Boolean);
  const hit = (r.items || []).find((it) => tokens.some((tk) => normalize(it.name).includes(tk)));
  if (hit) return h('div', { class: 'row-hit' }, hit.name);
  if (r.note && tokens.some((tk) => normalize(r.note).includes(tk))) return h('div', { class: 'row-hit' }, r.note);
  return null;
}

// ---------- Přehled útrat ----------

function renderStats() {
  const m = state.statsMonth;
  const list = state.receipts.filter((r) => r.date?.startsWith(m));
  const total = sumCZK(list);

  const byCat = CATEGORIES.map((c) => ({ c, v: sumCZK(list.filter((r) => r.category === c.id)) }))
    .filter((x) => x.v > 0).sort((a, b) => b.v - a.v);
  const maxCat = Math.max(1, ...byCat.map((x) => x.v));

  const merchants = {};
  for (const r of list) if (r.currency === 'CZK' && r.total) merchants[r.merchant || t('Neznámý')] = (merchants[r.merchant || t('Neznámý')] || 0) + effectiveTotal(r);
  const budgets = budgetStatus(state.receipts, state.budgets, m);
  const recurring = detectRecurring(state.receipts);
  const recurringYear = recurring.filter((x) => x.active).reduce((s, x) => s + x.yearly, 0);
  const periodName = { week: t('týdně'), month: t('měsíčně'), quarter: t('čtvrtletně'), year: t('ročně') };
  const priceInput = h('input', { type: 'search', placeholder: t('Např. máslo, mléko, benzín…'), enterkeyhint: 'search' });
  const priceForm = h('form', { class: 'price-form', onsubmit: (e) => { e.preventDefault(); if (priceInput.value.trim()) showPriceHistory(priceInput.value.trim()); } },
    priceInput, h('button', { class: 'btn primary', type: 'submit' }, t('Porovnat')));
  const topMerchants = Object.entries(merchants).sort((a, b) => b[1] - a[1]).slice(0, 5);

  const months = Array.from({ length: 6 }, (_, i) => shiftMonth(m, i - 5));
  const monthVals = months.map((mm) => sumCZK(state.receipts.filter((r) => r.date?.startsWith(mm))));
  const maxMonth = Math.max(1, ...monthVals);

  mount(
    h('header', { class: 'home-head' }, h('div', {}, h('p', { class: 'eyebrow' }, t('Kam jdou peníze')), h('h1', { class: 'large-title' }, t('Přehled')))),
    h('div', { class: 'month-switch' },
      h('button', { class: 'icon-btn', 'aria-label': t('Předchozí měsíc'), onclick: () => { state.statsMonth = shiftMonth(m, -1); render(); } }, icon('back')),
      h('strong', {}, monthLabel(m)),
      h('button', { class: 'icon-btn', 'aria-label': t('Další měsíc'), onclick: () => { state.statsMonth = shiftMonth(m, 1); render(); } }, icon('next'))),
    h('section', { class: 'hero compact' },
      h('div', { class: 'hero-label' }, t('Celkem utraceno')),
      h('div', { class: 'hero-amount' }, czk(total)),
      h('div', { class: 'hero-sub' }, tp(list.length, 'účtenka'),
        list.length ? h('span', { class: 'pill' }, t("průměr {0}", [czk(total / Math.max(1, list.filter((r) => r.currency === 'CZK').length))])) : null)),

    h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, t('Posledních 6 měsíců')),
      h('div', { class: 'vbars', role: 'img', 'aria-label': t('Útrata za posledních 6 měsíců') },
        months.map((mm, i) => h('button', {
          class: 'vbar' + (mm === m ? ' current' : ''), title: `${monthLabel(mm)}: ${czk(monthVals[i])}`,
          onclick: () => { state.statsMonth = mm; render(); },
        },
          h('span', { class: 'vbar-val' }, monthVals[i] ? shortAmount(monthVals[i]) : ''),
          h('span', { class: 'vbar-track' }, h('span', { class: 'vbar-fill', style: { height: `${Math.max(2, (monthVals[i] / maxMonth) * 100)}%` } })),
          h('span', { class: 'vbar-label' }, monthName(Number(mm.slice(5)), 'short')))))),

    h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, t('Podle kategorií')),
      byCat.length ? h('div', { class: 'hbars' }, byCat.map(({ c, v }) => h('button', {
        class: 'hbar', title: `${c.name}: ${czk(v)}`,
        onclick: () => { state.category = c.id; state.query = ''; switchTab('home'); },
      },
        catBadge(c, 'sm'),
        h('div', { class: 'hbar-main' },
          h('div', { class: 'hbar-top' }, h('span', {}, c.name), h('strong', {}, czk(v))),
          h('div', { class: 'hbar-track' }, h('div', { class: 'hbar-fill', style: { width: `${(v / maxCat) * 100}%` } })),
          h('small', {}, `${Math.round((v / Math.max(1, total)) * 100)} %`))))) : h('p', { class: 'muted' }, t('V tomto měsíci zatím nic.'))),

    budgets.length ? h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, t('Rozpočty')),
      h('div', { class: 'hbars' }, budgets.map((b) => {
        const c = categoryById(b.category);
        return h('div', { class: 'hbar budget' + (b.ratio >= 1 ? ' over' : b.ratio >= 0.8 ? ' warn' : '') },
          catBadge(c, 'sm'),
          h('div', { class: 'hbar-main' },
            h('div', { class: 'hbar-top' }, h('span', {}, c.name), h('strong', {}, `${czk(b.spent)} / ${czk(b.limit)}`)),
            h('div', { class: 'hbar-track' }, h('div', { class: 'hbar-fill', style: { width: `${Math.min(100, b.ratio * 100)}%` } })),
            h('small', {}, b.ratio >= 1 ? t("překročeno o {0}", [czk(b.spent - b.limit)]) : t("zbývá {0}", [czk(b.limit - b.spent)]))));
      }))) : null,

    recurring.length ? h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, t('Předplatné a pravidelné platby')),
      recurringYear ? h('p', { class: 'muted small' }, t("Aktivní pravidelné platby vás stojí asi {0} ročně.", [czk(recurringYear)])) : null,
      h('ul', { class: 'rec-list' }, recurring.map((x) => h('li', { class: x.active ? '' : 'inactive' },
        h('div', {}, h('strong', {}, x.merchant), h('small', {}, `${czk(x.amount)} ${periodName[x.period]} · ${x.active ? t('další asi {0}', [formatDate(x.nextDate)]) : t('už neplatíte?')}`)),
        h('strong', {}, `${czk(x.yearly)}/rok`))))) : null,

    h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, t('Kde je to nejlevnější?')),
      h('p', { class: 'muted small' }, t('Napište název zboží a uvidíte, kolik stálo v jednotlivých obchodech.')),
      priceForm),

    topMerchants.length ? h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, t('Nejčastější obchody')),
      h('ol', { class: 'rank' }, topMerchants.map(([name, v]) => h('li', {}, h('span', {}, name), h('strong', {}, czk(v)))))) : null,
    tabbar(),
  );
}

async function showPriceHistory(name) {
  const { rows, cheapest } = priceHistory(state.receipts, name);
  const content = rows.length
    ? h('div', { class: 'price-hist' },
        cheapest.length > 1 ? h('div', { class: 'cheapest' },
          h('p', { class: 'muted small' }, t('Nejnižší cena podle obchodu')),
          cheapest.map((c, i) => h('div', { class: 'cheap-row' + (i === 0 ? ' best' : '') },
            h('span', {}, `${i === 0 ? '🏆 ' : ''}${c.merchant}`), h('strong', {}, czk(c.unit))))) : null,
        h('p', { class: 'muted small' }, t("Nákupy ({0})", [rows.length])),
        h('ul', { class: 'hist' }, rows.slice(0, 30).map((r) => h('li', {},
          h('div', {}, h('span', {}, r.name), h('small', {}, `${formatDate(r.date)} · ${r.merchant}`)),
          h('strong', {}, czk(r.unit))))))
    : h('p', { class: 'muted' }, t('Tuto položku zatím v žádné účtence nemáte.'));
  await dialog({ title: t('Cena: {0}', [name]), content, buttons: [{ label: t('Zavřít'), style: 'plain', value: null }] });
}

function shortAmount(v) {
  return new Intl.NumberFormat(locale(), { notation: 'compact', maximumFractionDigits: v >= 10000 ? 0 : 1 }).format(v);
}

// ---------- Detail ----------

async function openViewer(r) {
  const pages = [];
  for (const f of r.files || []) {
    const rec = await db.getFile(f.id);
    if (rec) pages.push(rec.blob);
  }
  if (!pages.length) { toast(t('Originál není v telefonu k dispozici.')); return; }
  const urls = [];
  const content = pages.map((blob) => {
    if (blob.type === 'text/plain') {
      const pre = h('pre', { class: 'viewer-text' });
      blob.text().then((txt) => { pre.textContent = txt; });
      return pre;
    }
    const url = URL.createObjectURL(blob);
    urls.push(url);
    return blob.type === 'application/pdf' ? h('iframe', { src: url, title: t('PDF účtenky') }) : h('img', { src: url, alt: t('Účtenka') });
  });
  const close = () => { viewer.remove(); urls.forEach((u) => URL.revokeObjectURL(u)); };
  const viewer = h('div', { class: 'viewer' },
    h('div', { class: 'viewer-scroll' }, content),
    h('button', { class: 'viewer-close', 'aria-label': t('Zavřít'), onclick: close }, icon('x')));
  document.body.append(viewer);
}

function summaryText(r) {
  const lines = [
    `🧾 ${r.merchant || t('Účtenka')}`,
    `Datum: ${formatDate(r.date) || '–'}`,
    `Celkem: ${r.total != null ? formatAmount(r.total, r.currency) : '–'}`,
  ];
  if (r.invoiceNumber) lines.push(t("Číslo dokladu: {0}", [r.invoiceNumber]));
  if (r.ico) lines.push(t("IČO: {0}", [r.ico]));
  if (r.items?.length) {
    lines.push('', t('Položky:'));
    for (const it of r.items) lines.push(`• ${it.name}${it.price != null ? ` – ${formatAmount(it.price, r.currency)}` : ''}`);
  }
  if (r.note) lines.push('', t("Poznámka: {0}", [r.note]));
  return lines.join('\n');
}

function safeName(r, i, ext) {
  const base = `uctenka-${r.date || ''}-${normalize(r.merchant || '').replace(/[^a-z0-9]+/g, '-')}`.replace(/-+$/, '');
  return `${base}${i ? '-' + (i + 1) : ''}.${ext}`;
}

/** Přeposlání účtenky přes systémové sdílení (Zprávy, Mail, WhatsApp…). */
async function forwardReceipt(r) {
  const files = [];
  for (const [i, f] of (r.files || []).entries()) {
    const rec = await db.getFile(f.id);
    if (!rec || rec.blob.type === 'text/plain') continue;
    const ext = rec.blob.type === 'application/pdf' ? 'pdf' : 'jpg';
    files.push(new File([rec.blob], safeName(r, i, ext), { type: rec.blob.type }));
  }
  const text = summaryText(r);
  const data = { title: r.merchant || t('Účtenka'), text };
  try {
    if (files.length && navigator.canShare?.({ files })) await navigator.share({ ...data, files });
    else if (navigator.share) await navigator.share(data);
    else { await navigator.clipboard.writeText(text); toast(t('Údaje zkopírovány do schránky')); }
  } catch (e) {
    if (e.name !== 'AbortError') toast(t('Sdílení se nepovedlo'));
  }
}

async function deleteReceipt(r) {
  const ok = await dialog({
    icon: '🗑️', title: t('Smazat účtenku?'), text: `${r.merchant || t('Účtenka')} ${r.total != null ? '· ' + formatAmount(r.total, r.currency) : ''}`,
    buttons: [{ label: t('Smazat'), value: true, style: 'danger' }, { label: t('Zrušit'), value: false, style: 'plain' }],
  });
  if (!ok) return;
  // záznam o smazání, aby se účtenka nevrátila z Disku / z druhého telefonu
  const deleted = (await db.getMeta('deletedIds')) || {};
  deleted[r.id] = Date.now();
  await db.setMeta('deletedIds', deleted);
  await db.deleteReceipt(r.id);
  for (const f of r.files || []) {
    await db.deleteFile(f.id);
    await drive.markDeleted(f.driveFileId);
  }
  await load();
  history.back();
  toast(t('Účtenka smazána'));
  markDirtyAndSync();
}

function renderDetail() {
  const r = state.current;
  if (!r) { go('home', {}, false); return; }
  const cat = categoryById(r.category);
  const thumbs = (r.files || []).filter((f) => f.thumb);
  const textOnly = (r.files || []).length && !thumbs.length;
  const wEnd = warrantyEnd(r);
  const wLeft = daysLeft(wEnd);
  const back = returnedAmount(r);

  mount(
    topbar('', {
      back: true,
      right: h('button', { class: 'nav-action', onclick: () => {
        state.draft = { ...structuredClone({ ...r, _idx: undefined }), _touched: new Set(AUTO_FIELDS), _added: [], _removed: [], pageTexts: [r.rawText || ''] };
        go('edit');
      } }, t('Upravit')),
    }),
    h('div', { class: 'detail' },
      h('section', { class: 'detail-hero' },
        catBadge(cat, 'lg'),
        h('h2', {}, r.merchant || t('Neznámý prodejce')),
        h('div', { class: 'detail-amount' }, r.total != null ? formatAmount(effectiveTotal(r), r.currency) : t('Částka neuvedena')),
        back > 0 ? h('div', { class: 'detail-returned' }, r.returnedAll ? t("Celý nákup vrácen ({0})", [formatAmount(r.total, r.currency)]) : t("Původně {0}, vráceno {1}", [formatAmount(r.total, r.currency), formatAmount(back, r.currency)])) : null,
        h('div', { class: 'detail-meta' }, `${formatDate(r.date) || 'bez data'} · ${cat.name}`),
        wEnd ? h('div', { class: 'warranty-badge' + (wLeft < 0 ? ' ended' : wLeft <= 60 ? ' soon' : '') },
          t("🛡️ Záruka do {0} · {1}", [formatDate(wEnd), formatLeft(wLeft)])) : null),

      thumbs.length ? h('div', { class: 'pages' },
        thumbs.map((f, i) => h('button', { class: 'page', onclick: () => openViewer(r) },
          h('img', { src: f.thumb, alt: `Strana ${i + 1}` }),
          f.type === 'application/pdf' ? h('span', { class: 'page-tag' }, 'PDF') : thumbs.length > 1 ? h('span', { class: 'page-tag' }, String(i + 1)) : null))) : null,
      textOnly ? h('button', { class: 'btn', onclick: () => openViewer(r) }, icon('file', 18), t('Zobrazit původní text')) : null,

      h('div', { class: 'actions-row' },
        h('button', { class: 'action', onclick: () => forwardReceipt(r) }, icon('send'), h('span', {}, t('Přeposlat'))),
        h('button', { class: 'action', onclick: () => openViewer(r), disabled: !(r.files || []).length }, icon('layers'), h('span', {}, t('Originál'))),
        h('button', { class: 'action danger', onclick: () => deleteReceipt(r) }, icon('trash'), h('span', {}, t('Smazat')))),

      h('section', { class: 'panel' },
        h('dl', { class: 'facts' },
          fact(t('Datum nákupu'), formatDate(r.date) || '–'),
          fact(t('Kategorie'), `${cat.icon} ${cat.name}`),
          r.invoiceNumber ? fact(t('Číslo dokladu'), r.invoiceNumber) : null,
          r.recurring ? fact(t('Platba'), t('🔁 pravidelná')) : null,
          r.addedBy ? fact(t('Přidal(a)'), r.addedBy) : null,
          r.ico ? fact(t('IČO prodejce'), r.ico) : null,
          r.tags?.length ? fact(t('Štítky'), r.tags.join(', ')) : null,
          r.note ? fact(t('Poznámka'), r.note) : null)),

      r.items?.length ? h('section', { class: 'panel' },
        h('h2', { class: 'panel-title' }, t("Položky ({0})", [r.items.length])),
        h('p', { class: 'muted small tip' }, t('Klepnutím na položku porovnáte její cenu v jiných nákupech.')),
        h('ul', { class: 'items' }, r.items.map((it) => h('li', { class: it.returned ? 'returned' : '' },
          h('button', { class: 'item-name', onclick: () => showPriceHistory(it.name) }, it.name,
            it.quantity && it.quantity !== 1 ? h('small', {}, ` ${String(it.quantity).replace('.', ',')}×`) : null,
            it.returned ? h('small', { class: 'tag-returned' }, t(' vráceno')) : null),
          h('span', { class: 'item-price' + (it.price < 0 ? ' neg' : '') }, it.price != null ? formatAmount(it.price, r.currency) : ''))))) : null,

      r.rawText ? h('details', { class: 'panel' }, h('summary', {}, t('Rozpoznaný text')), h('pre', {}, r.rawText)) : null,
      h('p', { class: 'footnote' }, (r.files || []).some((f) => f.driveFileId) ? t('☁️ Zálohováno na Google Disku') : '')),
  );
}

function fact(label, value) {
  return [h('dt', {}, label), h('dd', {}, value)];
}

// ---------- Úpravy ----------

function renderEdit() {
  const d = state.draft;
  if (!d) { go('home', {}, false); return; }
  d._touched ||= new Set();
  const touch = (f) => { d._touched.add(f); d._dirty = true; };
  const set = (k) => (e) => { d[k] = e.target.value; touch(k); };

  const itemsBox = h('div', { class: 'edit-items' });
  function renderItems() {
    itemsBox.replaceChildren(
      ...d.items.map((it, i) => h('div', { class: 'item-row' },
        h('input', { value: it.name, placeholder: t('Položka'), 'aria-label': t('Název položky'), oninput: (e) => { it.name = e.target.value; touch('items'); } }),
        h('input', { value: numText(it.price), inputmode: 'decimal', placeholder: '0,00', class: 'price', 'aria-label': t('Cena'),
          oninput: (e) => { it.price = parseNum(e.target.value); touch('items'); } }),
        h('button', {
          class: 'icon-btn subtle ret' + (it.returned ? ' on' : ''), 'aria-label': it.returned ? t('Zrušit vrácení') : t('Označit jako vrácené'), title: t('Vráceno'),
          onclick: () => { it.returned = !it.returned; touch('items'); renderItems(); },
        }, '↩'),
        h('button', { class: 'icon-btn subtle', 'aria-label': t('Odebrat položku'), onclick: () => { d.items.splice(i, 1); touch('items'); renderItems(); } }, icon('x', 18)))),
      d.items.length ? h('p', { class: 'muted small' }, t('↩ označí položku jako vrácenou – nebude se počítat do útraty.')) : null,
      h('button', { class: 'add-line', onclick: () => { d.items.push({ name: '', quantity: 1, price: null }); touch('items'); renderItems(); itemsBox.querySelector('.item-row:last-of-type input')?.focus(); } },
        icon('plus', 18), t('Přidat položku')));
  }
  renderItems();

  const pages = h('div', { class: 'pages edit' },
    d.files.map((f, i) => h('div', { class: 'page' },
      f.thumb ? h('img', { src: f.thumb, alt: `Strana ${i + 1}` }) : h('div', { class: 'page-text' }, icon('file', 26)),
      h('span', { class: 'page-tag' }, String(i + 1)),
      h('button', { class: 'page-remove', 'aria-label': t('Odebrat stranu'), onclick: () => removePage(d, i) }, icon('x', 14)))),
    h('button', { class: 'page add', onclick: () => sheet(t('Přidat další část účtenky'), addOptions(d)) },
      icon('plus', 26), h('span', {}, d.files.length ? t('Další část') : t('Přidat foto'))));

  mount(
    topbar(d.isNew ? t('Nová účtenka') : t('Upravit'), {
      back: true,
      right: h('button', { class: 'nav-action strong', onclick: saveDraft }, t('Uložit')),
    }),
    h('div', { class: 'form' },
      pages,
      d.files.length === 1 && d.files[0].type === 'image/jpeg' && d.isNew
        ? h('p', { class: 'hint' }, t('📏 Dlouhá účtenka? Vyfoťte ji po částech přes „Další část“, text se spojí.')) : null,
      d.isNew && d.rawText?.trim() ? h('p', { class: 'hint ok' }, t('✨ Údaje jsem doplnil z účtenky. Zkontrolujte je prosím.')) : null,
      d.isNew && d.files.length && !d.rawText?.trim() ? h('p', { class: 'hint warn' }, t('Text se nepodařilo přečíst. Doplňte údaje ručně.')) : null,

      h('section', { class: 'panel form-panel' },
        field(t('Prodejce'), h('input', { value: d.merchant, oninput: set('merchant'), autocomplete: 'off', placeholder: t('Např. Albert') })),
        h('div', { class: 'row2' },
          field(t('Datum nákupu'), h('input', { type: 'date', value: d.date || '', oninput: set('date') }), d.dateGuessed ? t('Datum se nenašlo – je dnešní') : null),
          field(t('Celkem'), h('input', { value: numText(d.total), inputmode: 'decimal', placeholder: '0,00', oninput: (e) => { d.total = parseNum(e.target.value); touch('total'); } }))),
        h('div', { class: 'row2' },
          field(t('Kategorie'), h('select', { onchange: (e) => {
            d.category = e.target.value;
            touch('category');
            // výchozí záruka podle kategorie, pokud ji uživatel sám neměnil
            if (!d._touched.has('warrantyMonths')) { d.warrantyMonths = defaultWarranty(d.category); render(); }
          } },
            CATEGORIES.map((c) => h('option', { value: c.id, selected: c.id === d.category }, `${c.icon} ${c.name}`)))),
          field(t('Měna'), h('select', { onchange: set('currency') },
            ['CZK', 'EUR', 'USD', 'PLN', 'GBP'].map((c) => h('option', { value: c, selected: c === d.currency }, c))))),
        h('div', { class: 'row2' },
          field(t('Číslo dokladu'), h('input', { value: d.invoiceNumber || '', oninput: set('invoiceNumber'), placeholder: t('nepovinné') })),
          field(t('IČO'), h('input', { value: d.ico || '', oninput: set('ico'), inputmode: 'numeric', placeholder: t('nepovinné') }))),
        h('div', { class: 'row2' },
          field(t('Záruka'), h('select', { onchange: (e) => { d.warrantyMonths = Number(e.target.value); touch('warrantyMonths'); } },
            WARRANTY_OPTIONS.map((m) => h('option', { value: m, selected: m === (d.warrantyMonths || 0) },
              m === 0 ? t('Bez záruky') : m < 12 ? tp(m, 'měsíc') : tp(m / 12, 'rok'))))),
          field(t('Kdo přidal'), h('input', { value: d.addedBy || '', oninput: set('addedBy'), placeholder: t('nepovinné') }))),
        h('label', { class: 'switch-row' }, h('span', {}, t('🔁 Pravidelná platba (předplatné, nájem…)')),
          h('input', { type: 'checkbox', class: 'switch', checked: !!d.recurring, onchange: (e) => { d.recurring = e.target.checked; d._dirty = true; } })),
        h('label', { class: 'switch-row' }, h('span', {}, t('↩ Celý nákup vrácen')),
          h('input', { type: 'checkbox', class: 'switch', checked: !!d.returnedAll, onchange: (e) => { d.returnedAll = e.target.checked; d._dirty = true; } }))),

      h('section', { class: 'panel form-panel' },
        field(t('Poznámka'), h('textarea', { rows: 3, placeholder: t('Např. číslo reklamace, služební nákup…'), oninput: set('note') }, d.note || '')),
        field(t('Štítky'), h('input', { value: (d.tags || []).join(', '), placeholder: t('práce, dárek, záruka (oddělte čárkou)'),
          oninput: (e) => { d.tags = e.target.value.split(',').map((tg) => tg.trim()).filter(Boolean); d._dirty = true; } }))),

      h('section', { class: 'panel form-panel' },
        h('h2', { class: 'panel-title' }, t('Položky')),
        itemsBox),
      h('button', { class: 'btn primary big', onclick: saveDraft }, t('Uložit účtenku'))),
  );
}

function removePage(d, i) {
  const [f] = d.files.splice(i, 1);
  d.pageTexts.splice(i, 1);
  if (d._added.includes(f.id)) { db.deleteFile(f.id); d._added = d._added.filter((x) => x !== f.id); }
  else d._removed.push(f);
  if (d.isNew) { d._structured = null; applyParse(d); }
  d._dirty = true;
  render();
}

function field(label, input, hint) {
  return h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), input, hint ? h('small', {}, hint) : null);
}

function numText(v) {
  return v == null ? '' : v.toFixed(2).replace('.', ',');
}
function parseNum(s) {
  const v = Number.parseFloat(String(s).replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}

async function saveDraft() {
  const d = state.draft;
  if (d.isNew) {
    const dup = findDuplicate(state.receipts, d);
    if (dup) {
      const choice = await dialog({
        icon: '👯', title: t('Tuto účtenku už asi máte'),
        text: `${dup.merchant || t('Účtenka')} · ${formatDate(dup.date)} · ${formatAmount(dup.total, dup.currency)}`,
        buttons: [
          { label: t('Přesto uložit'), value: 'save' },
          { label: t('Zahodit tuto'), value: 'discard', style: 'danger' },
          { label: t('Zpět k úpravám'), value: null, style: 'plain' },
        ],
      });
      if (choice === 'discard') { d._dirty = false; d.isNew = false; discardDraftFiles(d); state.draft = null; history.back(); return; }
      if (choice !== 'save') return;
    }
  }
  for (const f of d._removed || []) {
    await db.deleteFile(f.id);
    await drive.markDeleted(f.driveFileId);
  }
  const { isNew, _dirty, dateGuessed, _idx, _touched, _added, _removed, _structured, pageTexts, thumb, ...r } = d;
  r.rawText = joinPages(pageTexts || []);
  r.items = (r.items || []).filter((it) => it.name?.trim() || it.price != null);
  r.updatedAt = Date.now();
  await db.putReceipt(r);
  await load();
  state.draft = null;
  const saved = state.receipts.find((x) => x.id === r.id);
  if (isNew) {
    // nahradí obrazovku úprav detailem, aby „zpět“ vedlo na seznam
    history.replaceState({ view: 'detail', id: r.id }, '');
    go('detail', { current: saved }, false);
  } else {
    // úprava existující účtenky: vrátit se na její detail (je o krok zpět v historii)
    history.back();
  }
  const b = budgetStatus(state.receipts, state.budgets, (r.date || '').slice(0, 7)).find((x) => x.category === r.category);
  if (b && b.ratio >= 1) toast(t("Uloženo · rozpočet „{0}“ je překročen", [categoryById(b.category).name]), 4000);
  else if (b && b.ratio >= 0.8) toast(t("Uloženo · rozpočet „{0}“ je na {1} %", [categoryById(b.category).name, Math.round(b.ratio * 100)]), 4000);
  else toast(t('Uloženo'));
  await requestPersistence();
  markDirtyAndSync();
}

// ---------- Sdílení aplikace ----------

async function renderShare() {
  const url = location.origin + location.pathname.replace(/index\.html$/, '');
  const qr = h('div', { class: 'qr' });
  import('../vendor/qrcode/qrcode.mjs').then(({ default: qrcode }) => {
    const q = qrcode(0, 'M');
    q.addData(url);
    q.make();
    qr.append(h('img', { src: q.createDataURL(8, 2), alt: t('QR kód s odkazem na aplikaci'), width: 220, height: 220 }));
  }).catch(() => qr.append(h('p', {}, t('QR kód nejde vytvořit.'))));

  mount(
    h('header', { class: 'home-head' }, h('div', {}, h('p', { class: 'eyebrow' }, t('Doporučte aplikaci')), h('h1', { class: 'large-title' }, t('Sdílet')))),
    h('section', { class: 'panel center' },
      qr,
      h('p', { class: 'url' }, url),
      h('p', { class: 'muted small' }, t('Naskenujte fotoaparátem druhého telefonu. Každý má v aplikaci jen svá vlastní data, vaše účtenky se nesdílí.')),
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn primary', onclick: () => navigator.share ? navigator.share({ title: 'Účtenky', text: t('Aplikace na ukládání a hledání účtenek'), url }).catch(() => {}) : copy(url) }, icon('share', 18), t('Sdílet odkaz')),
        h('button', { class: 'btn', onclick: () => copy(url) }, icon('copy', 18), t('Kopírovat')))),
    h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, t('Přeposlání účtenky')),
      h('p', { class: 'muted small' }, t('Otevřete účtenku a klepněte na „Přeposlat“. Odešle se fotka nebo PDF i s rozpoznanými údaji – e-mailem, přes Zprávy, WhatsApp a podobně. Hodí se třeba pro účetní nebo reklamaci.'))),
    h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, t('Instalace na plochu')),
      h('ol', { class: 'steps' },
        h('li', {}, t('Otevřete odkaz v Safari (na Androidu v Chrome).')),
        h('li', {}, t('Klepněte na Sdílet '), h('span', { class: 'kbd' }, '⬆︎'), t(' a zvolte „Přidat na plochu“.')),
        h('li', {}, t('Spouštějte aplikaci z ikony na ploše.')))),
    tabbar(),
  );
}

async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast(t('Zkopírováno')); } catch { toast(text, 5000); }
}

// ---------- Nastavení ----------

async function renderSettings() {
  const clientId = await drive.getClientId();
  const connected = await drive.isConnected();
  const lastSync = await db.getMeta('driveLastSync');
  const persisted = await navigator.storage?.persisted?.();
  const estimate = await navigator.storage?.estimate?.().catch(() => null);
  const idInput = h('input', { value: clientId, placeholder: '…apps.googleusercontent.com', autocomplete: 'off', spellcheck: 'false' });
  const lockCfg = await lock.getLockConfig();
  const bioAvail = await lock.biometricsAvailable();
  const nameInput = h('input', { value: state.userName, placeholder: t('Např. Danko'), autocomplete: 'off',
    onchange: async (e) => { state.userName = e.target.value.trim(); await db.setMeta('userName', state.userName); toast(t('Uloženo')); } });

  mount(
    h('header', { class: 'home-head' }, h('div', {}, h('p', { class: 'eyebrow' }, t('Verze {0}', [APP_VERSION])), h('h1', { class: 'large-title' }, t('Nastavení')))),
    h('div', { id: 'syncbar' }),
    h('section', { class: 'panel form-panel' },
      h('h2', { class: 'panel-title' }, t('🌐 Jazyk')),
      h('select', { 'aria-label': t('Jazyk'), id: 'lang-select', onchange: (e) => { setLang(e.target.value); render(); } },
        LANGUAGES.map((l) => h('option', { value: l.id, selected: l.id === getLang() }, l.name)))),
    h('section', { class: 'panel form-panel' },
      h('h2', { class: 'panel-title' }, t('☁️ Záloha na Google Disk')),
      h('p', { class: 'muted small' }, t('Po každé změně se účtenky nahrají do složky „Účtenky“ na vašem Disku. Aplikace vidí jen soubory, které sama vytvořila.')),
      connected
        ? [
            h('p', { class: 'status ok' }, t('✅ Připojeno'), lastSync ? h('small', {}, t("Poslední záloha {0}", [new Date(lastSync).toLocaleString(locale())])) : null),
            h('button', { class: 'btn primary', onclick: async () => { await db.setMeta('driveDirty', true); await trySync({ interactive: true }); render(); } }, t('Zálohovat teď')),
            h('button', { class: 'btn', onclick: restoreFromDrive }, t('Obnovit z Disku')),
            h('button', { class: 'btn danger', onclick: async () => { await drive.disconnect(); state.syncStatus = ''; render(); } }, t('Odpojit Google')),
          ]
        : [
            field(t('Google Client ID'), idInput, t('Jednorázové nastavení – postup je v návodu.')),
            h('button', { class: 'btn', onclick: async () => { await drive.setClientId(idInput.value); toast(t('Uloženo')); render(); } }, t('Uložit Client ID')),
            h('button', { class: 'btn primary', disabled: !clientId, onclick: async () => {
              try {
                await drive.connect();
                toast(t('Připojeno ke Google Disku'));
                await db.setMeta('driveDirty', true);
                await trySync({ interactive: true });
              } catch (e) { toast(e.message, 5000); }
              render();
            } }, t('Připojit Google Disk')),
          ]),
    h('section', { class: 'panel form-panel' },
      h('h2', { class: 'panel-title' }, t('🏠 Sdílená domácnost')),
      h('p', { class: 'muted small' }, t('Chcete účtenky sdílet s partnerem nebo mít je na dvou telefonech? Na obou telefonech připojte Google Disk ke stejnému Google účtu. Účtenky se při každém otevření aplikace a po každé změně sloučí a u každé uvidíte, kdo ji přidal.')),
      field(t('Vaše jméno'), nameInput, t('Zobrazí se u účtenek, které přidáte.'))),

    h('section', { class: 'panel form-panel' },
      h('h2', { class: 'panel-title' }, t('🔒 Zámek aplikace')),
      lockCfg?.hash
        ? [
            h('p', { class: 'status ok' }, t('✅ Aplikace je zamčená PINem'), lockCfg.credId ? h('small', {}, t('Odemykání i přes Face ID / otisk prstu')) : null),
            field(t('Zamknout po odchodu z aplikace'), h('select', { onchange: async (e) => { await lock.setDelay(Number(e.target.value)); toast(t('Uloženo')); } },
              [[0, t('Hned')], [1, t('Po 1 minutě')], [5, t('Po 5 minutách')], [15, t('Po 15 minutách')]].map(([v, l]) => h('option', { value: v, selected: v === (lockCfg.delayMin ?? 1) }, l)))),
            bioAvail && !lockCfg.credId ? h('button', { class: 'btn', onclick: async () => {
              try { await lock.enableBiometrics(); toast(t('Face ID / otisk zapnut')); } catch { toast(t('Nepodařilo se zapnout'), 4000); }
              render();
            } }, t('Zapnout Face ID / otisk prstu')) : null,
            lockCfg.credId ? h('button', { class: 'btn', onclick: async () => { await lock.disableBiometrics(); render(); } }, t('Vypnout Face ID / otisk prstu')) : null,
            h('button', { class: 'btn', onclick: async () => { if (await askNewPin()) toast(t('PIN změněn')); } }, t('Změnit PIN')),
            h('button', { class: 'btn danger', onclick: async () => {
              const pin = await askPin(t('Pro vypnutí zámku zadejte PIN'));
              if (pin == null) return;
              if (!(await lock.checkPin(pin))) { toast(t('Špatný PIN')); return; }
              await lock.disableLock();
              toast(t('Zámek vypnut'));
              render();
            } }, t('Vypnout zámek')),
          ]
        : [
            h('p', { class: 'muted small' }, t('Při otevření aplikace bude potřeba PIN (a volitelně Face ID nebo otisk prstu).')),
            h('button', { class: 'btn primary', onclick: async () => { if (await askNewPin()) { toast(t('Zámek zapnut')); render(); } } }, t('Nastavit PIN')),
          ]),

    h('section', { class: 'panel form-panel' },
      h('h2', { class: 'panel-title' }, t('🎯 Měsíční rozpočty')),
      h('p', { class: 'muted small' }, t('Zadejte limit na měsíc. Když se útrata přiblíží (80 %), aplikace vás upozorní.')),
      h('div', { class: 'budget-grid' }, CATEGORIES.map((c) => h('label', { class: 'budget-row' },
        h('span', {}, `${c.icon} ${c.name}`),
        h('input', { inputmode: 'numeric', placeholder: '—', value: state.budgets[c.id] || '', 'aria-label': t("Rozpočet {0}", [c.name]),
          onchange: async (e) => {
            const v = parseNum(e.target.value);
            if (v && v > 0) state.budgets[c.id] = v; else delete state.budgets[c.id];
            await db.setMeta('budgets', state.budgets);
            toast(t('Rozpočet uložen'));
          } }))))),

    h('section', { class: 'panel form-panel' },
      h('h2', { class: 'panel-title' }, t('📦 Export pro účetní')),
      h('p', { class: 'muted small' }, t('Jeden ZIP soubor se všemi fotkami a PDF za vybrané období a tabulkou pro Excel.')),
      h('button', { class: 'btn primary', onclick: exportForAccountant }, t('Vytvořit export'))),

    h('section', { class: 'panel form-panel' },
      h('h2', { class: 'panel-title' }, t('💾 Záloha do souboru')),
      h('p', { class: 'muted small' }, t('Všechny účtenky včetně fotek v jednom souboru – třeba pro přenos do jiného telefonu.')),
      h('button', { class: 'btn', onclick: exportBackup }, t('Exportovat zálohu')),
      h('button', { class: 'btn', onclick: () => pickFile({ accept: 'application/json,.json' }).then((f) => f[0] && importBackup(f[0])) }, t('Načíst zálohu ze souboru')),
      h('button', { class: 'btn', onclick: exportCsv }, t('Export do tabulky (CSV)'))),
    h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, t('📱 Úložiště')),
      h('p', { class: 'muted small' },
        tp(state.receipts.length, 'účtenka') +
        (estimate ? t(" · zabráno {0} MB", [(estimate.usage / 1048576).toFixed(1)]) : '') +
        (persisted ? t(' · data jsou chráněná před automatickým smazáním') : t(' · tip: přidejte si aplikaci na plochu, aby Safari data nemazal'))),
      h('p', { class: 'muted small' }, t('Fotky se ukládají zmenšené (max. 1600 px, obvykle 150–400 kB). Text se rozpoznává přímo v telefonu, nic se neposílá na cizí servery.'))),
    tabbar(),
  );
  renderSyncBar();
}

function askPin(title) {
  const input = h('input', { type: 'password', inputmode: 'numeric', pattern: '[0-9]*', maxlength: 6, autocomplete: 'off', class: 'pin-input', placeholder: '••••' });
  return dialog({
    icon: '🔒', title, text: t('4 až 6 číslic'), content: input,
    buttons: [{ label: t('Pokračovat'), style: 'primary', value: () => input.value }, { label: t('Zrušit'), style: 'plain', value: null }],
  });
}

async function askNewPin() {
  const a = await askPin(t('Zvolte nový PIN'));
  if (a == null) return false;
  if (!/^\d{4,6}$/.test(a)) { toast(t('PIN musí mít 4 až 6 číslic')); return false; }
  const b = await askPin(t('Zadejte PIN ještě jednou'));
  if (b !== a) { if (b != null) toast(t('PINy se neshodují')); return false; }
  await lock.setPin(a);
  return true;
}

async function resetForgottenPin() {
  const word = t('SMAZAT');
  const input = h('input', { autocomplete: 'off', placeholder: word });
  const ok = await dialog({
    icon: '⚠️', title: t('Zapomenutý PIN'),
    text: t('Bez PINu jde aplikace odemknout jen vymazáním všech účtenek v tomto telefonu. Pokud máte zálohu na Google Disku nebo v souboru, můžete je pak obnovit. Pro potvrzení napište {0}.', [word]),
    content: input,
    buttons: [{ label: t('Vymazat a odemknout'), style: 'danger', value: () => input.value.trim().toUpperCase() === word.toUpperCase() }, { label: t('Zrušit'), style: 'plain', value: false }],
  });
  if (!ok) return false;
  for (const r of await db.allReceipts()) {
    for (const f of r.files || []) await db.deleteFile(f.id);
    if (r.fileId) await db.deleteFile(r.fileId);
    await db.deleteReceipt(r.id);
  }
  await lock.disableLock();
  // připojení k Disku zůstane – obnova pak stáhne účtenky zpět
  await load();
  render();
  return true;
}

async function exportForAccountant() {
  const months = [...new Set(state.receipts.map((r) => r.date?.slice(0, 7)).filter(Boolean))].sort().reverse();
  const tags = allTags(state.receipts);
  const period = h('select', {}, h('option', { value: '' }, t('Všechno')),
    months.map((m) => h('option', { value: m, selected: m === shiftMonth(todayISO().slice(0, 7), -1) }, monthLabel(m))),
    [...new Set(months.map((m) => m.slice(0, 4)))].map((y) => h('option', { value: y }, t("Celý rok {0}", [y]))));
  const tag = h('select', {}, h('option', { value: '' }, t('Všechny účtenky')), tags.map((tg) => h('option', { value: tg }, t('Jen se štítkem „{0}“', [tg]))));
  const res = await dialog({
    icon: '📦', title: t('Export pro účetní'),
    content: h('div', { class: 'filter-form' }, field(t('Období'), period), field(t('Které účtenky'), tag)),
    buttons: [{ label: t('Vytvořit ZIP'), style: 'primary', value: () => ({ p: period.value, t: tag.value }) }, { label: t('Zrušit'), style: 'plain', value: null }],
  });
  if (!res) return;
  const list = state.receipts.filter((r) => (!res.p || r.date?.startsWith(res.p)) && (!res.t || (r.tags || []).some((tg) => normalize(tg) === normalize(res.t))));
  if (!list.length) { toast(t('V tomto výběru nejsou žádné účtenky')); return; }
  busy(t('Připravuji export…'));
  const { makeZip } = await import('./zip.js');
  const enc = new TextEncoder();
  const files = [];
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [[t('Č.'), t('Datum'), t('Prodejce'), t('IČO'), t('Číslo dokladu'), t('Celkem'), t('Vráceno'), t('Po vrácení'), t('Měna'), t('Kategorie'), t('Poznámka'), t('Štítky'), t('Soubory')]];
  for (const [i, r] of [...list].sort((a, b) => (a.date || '').localeCompare(b.date || '')).entries()) {
    const no = String(i + 1).padStart(3, '0');
    const names = [];
    for (const [j, f] of (r.files || []).entries()) {
      const rec = await db.getFile(f.id);
      if (!rec) continue;
      const ext = rec.blob.type === 'application/pdf' ? 'pdf' : rec.blob.type === 'text/plain' ? 'txt' : 'jpg';
      const name = `doklady/${no}_${r.date || 'bez-data'}_${normalize(r.merchant || 'uctenka').replace(/[^a-z0-9]+/g, '-').slice(0, 30)}${r.files.length > 1 ? '_' + (j + 1) : ''}.${ext}`;
      files.push({ name, data: new Uint8Array(await rec.blob.arrayBuffer()) });
      names.push(name);
    }
    const num = (v) => (v == null ? '' : String(v).replace('.', ','));
    rows.push([no, formatDate(r.date), r.merchant, r.ico, r.invoiceNumber, num(r.total), num(returnedAmount(r) || ''), num(effectiveTotal(r)), r.currency,
      categoryById(r.category).name, r.note, (r.tags || []).join(', '), names.join(' ')]);
  }
  const csv = '\ufeff' + rows.map((row) => row.map(esc).join(';')).join('\r\n');
  files.unshift({ name: 'prehled.csv', data: enc.encode(csv) });
  const label = (res.p || 'vse') + (res.t ? '-' + normalize(res.t).replace(/[^a-z0-9]+/g, '-') : '');
  const zip = makeZip(files);
  busy();
  downloadOrShare(zip, `uctenky-${label}.zip`);
}

async function restoreFromDrive() {
  try {
    if (!(await drive.hasValidToken())) await drive.connect({ silent: true });
    busy(t('Stahuji zálohu…'));
    const { makeThumb } = await import('./ocr.js');
    const n = await drive.restore(busy, makeThumb);
    await load();
    busy();
    toast(n ? t('Obnoveno: {0}', [tp(n, 'účtenka')]) : t('Vše už v telefonu je'));
  } catch (e) {
    busy();
    toast(e.message, 5000);
  }
}

const blobToDataUrl = (blob) => new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(blob); });

async function exportBackup() {
  busy(t('Připravuji zálohu…'));
  const receipts = [];
  for (const r of state.receipts) {
    const files = [];
    for (const f of r.files || []) {
      const rec = await db.getFile(f.id);
      files.push({ ...f, driveFileId: undefined, data: rec ? await blobToDataUrl(rec.blob) : null });
    }
    receipts.push({ ...r, _idx: undefined, files });
  }
  const blob = new Blob([JSON.stringify({ app: 'uctenky', version: 2, exportedAt: new Date().toISOString(), receipts })], { type: 'application/json' });
  busy();
  downloadOrShare(blob, `uctenky-zaloha-${todayISO()}.json`);
}

async function importBackup(file) {
  try {
    busy(t('Načítám zálohu…'));
    const data = JSON.parse(await file.text());
    if (data.app !== 'uctenky' || !Array.isArray(data.receipts)) throw new Error(t('Toto není záloha Účtenek.'));
    const existing = new Set(state.receipts.map((r) => r.id));
    let n = 0;
    for (const raw of data.receipts) {
      if (typeof raw.id !== 'string' || existing.has(raw.id)) continue;
      // starší formát zálohy: jeden soubor ve fileData
      if (raw.fileData && raw.fileId) raw.files = [{ id: raw.fileId, type: raw.fileType, thumb: raw.thumb, data: raw.fileData }];
      delete raw.fileData; delete raw.fileId; delete raw.fileType; delete raw.driveFileId;
      raw.files = (raw.files || []).filter((f) => typeof f.id === 'string');
      for (const f of raw.files) {
        if (typeof f.data === 'string' && /^data:(image\/(jpeg|png)|application\/pdf|text\/plain);base64,/.test(f.data)) {
          await db.putFile(f.id, await (await fetch(f.data)).blob());
        }
        delete f.data;
        delete f.driveFileId;
        if (typeof f.thumb === 'string' && !f.thumb.startsWith('data:image/')) f.thumb = null;
      }
      await db.putReceipt(raw);
      n++;
    }
    await load();
    busy();
    toast(t('Načteno: {0}', [tp(n, 'účtenka')]));
    if (n) markDirtyAndSync();
    render();
  } catch (e) {
    busy();
    toast('Zálohu nejde načíst: ' + e.message, 5000);
  }
}

function exportCsv() {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [[t('Datum'), t('Prodejce'), t('IČO'), t('Číslo dokladu'), t('Celkem'), t('Měna'), t('Kategorie'), t('Položky'), t('Poznámka'), t('Štítky')]];
  for (const r of state.receipts) {
    rows.push([r.date, r.merchant, r.ico, r.invoiceNumber, r.total != null ? String(r.total).replace('.', ',') : '', r.currency,
      categoryById(r.category).name, (r.items || []).map((i) => i.name).join('; '), r.note, (r.tags || []).join(', ')]);
  }
  const csv = '﻿' + rows.map((row) => row.map(esc).join(';')).join('\r\n');
  downloadOrShare(new Blob([csv], { type: 'text/csv' }), `uctenky-${todayISO()}.csv`);
}

function downloadOrShare(blob, name) {
  const file = new File([blob], name, { type: blob.type });
  if (navigator.canShare?.({ files: [file] })) {
    navigator.share({ files: [file] }).catch(() => {});
  } else {
    const a = h('a', { href: URL.createObjectURL(file), download: name });
    document.body.append(a);
    a.click();
    a.remove();
  }
}

// ---------- Start ----------

function render() {
  document.body.dataset.view = state.view;
  if (state.view === 'detail') renderDetail();
  else if (state.view === 'edit') renderEdit();
  else if (state.view === 'stats') renderStats();
  else if (state.view === 'share') renderShare();
  else if (state.view === 'settings') renderSettings();
  else renderHome();
}

async function start() {
  await load();
  history.replaceState({ view: 'home' }, '');
  render();
  const lockOpts = { onReset: resetForgottenPin };
  if (await lock.isLockEnabled()) await lock.showLockScreen(lockOpts);
  lock.watchBackground(lockOpts);
  // domácnost: při návratu do aplikace stáhnout novinky z Disku
  document.addEventListener('visibilitychange', () => { if (!document.hidden) trySync({ pull: true }); });
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  trySync({ pull: true });
  await handleShared();
}

// Soubor sdílený z jiné aplikace (Android – „Sdílet do Účtenky“)
async function handleShared() {
  if (!location.search.includes('shared=1') || !('caches' in window)) return;
  history.replaceState({ view: 'home' }, '', './');
  const cache = await caches.open('uctenky-share');
  const res = await cache.match('shared-file');
  if (!res) return;
  await cache.delete('shared-file');
  const blob = await res.blob();
  const name = decodeURIComponent(res.headers.get('X-Name') || 'sdileny-soubor');
  await handleFiles([new File([blob], name, { type: blob.type })]);
}

start().catch((e) => {
  console.error(e);
  mount(h('div', { class: 'empty' }, h('p', {}, t('Aplikaci se nepodařilo spustit: ') + e.message)));
});
