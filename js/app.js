import { db, newId, requestPersistence } from './db.js';
import { parseReceipt } from './parser.js';
import { search } from './search.js';
import { CATEGORIES, categoryById } from './categorizer.js';
import { formatAmount, formatDate, todayISO, normalize } from './text.js';
import * as drive from './drive.js';

// ---------- Pomocné funkce pro DOM (text se vkládá vždy jako text, nikdy jako HTML) ----------

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const $app = document.getElementById('app');
const state = {
  receipts: [],
  query: '',
  category: null,
  view: 'list', // list | detail | edit | settings
  current: null,
  draft: null,
  syncStatus: '',
};

function toast(msg, ms = 2600) {
  const t = h('div', { class: 'toast', role: 'status' }, msg);
  document.body.append(t);
  setTimeout(() => t.remove(), ms);
}

function busy(msg) {
  let el = document.querySelector('.busy');
  if (!msg) { el?.remove(); return; }
  if (!el) {
    el = h('div', { class: 'busy' }, h('div', { class: 'spinner' }), h('p'));
    document.body.append(el);
  }
  el.querySelector('p').textContent = msg;
}

// ---------- Navigace (podpora gesta zpět) ----------

function go(view, data = {}, push = true) {
  Object.assign(state, { view }, data);
  if (push) history.pushState({ view, id: state.current?.id }, '');
  render();
  window.scrollTo(0, 0);
}

window.addEventListener('popstate', (e) => {
  const s = e.state || { view: 'list' };
  if (state.view === 'edit' && state.draft) {
    const d = state.draft;
    if ((d._dirty || d.isNew) && !confirm(d.isNew ? 'Zahodit tuto účtenku?' : 'Zahodit neuložené změny?')) {
      history.pushState({ view: 'edit' }, '');
      return;
    }
    if (d.isNew && d.fileId) db.deleteFile(d.fileId);
    state.draft = null;
  }
  const current = s.id ? state.receipts.find((r) => r.id === s.id) : null;
  go(s.view === 'edit' && !state.draft ? 'list' : s.view, { current }, false);
});

// ---------- Data ----------

async function load() {
  state.receipts = (await db.allReceipts()).sort(byDateDesc);
}

function byDateDesc(a, b) {
  return (b.date || '').localeCompare(a.date || '') || (b.createdAt || 0) - (a.createdAt || 0);
}

// ---------- Import ----------

const inputs = {
  camera: h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true }),
  photo: h('input', { type: 'file', accept: 'image/*', hidden: true }),
  file: h('input', { type: 'file', accept: 'application/pdf,image/*', hidden: true }),
};
for (const input of Object.values(inputs)) {
  document.body.append(input);
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    input.value = '';
    if (file) await importFile(file);
  });
}

async function importFile(file) {
  closeSheet();
  try {
    busy('Načítám…');
    const { processFile } = await import('./ocr.js');
    const res = await processFile(file, busy);
    const parsed = parseReceipt(res.text);
    const fileId = newId();
    await db.putFile(fileId, res.blob);
    state.draft = {
      id: newId(),
      createdAt: Date.now(),
      isNew: true,
      fileId,
      fileType: res.type,
      thumb: res.thumb,
      rawText: res.text,
      merchant: parsed.merchant,
      ico: parsed.ico,
      date: parsed.date || todayISO(),
      dateGuessed: !parsed.date,
      total: parsed.total,
      currency: parsed.currency,
      category: parsed.category,
      items: parsed.items,
      note: '',
      tags: [],
    };
    busy();
    go('edit');
  } catch (e) {
    console.error(e);
    busy();
    toast('Soubor se nepodařilo zpracovat: ' + e.message, 5000);
  }
}

function manualDraft() {
  closeSheet();
  state.draft = {
    id: newId(), createdAt: Date.now(), isNew: true, fileId: null, fileType: null, thumb: null,
    rawText: '', merchant: '', ico: '', date: todayISO(), total: null, currency: 'CZK',
    category: 'ostatni', items: [], note: '', tags: [],
  };
  go('edit');
}

function openSheet() {
  closeSheet();
  const sheet = h('div', { class: 'sheet-backdrop', onclick: (e) => { if (e.target === sheet) closeSheet(); } },
    h('div', { class: 'sheet' },
      h('h2', {}, 'Přidat účtenku'),
      h('button', { class: 'sheet-btn', onclick: () => inputs.camera.click() }, '📷  Vyfotit účtenku'),
      h('button', { class: 'sheet-btn', onclick: () => inputs.photo.click() }, '🖼️  Vybrat z fotek'),
      h('button', { class: 'sheet-btn', onclick: () => inputs.file.click() }, '📄  Vybrat soubor (PDF, obrázek)'),
      h('button', { class: 'sheet-btn', onclick: manualDraft }, '✏️  Zadat ručně'),
      h('button', { class: 'sheet-btn cancel', onclick: closeSheet }, 'Zrušit'),
    ));
  document.body.append(sheet);
}
function closeSheet() { document.querySelector('.sheet-backdrop')?.remove(); }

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
      s === 'login' ? '☁️ Záloha čeká – klepněte pro přihlášení ke Googlu' : '⚠️ Záloha se nepovedla – klepněte pro opakování'));
  } else if (s === 'syncing') {
    bar.append(h('div', { class: 'syncbar' }, '☁️ Zálohuji na Google Disk…'));
  } else if (s === 'offline') {
    bar.append(h('div', { class: 'syncbar' }, '📴 Offline – zálohuji, až budete online'));
  }
}
window.addEventListener('online', () => trySync());

// ---------- Zobrazení: seznam ----------

function renderList() {
  const filtered = search(state.receipts, state.query)
    .filter((r) => !state.category || r.category === state.category);

  const searchInput = h('input', {
    type: 'search', class: 'search', placeholder: 'Hledat: prodejce, zboží, částka, datum…',
    value: state.query, 'aria-label': 'Hledat',
    oninput: (e) => { state.query = e.target.value; renderResults(); },
  });

  const chips = h('div', { class: 'chips' },
    h('button', { class: 'chip' + (!state.category ? ' active' : ''), onclick: () => { state.category = null; render(); } }, 'Vše'),
    CATEGORIES.filter((c) => state.receipts.some((r) => r.category === c.id)).map((c) =>
      h('button', {
        class: 'chip' + (state.category === c.id ? ' active' : ''),
        onclick: () => { state.category = state.category === c.id ? null : c.id; render(); },
      }, `${c.icon} ${c.name}`)));

  const results = h('div', { id: 'results' });

  function renderResults() {
    const list = search(state.receipts, state.query).filter((r) => !state.category || r.category === state.category);
    results.replaceChildren(...resultNodes(list));
  }

  $app.replaceChildren(
    h('header', { class: 'topbar' },
      h('h1', {}, 'Účtenky'),
      h('button', { class: 'icon-btn', 'aria-label': 'Nastavení', onclick: () => go('settings') }, '⚙️')),
    h('div', { id: 'syncbar' }),
    h('div', { class: 'search-wrap' }, searchInput),
    state.receipts.length ? chips : null,
    results,
    h('button', { class: 'fab', 'aria-label': 'Přidat účtenku', onclick: openSheet }, '+'),
  );
  results.replaceChildren(...resultNodes(filtered));
  renderSyncBar();
}

function resultNodes(list) {
  if (!state.receipts.length) {
    return [h('div', { class: 'empty' },
      h('p', { class: 'big' }, '🧾'),
      h('p', {}, 'Zatím tu nejsou žádné účtenky.'),
      h('p', {}, 'Klepněte na + a účtenku vyfoťte nebo vyberte soubor.'))];
  }
  if (!list.length) return [h('div', { class: 'empty' }, h('p', {}, 'Nic nenalezeno.'))];

  const sums = {};
  for (const r of list) if (r.total != null) sums[r.currency] = (sums[r.currency] || 0) + r.total;
  const summary = h('p', { class: 'summary' },
    `${list.length} ${plural(list.length, 'účtenka', 'účtenky', 'účtenek')} · celkem `,
    Object.entries(sums).map(([c, v]) => formatAmount(v, c)).join(' + ') || '0 Kč');

  const nodes = [summary];
  let month = null;
  for (const r of list) {
    const m = r.date ? r.date.slice(0, 7) : 'bez data';
    if (m !== month) {
      month = m;
      nodes.push(h('h3', { class: 'month' }, monthLabel(m)));
    }
    const cat = categoryById(r.category);
    nodes.push(h('button', { class: 'card', onclick: () => go('detail', { current: r }) },
      r.thumb ? h('img', { class: 'thumb', src: r.thumb, alt: '' }) : h('div', { class: 'thumb placeholder' }, cat.icon),
      h('div', { class: 'card-body' },
        h('div', { class: 'card-title' }, r.merchant || 'Neznámý prodejce'),
        h('div', { class: 'card-sub' }, `${cat.icon} ${formatDate(r.date)}${r.items?.length ? ` · ${r.items.length} pol.` : ''}`),
        state.query ? matchSnippet(r) : null),
      h('div', { class: 'card-amount' }, r.total != null ? formatAmount(r.total, r.currency) : '–')));
  }
  return nodes;
}

function matchSnippet(r) {
  const tokens = normalize(state.query).split(/\s+/).filter(Boolean);
  const hit = (r.items || []).find((it) => tokens.some((t) => normalize(it.name).includes(t)));
  if (hit) return h('div', { class: 'card-hit' }, '🔎 ' + hit.name);
  if (r.note && tokens.some((t) => normalize(r.note).includes(t))) return h('div', { class: 'card-hit' }, '🔎 ' + r.note);
  return null;
}

const MONTHS = ['leden', 'únor', 'březen', 'duben', 'květen', 'červen', 'červenec', 'srpen', 'září', 'říjen', 'listopad', 'prosinec'];
function monthLabel(m) {
  if (m === 'bez data') return 'Bez data';
  const [y, mo] = m.split('-').map(Number);
  return `${MONTHS[mo - 1][0].toUpperCase()}${MONTHS[mo - 1].slice(1)} ${y}`;
}
function plural(n, one, few, many) {
  return n === 1 ? one : n >= 2 && n <= 4 ? few : many;
}

// ---------- Zobrazení: detail ----------

async function openOriginal(r) {
  const f = await db.getFile(r.fileId);
  if (!f) { toast('Originál není v telefonu k dispozici.'); return; }
  const url = URL.createObjectURL(f.blob);
  const viewer = h('div', { class: 'viewer', onclick: () => { viewer.remove(); URL.revokeObjectURL(url); } },
    f.blob.type === 'application/pdf'
      ? h('iframe', { src: url, title: 'PDF účtenky' })
      : h('img', { src: url, alt: 'Účtenka' }),
    h('button', { class: 'viewer-close', 'aria-label': 'Zavřít' }, '✕'));
  document.body.append(viewer);
}

async function shareOriginal(r) {
  const f = await db.getFile(r.fileId);
  if (!f) return;
  const ext = f.blob.type === 'application/pdf' ? 'pdf' : 'jpg';
  const file = new File([f.blob], `uctenka-${r.date || ''}-${normalize(r.merchant || '').replace(/[^a-z0-9]+/g, '-')}.${ext}`, { type: f.blob.type });
  if (navigator.canShare?.({ files: [file] })) {
    navigator.share({ files: [file], title: r.merchant || 'Účtenka' }).catch(() => {});
  } else {
    const a = h('a', { href: URL.createObjectURL(file), download: file.name });
    a.click();
  }
}

async function deleteReceipt(r) {
  if (!confirm(`Opravdu smazat účtenku ${r.merchant || ''}?`)) return;
  await db.deleteReceipt(r.id);
  if (r.fileId) await db.deleteFile(r.fileId);
  await drive.markDeleted(r.driveFileId);
  await load();
  history.back();
  toast('Účtenka smazána');
  markDirtyAndSync();
}

function renderDetail() {
  const r = state.current;
  if (!r) { go('list', {}, false); return; }
  const cat = categoryById(r.category);
  $app.replaceChildren(
    h('header', { class: 'topbar' },
      h('button', { class: 'back', onclick: () => history.back() }, '‹ Zpět'),
      h('button', { class: 'link', onclick: () => { state.draft = structuredClone(r); go('edit'); } }, 'Upravit')),
    h('div', { class: 'detail' },
      r.thumb ? h('button', { class: 'detail-img', onclick: () => openOriginal(r) },
        h('img', { src: r.thumb, alt: 'Náhled účtenky' }), h('span', {}, r.fileType === 'application/pdf' ? 'Otevřít PDF' : 'Zobrazit celou')) : null,
      h('h2', {}, r.merchant || 'Neznámý prodejce'),
      h('p', { class: 'total' }, r.total != null ? formatAmount(r.total, r.currency) : 'Částka neuvedena'),
      h('dl', {},
        h('dt', {}, 'Datum nákupu'), h('dd', {}, formatDate(r.date) || '–'),
        h('dt', {}, 'Kategorie'), h('dd', {}, `${cat.icon} ${cat.name}`),
        r.ico ? [h('dt', {}, 'IČO'), h('dd', {}, r.ico)] : null,
        r.tags?.length ? [h('dt', {}, 'Štítky'), h('dd', {}, r.tags.join(', '))] : null,
        r.note ? [h('dt', {}, 'Poznámka'), h('dd', { class: 'pre' }, r.note)] : null),
      r.items?.length ? h('section', {},
        h('h3', {}, 'Položky'),
        h('table', { class: 'items' },
          h('tbody', {}, r.items.map((it) => h('tr', {},
            h('td', {}, it.name),
            h('td', { class: 'num' }, it.quantity && it.quantity !== 1 ? `${it.quantity}×` : ''),
            h('td', { class: 'num' }, it.price != null ? formatAmount(it.price, r.currency) : '')))))) : null,
      r.rawText ? h('details', {}, h('summary', {}, 'Rozpoznaný text'), h('pre', {}, r.rawText)) : null,
      h('div', { class: 'actions' },
        r.fileId ? h('button', { class: 'btn', onclick: () => shareOriginal(r) }, 'Sdílet / uložit originál') : null,
        h('button', { class: 'btn danger', onclick: () => deleteReceipt(r) }, 'Smazat účtenku')),
      h('p', { class: 'muted small' }, r.driveFileId ? '☁️ Zálohováno na Google Disku' : '')),
  );
}

// ---------- Zobrazení: úpravy ----------

function renderEdit() {
  const d = state.draft;
  if (!d) { go('list', {}, false); return; }
  const set = (k) => (e) => { d[k] = e.target.value; d._dirty = true; };

  const itemsBox = h('div', { class: 'edit-items' });
  function renderItems() {
    itemsBox.replaceChildren(
      ...d.items.map((it, i) => h('div', { class: 'item-row' },
        h('input', { value: it.name, placeholder: 'Položka', 'aria-label': 'Název položky', oninput: (e) => { it.name = e.target.value; d._dirty = true; } }),
        h('input', { value: numText(it.price), inputmode: 'decimal', placeholder: 'Cena', class: 'price', 'aria-label': 'Cena',
          oninput: (e) => { it.price = parseNum(e.target.value); d._dirty = true; } }),
        h('button', { class: 'icon-btn', 'aria-label': 'Odebrat položku', onclick: () => { d.items.splice(i, 1); d._dirty = true; renderItems(); } }, '✕'))),
      h('button', { class: 'link', onclick: () => { d.items.push({ name: '', quantity: 1, price: null }); renderItems(); } }, '+ Přidat položku'));
  }
  renderItems();

  $app.replaceChildren(
    h('header', { class: 'topbar' },
      h('button', { class: 'back', onclick: () => history.back() }, 'Zrušit'),
      h('h1', { class: 'small-title' }, d.isNew ? 'Nová účtenka' : 'Upravit'),
      h('button', { class: 'link strong', onclick: () => saveDraft() }, 'Uložit')),
    h('div', { class: 'form' },
      d.thumb ? h('img', { class: 'edit-thumb', src: d.thumb, alt: 'Náhled', onclick: () => openOriginal(d) }) : null,
      d.isNew && d.rawText ? h('p', { class: 'hint' }, '✨ Údaje jsem doplnil automaticky z účtenky. Zkontrolujte je prosím.') : null,
      d.isNew && d.fileId && !d.rawText?.trim() ? h('p', { class: 'hint warn' }, 'Text se nepodařilo přečíst. Doplňte údaje ručně.') : null,
      field('Prodejce', h('input', { value: d.merchant, oninput: set('merchant'), autocomplete: 'off' })),
      h('div', { class: 'row2' },
        field('Datum nákupu', h('input', { type: 'date', value: d.date || '', oninput: set('date') }),
          d.dateGuessed ? 'Datum se nenašlo, je dnešní' : null),
        field('Celkem', h('input', { value: numText(d.total), inputmode: 'decimal', oninput: (e) => { d.total = parseNum(e.target.value); d._dirty = true; } }))),
      h('div', { class: 'row2' },
        field('Kategorie', h('select', { onchange: set('category') },
          CATEGORIES.map((c) => h('option', { value: c.id, selected: c.id === d.category }, `${c.icon} ${c.name}`)))),
        field('Měna', h('select', { onchange: set('currency') },
          ['CZK', 'EUR', 'USD', 'PLN', 'GBP'].map((c) => h('option', { value: c, selected: c === d.currency }, c))))),
      field('Poznámka', h('textarea', { rows: 3, placeholder: 'Např. záruka 2 roky, služební nákup…', oninput: set('note') }, d.note || '')),
      field('Štítky (oddělte čárkou)', h('input', { value: (d.tags || []).join(', '), placeholder: 'práce, dárek, záruka',
        oninput: (e) => { d.tags = e.target.value.split(',').map((t) => t.trim()).filter(Boolean); d._dirty = true; } })),
      h('h3', {}, 'Položky'),
      itemsBox,
      h('button', { class: 'btn primary full', onclick: () => saveDraft() }, 'Uložit účtenku')),
  );
}

function field(label, input, hint) {
  return h('label', { class: 'field' }, h('span', {}, label), input, hint ? h('small', {}, hint) : null);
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
  const { isNew, _dirty, dateGuessed, _idx, ...r } = d;
  r.items = (r.items || []).filter((it) => it.name?.trim() || it.price != null);
  r.updatedAt = Date.now();
  await db.putReceipt(r);
  await load();
  state.draft = null;
  const saved = state.receipts.find((x) => x.id === r.id);
  // nahradí obrazovku úprav detailem, aby „zpět“ vedlo do seznamu
  history.replaceState({ view: 'detail', id: r.id }, '');
  go('detail', { current: saved }, false);
  toast('Uloženo');
  await requestPersistence();
  markDirtyAndSync();
}

// ---------- Zobrazení: nastavení ----------

async function renderSettings() {
  const clientId = await drive.getClientId();
  const connected = await drive.isConnected();
  const lastSync = await db.getMeta('driveLastSync');
  const persisted = await navigator.storage?.persisted?.();
  const estimate = await navigator.storage?.estimate?.().catch(() => null);

  const idInput = h('input', { value: clientId, placeholder: '…apps.googleusercontent.com', autocomplete: 'off', spellcheck: 'false' });

  $app.replaceChildren(
    h('header', { class: 'topbar' },
      h('button', { class: 'back', onclick: () => history.back() }, '‹ Zpět'),
      h('h1', { class: 'small-title' }, 'Nastavení'), h('span')),
    h('div', { class: 'form' },
      h('h3', {}, '☁️ Záloha na Google Disk'),
      h('p', { class: 'muted small' }, 'Účtenky se po každé změně nahrají do složky „Účtenky“ na vašem Google Disku. Aplikace vidí jen soubory, které sama vytvořila.'),
      field('Google Client ID', idInput, 'Jednorázové nastavení, postup je v návodu.'),
      h('button', { class: 'btn', onclick: async () => { await drive.setClientId(idInput.value); toast('Uloženo'); render(); } }, 'Uložit Client ID'),
      connected
        ? [
            h('p', {}, '✅ Připojeno' + (lastSync ? ` · poslední záloha ${new Date(lastSync).toLocaleString('cs-CZ')}` : '')),
            h('button', { class: 'btn primary', onclick: async () => { await db.setMeta('driveDirty', true); await trySync({ interactive: true }); render(); } }, 'Zálohovat teď'),
            h('button', { class: 'btn', onclick: () => restoreFromDrive() }, 'Obnovit z Disku'),
            h('button', { class: 'btn danger', onclick: async () => { await drive.disconnect(); state.syncStatus = ''; render(); } }, 'Odpojit Google'),
          ]
        : h('button', { class: 'btn primary', disabled: !clientId, onclick: async () => {
            try {
              await drive.connect();
              toast('Připojeno ke Google Disku');
              await db.setMeta('driveDirty', true);
              await trySync({ interactive: true });
            } catch (e) { toast(e.message, 5000); }
            render();
          } }, 'Připojit Google Disk'),

      h('h3', {}, '💾 Záloha do souboru'),
      h('p', { class: 'muted small' }, 'Uloží všechny účtenky včetně fotek do jednoho souboru (např. do Souborů nebo na Disk ručně).'),
      h('button', { class: 'btn', onclick: exportBackup }, 'Exportovat zálohu'),
      h('label', { class: 'btn' }, 'Načíst zálohu ze souboru',
        h('input', { type: 'file', accept: 'application/json,.json', hidden: true, onchange: (e) => importBackup(e.target.files[0]) })),
      h('button', { class: 'btn', onclick: exportCsv }, 'Export do tabulky (CSV)'),

      h('h3', {}, '📱 Úložiště'),
      h('p', { class: 'muted small' },
        `${state.receipts.length} účtenek` +
        (estimate ? ` · zabráno ${(estimate.usage / 1048576).toFixed(1)} MB` : '') +
        (persisted ? ' · data jsou chráněna před automatickým smazáním' : ' · tip: přidejte si aplikaci na plochu, aby Safari data nemazal')),
      h('p', { class: 'muted small' }, 'Účtenky (verze 0.1). Text se rozpoznává přímo v telefonu, nic se neposílá na cizí servery.'),
    ),
  );
}

async function restoreFromDrive() {
  try {
    if (!(await drive.hasValidToken())) await drive.connect({ silent: true });
    busy('Stahuji zálohu…');
    const n = await drive.restore(busy, makeThumbFromBlob);
    await load();
    busy();
    toast(n ? `Obnoveno ${n} účtenek` : 'Vše už v telefonu je');
  } catch (e) {
    busy();
    toast(e.message, 5000);
  }
}

async function makeThumbFromBlob(blob) {
  if (blob.type === 'application/pdf') return null;
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    const scale = Math.min(1, 240 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = h('canvas', { width: Math.round(img.naturalWidth * scale), height: Math.round(img.naturalHeight * scale) });
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.7);
  } finally {
    URL.revokeObjectURL(url);
  }
}

const blobToDataUrl = (blob) => new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(blob); });

async function exportBackup() {
  busy('Připravuji zálohu…');
  const receipts = [];
  for (const r of await db.allReceipts()) {
    const f = r.fileId ? await db.getFile(r.fileId) : null;
    receipts.push({ ...r, fileData: f ? await blobToDataUrl(f.blob) : null });
  }
  const blob = new Blob([JSON.stringify({ app: 'uctenky', version: 1, exportedAt: new Date().toISOString(), receipts })], { type: 'application/json' });
  busy();
  downloadOrShare(blob, `uctenky-zaloha-${todayISO()}.json`);
}

async function importBackup(file) {
  if (!file) return;
  try {
    busy('Načítám zálohu…');
    const data = JSON.parse(await file.text());
    if (data.app !== 'uctenky' || !Array.isArray(data.receipts)) throw new Error('Toto není záloha Účtenek.');
    const existing = new Set(state.receipts.map((r) => r.id));
    let n = 0;
    for (const { fileData, ...r } of data.receipts) {
      if (existing.has(r.id) || typeof r.id !== 'string') continue;
      if (fileData && r.fileId && /^data:(image\/(jpeg|png)|application\/pdf);base64,/.test(fileData)) {
        await db.putFile(r.fileId, await (await fetch(fileData)).blob());
      }
      delete r.driveFileId;
      await db.putReceipt(r);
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
  const rows = [['Datum', 'Prodejce', 'IČO', 'Celkem', 'Měna', 'Kategorie', 'Položky', 'Poznámka', 'Štítky']];
  for (const r of state.receipts) {
    rows.push([r.date, r.merchant, r.ico, r.total != null ? String(r.total).replace('.', ',') : '', r.currency,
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
  if (state.view === 'detail') renderDetail();
  else if (state.view === 'edit') renderEdit();
  else if (state.view === 'settings') renderSettings();
  else renderList();
}

async function start() {
  await load();
  history.replaceState({ view: 'list' }, '');
  render();
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  if (await db.getMeta('driveDirty')) trySync();
  await handleShared();
}

start().catch((e) => {
  console.error(e);
  $app.replaceChildren(h('div', { class: 'empty' }, h('p', {}, 'Aplikaci se nepodařilo spustit: ' + e.message)));
});

// Soubor sdílený z jiné aplikace (Android – „Sdílet do Účtenky“)
async function handleShared() {
  if (!location.search.includes('shared=1') || !('caches' in window)) return;
  history.replaceState({ view: 'list' }, '', './');
  const cache = await caches.open('uctenky-share');
  const res = await cache.match('shared-file');
  if (!res) return;
  await cache.delete('shared-file');
  const blob = await res.blob();
  const name = decodeURIComponent(res.headers.get('X-Name') || 'sdileny-soubor');
  await importFile(new File([blob], name, { type: blob.type }));
}
