import { db, newId, requestPersistence } from './db.js';
import { parseReceipt, joinPages } from './parser.js';
import { search } from './search.js';
import { CATEGORIES, categoryById } from './categorizer.js';
import { formatAmount, formatDate, todayISO, normalize } from './text.js';
import { h, toast, busy, dialog, sheet, pickFile } from './ui.js';
import { icon } from './icons.js';
import * as drive from './drive.js';

const APP_VERSION = '0.2';
const $app = document.getElementById('app');
const DOC_ACCEPT = 'application/pdf,image/*,.pdf,.eml,.html,.htm,.txt,.isdoc,.xml,message/rfc822,text/plain,text/html';
const MONTHS = ['leden', 'únor', 'březen', 'duben', 'květen', 'červen', 'červenec', 'srpen', 'září', 'říjen', 'listopad', 'prosinec'];
const AUTO_FIELDS = ['merchant', 'ico', 'date', 'total', 'currency', 'category', 'items', 'invoiceNumber'];

const state = {
  receipts: [],
  query: '',
  category: null,
  view: 'home',
  current: null,
  draft: null,
  statsMonth: todayISO().slice(0, 7),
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
        title: d.isNew ? 'Zahodit účtenku?' : 'Zahodit změny?',
        text: d.isNew ? 'Účtenka ještě není uložená.' : 'Neuložené úpravy se ztratí.',
        buttons: [{ label: 'Zahodit', value: true, style: 'danger' }, { label: 'Pokračovat v úpravách', value: false, style: 'plain' }],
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
    { icon: icon('camera'), label: 'Vyfotit účtenku', hint: 'Fotoaparát', action: () => pickFile({ accept: 'image/*', capture: 'environment' }).then(then) },
    { icon: icon('image'), label: 'Vybrat z fotek', hint: 'Více fotek = jedna dlouhá účtenka', action: () => pickFile({ accept: 'image/*', multiple: true }).then(then) },
    { icon: icon('file'), label: 'Soubor', hint: 'PDF, faktura, e-mail (.eml), ISDOC', action: () => pickFile({ accept: DOC_ACCEPT, multiple: !!draft }).then(then) },
    ...(draft ? [] : [
      { icon: icon('paste'), label: 'Vložit text z e-mailu', hint: 'Zkopírujte text potvrzení a vložte', action: pasteText },
      { icon: icon('pen'), label: 'Zadat ručně', action: () => startDraft() },
    ]),
  ];
}

function openAddSheet() {
  sheet('Přidat účtenku', addOptions());
}

function emptyDraft() {
  return {
    id: newId(), createdAt: Date.now(), isNew: true, files: [], pageTexts: [], rawText: '',
    merchant: '', ico: '', invoiceNumber: '', date: todayISO(), total: null, currency: 'CZK',
    category: 'ostatni', items: [], note: '', tags: [], _touched: new Set(), _added: [], _removed: [],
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
  if (!added) { if (!draft) toast('Nic nebylo přidáno'); return; }
  applyParse(d);
  if (draft) { d._dirty = true; render(); toast(added > 1 ? `Přidáno ${added} částí` : 'Část přidána'); }
  else startDraft(d);
}

async function processWithQualityCheck(file, label = '', force = false) {
  const { processFile, QualityError } = await import('./ocr.js');
  try {
    busy('Načítám' + label + '…');
    return await processFile(file, (m) => busy(m + label), { force });
  } catch (e) {
    busy();
    if (!(e instanceof QualityError)) {
      console.error(e);
      toast('Soubor se nepodařilo zpracovat: ' + e.message, 5000);
      return null;
    }
    const choice = await dialog({
      icon: e.reason === 'dark' ? '🌙' : '🔍',
      title: e.reason === 'dark' ? 'Fotka je moc tmavá' : 'Fotka není dost ostrá',
      text: e.message,
      buttons: [
        { label: 'Vyfotit znovu', style: 'primary', value: () => pickFile({ accept: 'image/*', capture: 'environment' }) },
        { label: 'Použít i tak', value: 'force' },
        { label: 'Zrušit', value: null, style: 'plain' },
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
    if (p[f] != null && p[f] !== '') d[f] = p[f];
  }
}

async function pasteText() {
  let clip = '';
  try { clip = (await navigator.clipboard?.readText?.()) || ''; } catch { /* bez oprávnění */ }
  const ta = h('textarea', { rows: 9, class: 'paste-area', placeholder: 'Sem vložte text potvrzení objednávky nebo účtenky z e-mailu…' }, clip);
  const text = await dialog({
    icon: '📋',
    title: 'Vložit text z e-mailu',
    text: 'V e-mailu podržte prst na textu, zvolte Vybrat vše a Kopírovat, pak ho vložte sem.',
    content: ta,
    buttons: [{ label: 'Rozpoznat', style: 'primary', value: () => ta.value }, { label: 'Zrušit', value: null, style: 'plain' }],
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

async function trySync({ interactive = false } = {}) {
  if (syncing || !(await drive.isConnected())) { renderSyncBar(); return; }
  if (!navigator.onLine) { state.syncStatus = 'offline'; renderSyncBar(); return; }
  try {
    if (!(await drive.hasValidToken())) {
      if (!interactive) { state.syncStatus = (await db.getMeta('driveDirty')) ? 'login' : ''; renderSyncBar(); return; }
      await drive.connect({ silent: true });
    }
    if (!interactive && !(await db.getMeta('driveDirty'))) return;
    syncing = true;
    state.syncStatus = 'syncing';
    renderSyncBar();
    await drive.sync();
    state.syncStatus = 'ok';
    await load();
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
      icon('cloud', 18), s === 'login' ? 'Záloha čeká – klepněte pro přihlášení ke Googlu' : 'Záloha se nepovedla – klepněte pro opakování'));
  } else if (s === 'syncing') {
    bar.append(h('div', { class: 'syncbar' }, icon('cloud', 18), 'Zálohuji na Google Disk…'));
  } else if (s === 'offline') {
    bar.append(h('div', { class: 'syncbar' }, icon('cloud', 18), 'Offline – zazálohuji, až budete online'));
  }
}
window.addEventListener('online', () => trySync());

// ---------- Společné části ----------

function tabbar() {
  const tab = (view, ic, label) => h('button', {
    class: 'tab' + (state.view === view ? ' active' : ''), onclick: () => switchTab(view), 'aria-label': label,
  }, icon(ic, 24), h('span', {}, label));
  return h('nav', { class: 'tabbar' },
    tab('home', 'receipt', 'Účtenky'),
    tab('stats', 'chart', 'Přehled'),
    h('button', { class: 'tab-add', 'aria-label': 'Přidat účtenku', onclick: openAddSheet }, icon('plus', 30)),
    tab('share', 'share', 'Sdílet'),
    tab('settings', 'settings', 'Nastavení'));
}

function topbar(title, { back = false, right = null } = {}) {
  return h('header', { class: 'navbar' },
    back ? h('button', { class: 'nav-back', onclick: () => history.back() }, icon('back', 22), 'Zpět') : h('span'),
    h('h1', {}, title),
    right || h('span'));
}

function monthLabel(m, withYear = true) {
  if (!m || m === 'bez data') return 'Bez data';
  const [y, mo] = m.split('-').map(Number);
  const name = MONTHS[mo - 1][0].toUpperCase() + MONTHS[mo - 1].slice(1);
  return withYear ? `${name} ${y}` : name;
}
function shiftMonth(m, delta) {
  const [y, mo] = m.split('-').map(Number);
  const d = new Date(y, mo - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
function plural(n, one, few, many) {
  return n === 1 ? one : n >= 2 && n <= 4 ? few : many;
}
function sumCZK(list) {
  return list.reduce((s, r) => s + (r.currency === 'CZK' && r.total != null ? r.total : 0), 0);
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
    h('div', { class: 'hero-label' }, `Útrata · ${monthLabel(thisMonth, false).toLowerCase()}`),
    h('div', { class: 'hero-amount' }, czk(total)),
    h('div', { class: 'hero-sub' },
      `${monthList.length} ${plural(monthList.length, 'účtenka', 'účtenky', 'účtenek')}`,
      diff != null ? h('span', { class: 'pill' }, `${diff > 0 ? '▲' : '▼'} ${Math.abs(diff)} % oproti minulému měsíci`) : null),
    h('button', { class: 'hero-link', onclick: () => switchTab('stats') }, 'Přehled útrat', icon('next', 16)));

  const quick = h('section', { class: 'quick' },
    addOptions().slice(0, 4).map((o) => h('button', { class: 'quick-btn', onclick: () => o.action() },
      h('span', { class: 'quick-ico' }, o.icon), h('span', {}, o.label.replace('Vyfotit účtenku', 'Vyfotit').replace('Vybrat z fotek', 'Fotky').replace('Vložit text z e-mailu', 'Z e-mailu')))));

  const results = h('div', { id: 'results' });
  const renderResults = () => results.replaceChildren(...resultNodes());
  const searchBox = h('label', { class: 'searchbox' }, icon('search', 18),
    h('input', {
      type: 'search', placeholder: 'Hledat zboží, obchod, částku, datum…', value: state.query, 'aria-label': 'Hledat',
      enterkeyhint: 'search', oninput: (e) => { state.query = e.target.value; renderResults(); },
    }));

  const usedCats = CATEGORIES.filter((c) => state.receipts.some((r) => r.category === c.id));
  const chips = usedCats.length > 1 ? h('div', { class: 'chips' },
    h('button', { class: 'chip' + (!state.category ? ' active' : ''), onclick: () => { state.category = null; render(); } }, 'Vše'),
    usedCats.map((c) => h('button', {
      class: 'chip' + (state.category === c.id ? ' active' : ''),
      onclick: () => { state.category = state.category === c.id ? null : c.id; render(); },
    }, `${c.icon} ${c.name}`))) : null;

  mount(
    h('header', { class: 'home-head' },
      h('div', {},
        h('p', { class: 'eyebrow' }, now.toLocaleDateString('cs-CZ', { weekday: 'long', day: 'numeric', month: 'long' })),
        h('h1', { class: 'large-title' }, 'Účtenky'))),
    h('div', { id: 'syncbar' }),
    hero,
    quick,
    state.receipts.length ? h('div', { class: 'sticky-search' }, searchBox) : null,
    chips,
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
      h('h3', {}, 'Zatím žádné účtenky'),
      h('p', {}, 'Vyfoťte první účtenku nebo nahrajte PDF či fakturu z e-mailu. Údaje se doplní samy.'),
      h('button', { class: 'btn primary', onclick: openAddSheet }, 'Přidat první účtenku'))];
  }
  const list = search(state.receipts, state.query).filter((r) => !state.category || r.category === state.category);
  if (!list.length) return [h('div', { class: 'empty small' }, h('p', {}, `Pro „${state.query}“ nic nenalezeno.`))];

  const nodes = [];
  if (state.query || state.category) {
    nodes.push(h('p', { class: 'result-count' }, `${list.length} ${plural(list.length, 'výsledek', 'výsledky', 'výsledků')} · ${czk(sumCZK(list))}`));
  }
  let month = null;
  let group = null;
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
      h('div', { class: 'row-title' }, r.merchant || 'Neznámý prodejce'),
      h('div', { class: 'row-sub' }, [formatDate(r.date), cat.name, r.files?.length > 1 ? `${r.files.length} strany` : null].filter(Boolean).join(' · ')),
      state.query ? matchSnippet(r) : null),
    h('div', { class: 'row-amount' }, r.total != null ? formatAmount(r.total, r.currency) : '–'));
}

function matchSnippet(r) {
  const tokens = normalize(state.query).split(/\s+/).filter(Boolean);
  const hit = (r.items || []).find((it) => tokens.some((t) => normalize(it.name).includes(t)));
  if (hit) return h('div', { class: 'row-hit' }, hit.name);
  if (r.note && tokens.some((t) => normalize(r.note).includes(t))) return h('div', { class: 'row-hit' }, r.note);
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
  for (const r of list) if (r.currency === 'CZK' && r.total) merchants[r.merchant || 'Neznámý'] = (merchants[r.merchant || 'Neznámý'] || 0) + r.total;
  const topMerchants = Object.entries(merchants).sort((a, b) => b[1] - a[1]).slice(0, 5);

  const months = Array.from({ length: 6 }, (_, i) => shiftMonth(m, i - 5));
  const monthVals = months.map((mm) => sumCZK(state.receipts.filter((r) => r.date?.startsWith(mm))));
  const maxMonth = Math.max(1, ...monthVals);

  mount(
    h('header', { class: 'home-head' }, h('div', {}, h('p', { class: 'eyebrow' }, 'Kam jdou peníze'), h('h1', { class: 'large-title' }, 'Přehled'))),
    h('div', { class: 'month-switch' },
      h('button', { class: 'icon-btn', 'aria-label': 'Předchozí měsíc', onclick: () => { state.statsMonth = shiftMonth(m, -1); render(); } }, icon('back')),
      h('strong', {}, monthLabel(m)),
      h('button', { class: 'icon-btn', 'aria-label': 'Další měsíc', onclick: () => { state.statsMonth = shiftMonth(m, 1); render(); } }, icon('next'))),
    h('section', { class: 'hero compact' },
      h('div', { class: 'hero-label' }, 'Celkem utraceno'),
      h('div', { class: 'hero-amount' }, czk(total)),
      h('div', { class: 'hero-sub' }, `${list.length} ${plural(list.length, 'účtenka', 'účtenky', 'účtenek')}`,
        list.length ? h('span', { class: 'pill' }, `průměr ${czk(total / Math.max(1, list.filter((r) => r.currency === 'CZK').length))}`) : null)),

    h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, 'Posledních 6 měsíců'),
      h('div', { class: 'vbars', role: 'img', 'aria-label': 'Útrata za posledních 6 měsíců' },
        months.map((mm, i) => h('button', {
          class: 'vbar' + (mm === m ? ' current' : ''), title: `${monthLabel(mm)}: ${czk(monthVals[i])}`,
          onclick: () => { state.statsMonth = mm; render(); },
        },
          h('span', { class: 'vbar-val' }, monthVals[i] ? shortAmount(monthVals[i]) : ''),
          h('span', { class: 'vbar-track' }, h('span', { class: 'vbar-fill', style: { height: `${Math.max(2, (monthVals[i] / maxMonth) * 100)}%` } })),
          h('span', { class: 'vbar-label' }, MONTHS[Number(mm.slice(5)) - 1].slice(0, 3)))))),

    h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, 'Podle kategorií'),
      byCat.length ? h('div', { class: 'hbars' }, byCat.map(({ c, v }) => h('button', {
        class: 'hbar', title: `${c.name}: ${czk(v)}`,
        onclick: () => { state.category = c.id; state.query = ''; switchTab('home'); },
      },
        catBadge(c, 'sm'),
        h('div', { class: 'hbar-main' },
          h('div', { class: 'hbar-top' }, h('span', {}, c.name), h('strong', {}, czk(v))),
          h('div', { class: 'hbar-track' }, h('div', { class: 'hbar-fill', style: { width: `${(v / maxCat) * 100}%` } })),
          h('small', {}, `${Math.round((v / Math.max(1, total)) * 100)} %`))))) : h('p', { class: 'muted' }, 'V tomto měsíci zatím nic.')),

    topMerchants.length ? h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, 'Nejčastější obchody'),
      h('ol', { class: 'rank' }, topMerchants.map(([name, v]) => h('li', {}, h('span', {}, name), h('strong', {}, czk(v)))))) : null,
    tabbar(),
  );
}

function shortAmount(v) {
  return v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 0 : 1).replace('.', ',')} tis.` : String(Math.round(v));
}

// ---------- Detail ----------

async function openViewer(r) {
  const pages = [];
  for (const f of r.files || []) {
    const rec = await db.getFile(f.id);
    if (rec) pages.push(rec.blob);
  }
  if (!pages.length) { toast('Originál není v telefonu k dispozici.'); return; }
  const urls = [];
  const content = pages.map((blob) => {
    if (blob.type === 'text/plain') {
      const pre = h('pre', { class: 'viewer-text' });
      blob.text().then((t) => { pre.textContent = t; });
      return pre;
    }
    const url = URL.createObjectURL(blob);
    urls.push(url);
    return blob.type === 'application/pdf' ? h('iframe', { src: url, title: 'PDF účtenky' }) : h('img', { src: url, alt: 'Účtenka' });
  });
  const close = () => { viewer.remove(); urls.forEach((u) => URL.revokeObjectURL(u)); };
  const viewer = h('div', { class: 'viewer' },
    h('div', { class: 'viewer-scroll' }, content),
    h('button', { class: 'viewer-close', 'aria-label': 'Zavřít', onclick: close }, icon('x')));
  document.body.append(viewer);
}

function summaryText(r) {
  const lines = [
    `🧾 ${r.merchant || 'Účtenka'}`,
    `Datum: ${formatDate(r.date) || '–'}`,
    `Celkem: ${r.total != null ? formatAmount(r.total, r.currency) : '–'}`,
  ];
  if (r.invoiceNumber) lines.push(`Číslo dokladu: ${r.invoiceNumber}`);
  if (r.ico) lines.push(`IČO: ${r.ico}`);
  if (r.items?.length) {
    lines.push('', 'Položky:');
    for (const it of r.items) lines.push(`• ${it.name}${it.price != null ? ` – ${formatAmount(it.price, r.currency)}` : ''}`);
  }
  if (r.note) lines.push('', `Poznámka: ${r.note}`);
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
  const data = { title: r.merchant || 'Účtenka', text };
  try {
    if (files.length && navigator.canShare?.({ files })) await navigator.share({ ...data, files });
    else if (navigator.share) await navigator.share(data);
    else { await navigator.clipboard.writeText(text); toast('Údaje zkopírovány do schránky'); }
  } catch (e) {
    if (e.name !== 'AbortError') toast('Sdílení se nepovedlo');
  }
}

async function deleteReceipt(r) {
  const ok = await dialog({
    icon: '🗑️', title: 'Smazat účtenku?', text: `${r.merchant || 'Účtenka'} ${r.total != null ? '· ' + formatAmount(r.total, r.currency) : ''}`,
    buttons: [{ label: 'Smazat', value: true, style: 'danger' }, { label: 'Zrušit', value: false, style: 'plain' }],
  });
  if (!ok) return;
  await db.deleteReceipt(r.id);
  for (const f of r.files || []) {
    await db.deleteFile(f.id);
    await drive.markDeleted(f.driveFileId);
  }
  await load();
  history.back();
  toast('Účtenka smazána');
  markDirtyAndSync();
}

function renderDetail() {
  const r = state.current;
  if (!r) { go('home', {}, false); return; }
  const cat = categoryById(r.category);
  const thumbs = (r.files || []).filter((f) => f.thumb);
  const textOnly = (r.files || []).length && !thumbs.length;

  mount(
    topbar('', {
      back: true,
      right: h('button', { class: 'nav-action', onclick: () => {
        state.draft = { ...structuredClone({ ...r, _idx: undefined }), _touched: new Set(AUTO_FIELDS), _added: [], _removed: [], pageTexts: [r.rawText || ''] };
        go('edit');
      } }, 'Upravit'),
    }),
    h('div', { class: 'detail' },
      h('section', { class: 'detail-hero' },
        catBadge(cat, 'lg'),
        h('h2', {}, r.merchant || 'Neznámý prodejce'),
        h('div', { class: 'detail-amount' }, r.total != null ? formatAmount(r.total, r.currency) : 'Částka neuvedena'),
        h('div', { class: 'detail-meta' }, `${formatDate(r.date) || 'bez data'} · ${cat.name}`)),

      thumbs.length ? h('div', { class: 'pages' },
        thumbs.map((f, i) => h('button', { class: 'page', onclick: () => openViewer(r) },
          h('img', { src: f.thumb, alt: `Strana ${i + 1}` }),
          f.type === 'application/pdf' ? h('span', { class: 'page-tag' }, 'PDF') : thumbs.length > 1 ? h('span', { class: 'page-tag' }, String(i + 1)) : null))) : null,
      textOnly ? h('button', { class: 'btn', onclick: () => openViewer(r) }, icon('file', 18), 'Zobrazit původní text') : null,

      h('div', { class: 'actions-row' },
        h('button', { class: 'action', onclick: () => forwardReceipt(r) }, icon('send'), h('span', {}, 'Přeposlat')),
        h('button', { class: 'action', onclick: () => openViewer(r), disabled: !(r.files || []).length }, icon('layers'), h('span', {}, 'Originál')),
        h('button', { class: 'action danger', onclick: () => deleteReceipt(r) }, icon('trash'), h('span', {}, 'Smazat'))),

      h('section', { class: 'panel' },
        h('dl', { class: 'facts' },
          fact('Datum nákupu', formatDate(r.date) || '–'),
          fact('Kategorie', `${cat.icon} ${cat.name}`),
          r.invoiceNumber ? fact('Číslo dokladu', r.invoiceNumber) : null,
          r.ico ? fact('IČO prodejce', r.ico) : null,
          r.tags?.length ? fact('Štítky', r.tags.join(', ')) : null,
          r.note ? fact('Poznámka', r.note) : null)),

      r.items?.length ? h('section', { class: 'panel' },
        h('h2', { class: 'panel-title' }, `Položky (${r.items.length})`),
        h('ul', { class: 'items' }, r.items.map((it) => h('li', {},
          h('span', { class: 'item-name' }, it.name, it.quantity && it.quantity !== 1 ? h('small', {}, ` ${String(it.quantity).replace('.', ',')}×`) : null),
          h('span', { class: 'item-price' + (it.price < 0 ? ' neg' : '') }, it.price != null ? formatAmount(it.price, r.currency) : ''))))) : null,

      r.rawText ? h('details', { class: 'panel' }, h('summary', {}, 'Rozpoznaný text'), h('pre', {}, r.rawText)) : null,
      h('p', { class: 'footnote' }, (r.files || []).some((f) => f.driveFileId) ? '☁️ Zálohováno na Google Disku' : '')),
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
        h('input', { value: it.name, placeholder: 'Položka', 'aria-label': 'Název položky', oninput: (e) => { it.name = e.target.value; touch('items'); } }),
        h('input', { value: numText(it.price), inputmode: 'decimal', placeholder: '0,00', class: 'price', 'aria-label': 'Cena',
          oninput: (e) => { it.price = parseNum(e.target.value); touch('items'); } }),
        h('button', { class: 'icon-btn subtle', 'aria-label': 'Odebrat položku', onclick: () => { d.items.splice(i, 1); touch('items'); renderItems(); } }, icon('x', 18)))),
      h('button', { class: 'add-line', onclick: () => { d.items.push({ name: '', quantity: 1, price: null }); touch('items'); renderItems(); itemsBox.querySelector('.item-row:last-of-type input')?.focus(); } },
        icon('plus', 18), 'Přidat položku'));
  }
  renderItems();

  const pages = h('div', { class: 'pages edit' },
    d.files.map((f, i) => h('div', { class: 'page' },
      f.thumb ? h('img', { src: f.thumb, alt: `Strana ${i + 1}` }) : h('div', { class: 'page-text' }, icon('file', 26)),
      h('span', { class: 'page-tag' }, String(i + 1)),
      h('button', { class: 'page-remove', 'aria-label': 'Odebrat stranu', onclick: () => removePage(d, i) }, icon('x', 14)))),
    h('button', { class: 'page add', onclick: () => sheet('Přidat další část účtenky', addOptions(d)) },
      icon('plus', 26), h('span', {}, d.files.length ? 'Další část' : 'Přidat foto')));

  mount(
    topbar(d.isNew ? 'Nová účtenka' : 'Upravit', {
      back: true,
      right: h('button', { class: 'nav-action strong', onclick: saveDraft }, 'Uložit'),
    }),
    h('div', { class: 'form' },
      pages,
      d.files.length === 1 && d.files[0].type === 'image/jpeg' && d.isNew
        ? h('p', { class: 'hint' }, '📏 Dlouhá účtenka? Vyfoťte ji po částech přes „Další část“, text se spojí.') : null,
      d.isNew && d.rawText?.trim() ? h('p', { class: 'hint ok' }, '✨ Údaje jsem doplnil z účtenky. Zkontrolujte je prosím.') : null,
      d.isNew && d.files.length && !d.rawText?.trim() ? h('p', { class: 'hint warn' }, 'Text se nepodařilo přečíst. Doplňte údaje ručně.') : null,

      h('section', { class: 'panel form-panel' },
        field('Prodejce', h('input', { value: d.merchant, oninput: set('merchant'), autocomplete: 'off', placeholder: 'Např. Albert' })),
        h('div', { class: 'row2' },
          field('Datum nákupu', h('input', { type: 'date', value: d.date || '', oninput: set('date') }), d.dateGuessed ? 'Datum se nenašlo – je dnešní' : null),
          field('Celkem', h('input', { value: numText(d.total), inputmode: 'decimal', placeholder: '0,00', oninput: (e) => { d.total = parseNum(e.target.value); touch('total'); } }))),
        h('div', { class: 'row2' },
          field('Kategorie', h('select', { onchange: set('category') },
            CATEGORIES.map((c) => h('option', { value: c.id, selected: c.id === d.category }, `${c.icon} ${c.name}`)))),
          field('Měna', h('select', { onchange: set('currency') },
            ['CZK', 'EUR', 'USD', 'PLN', 'GBP'].map((c) => h('option', { value: c, selected: c === d.currency }, c))))),
        h('div', { class: 'row2' },
          field('Číslo dokladu', h('input', { value: d.invoiceNumber || '', oninput: set('invoiceNumber'), placeholder: 'nepovinné' })),
          field('IČO', h('input', { value: d.ico || '', oninput: set('ico'), inputmode: 'numeric', placeholder: 'nepovinné' })))),

      h('section', { class: 'panel form-panel' },
        field('Poznámka', h('textarea', { rows: 3, placeholder: 'Např. záruka 2 roky, služební nákup…', oninput: set('note') }, d.note || '')),
        field('Štítky', h('input', { value: (d.tags || []).join(', '), placeholder: 'práce, dárek, záruka (oddělte čárkou)',
          oninput: (e) => { d.tags = e.target.value.split(',').map((t) => t.trim()).filter(Boolean); d._dirty = true; } }))),

      h('section', { class: 'panel form-panel' },
        h('h2', { class: 'panel-title' }, 'Položky'),
        itemsBox),
      h('button', { class: 'btn primary big', onclick: saveDraft }, 'Uložit účtenku')),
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
  toast('Uloženo');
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
    qr.append(h('img', { src: q.createDataURL(8, 2), alt: 'QR kód s odkazem na aplikaci', width: 220, height: 220 }));
  }).catch(() => qr.append(h('p', {}, 'QR kód nejde vytvořit.')));

  mount(
    h('header', { class: 'home-head' }, h('div', {}, h('p', { class: 'eyebrow' }, 'Doporučte aplikaci'), h('h1', { class: 'large-title' }, 'Sdílet'))),
    h('section', { class: 'panel center' },
      qr,
      h('p', { class: 'url' }, url),
      h('p', { class: 'muted small' }, 'Naskenujte fotoaparátem druhého telefonu. Každý má v aplikaci jen svá vlastní data, vaše účtenky se nesdílí.'),
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn primary', onclick: () => navigator.share ? navigator.share({ title: 'Účtenky', text: 'Aplikace na ukládání a hledání účtenek', url }).catch(() => {}) : copy(url) }, icon('share', 18), 'Sdílet odkaz'),
        h('button', { class: 'btn', onclick: () => copy(url) }, icon('copy', 18), 'Kopírovat'))),
    h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, 'Přeposlání účtenky'),
      h('p', { class: 'muted small' }, 'Otevřete účtenku a klepněte na „Přeposlat“. Odešle se fotka nebo PDF i s rozpoznanými údaji – e-mailem, přes Zprávy, WhatsApp a podobně. Hodí se třeba pro účetní nebo reklamaci.')),
    h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, 'Instalace na plochu'),
      h('ol', { class: 'steps' },
        h('li', {}, 'Otevřete odkaz v Safari (na Androidu v Chrome).'),
        h('li', {}, 'Klepněte na Sdílet ', h('span', { class: 'kbd' }, '⬆︎'), ' a zvolte „Přidat na plochu“.'),
        h('li', {}, 'Spouštějte aplikaci z ikony na ploše.'))),
    tabbar(),
  );
}

async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('Zkopírováno'); } catch { toast(text, 5000); }
}

// ---------- Nastavení ----------

async function renderSettings() {
  const clientId = await drive.getClientId();
  const connected = await drive.isConnected();
  const lastSync = await db.getMeta('driveLastSync');
  const persisted = await navigator.storage?.persisted?.();
  const estimate = await navigator.storage?.estimate?.().catch(() => null);
  const idInput = h('input', { value: clientId, placeholder: '…apps.googleusercontent.com', autocomplete: 'off', spellcheck: 'false' });

  mount(
    h('header', { class: 'home-head' }, h('div', {}, h('p', { class: 'eyebrow' }, `Verze ${APP_VERSION}`), h('h1', { class: 'large-title' }, 'Nastavení'))),
    h('div', { id: 'syncbar' }),
    h('section', { class: 'panel form-panel' },
      h('h2', { class: 'panel-title' }, '☁️ Záloha na Google Disk'),
      h('p', { class: 'muted small' }, 'Po každé změně se účtenky nahrají do složky „Účtenky“ na vašem Disku. Aplikace vidí jen soubory, které sama vytvořila.'),
      connected
        ? [
            h('p', { class: 'status ok' }, '✅ Připojeno', lastSync ? h('small', {}, `Poslední záloha ${new Date(lastSync).toLocaleString('cs-CZ')}`) : null),
            h('button', { class: 'btn primary', onclick: async () => { await db.setMeta('driveDirty', true); await trySync({ interactive: true }); render(); } }, 'Zálohovat teď'),
            h('button', { class: 'btn', onclick: restoreFromDrive }, 'Obnovit z Disku'),
            h('button', { class: 'btn danger', onclick: async () => { await drive.disconnect(); state.syncStatus = ''; render(); } }, 'Odpojit Google'),
          ]
        : [
            field('Google Client ID', idInput, 'Jednorázové nastavení – postup je v návodu.'),
            h('button', { class: 'btn', onclick: async () => { await drive.setClientId(idInput.value); toast('Uloženo'); render(); } }, 'Uložit Client ID'),
            h('button', { class: 'btn primary', disabled: !clientId, onclick: async () => {
              try {
                await drive.connect();
                toast('Připojeno ke Google Disku');
                await db.setMeta('driveDirty', true);
                await trySync({ interactive: true });
              } catch (e) { toast(e.message, 5000); }
              render();
            } }, 'Připojit Google Disk'),
          ]),
    h('section', { class: 'panel form-panel' },
      h('h2', { class: 'panel-title' }, '💾 Záloha do souboru'),
      h('p', { class: 'muted small' }, 'Všechny účtenky včetně fotek v jednom souboru – třeba pro přenos do jiného telefonu.'),
      h('button', { class: 'btn', onclick: exportBackup }, 'Exportovat zálohu'),
      h('button', { class: 'btn', onclick: () => pickFile({ accept: 'application/json,.json' }).then((f) => f[0] && importBackup(f[0])) }, 'Načíst zálohu ze souboru'),
      h('button', { class: 'btn', onclick: exportCsv }, 'Export do tabulky (CSV)')),
    h('section', { class: 'panel' },
      h('h2', { class: 'panel-title' }, '📱 Úložiště'),
      h('p', { class: 'muted small' },
        `${state.receipts.length} ${plural(state.receipts.length, 'účtenka', 'účtenky', 'účtenek')}` +
        (estimate ? ` · zabráno ${(estimate.usage / 1048576).toFixed(1)} MB` : '') +
        (persisted ? ' · data jsou chráněná před automatickým smazáním' : ' · tip: přidejte si aplikaci na plochu, aby Safari data nemazal')),
      h('p', { class: 'muted small' }, 'Fotky se ukládají zmenšené (max. 1600 px, obvykle 150–400 kB). Text se rozpoznává přímo v telefonu, nic se neposílá na cizí servery.')),
    tabbar(),
  );
  renderSyncBar();
}

async function restoreFromDrive() {
  try {
    if (!(await drive.hasValidToken())) await drive.connect({ silent: true });
    busy('Stahuji zálohu…');
    const { makeThumb } = await import('./ocr.js');
    const n = await drive.restore(busy, makeThumb);
    await load();
    busy();
    toast(n ? `Obnoveno ${n} účtenek` : 'Vše už v telefonu je');
  } catch (e) {
    busy();
    toast(e.message, 5000);
  }
}

const blobToDataUrl = (blob) => new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(blob); });

async function exportBackup() {
  busy('Připravuji zálohu…');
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
    busy('Načítám zálohu…');
    const data = JSON.parse(await file.text());
    if (data.app !== 'uctenky' || !Array.isArray(data.receipts)) throw new Error('Toto není záloha Účtenek.');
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
    toast(`Načteno ${n} účtenek`);
    if (n) markDirtyAndSync();
    render();
  } catch (e) {
    busy();
    toast('Zálohu nejde načíst: ' + e.message, 5000);
  }
}

function exportCsv() {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [['Datum', 'Prodejce', 'IČO', 'Číslo dokladu', 'Celkem', 'Měna', 'Kategorie', 'Položky', 'Poznámka', 'Štítky']];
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
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  if (await db.getMeta('driveDirty')) trySync();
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
  mount(h('div', { class: 'empty' }, h('p', {}, 'Aplikaci se nepodařilo spustit: ' + e.message)));
});
