// Záruky, duplicity, rozpočty a filtry – čisté funkce (testovatelné bez prohlížeče).
import { t, tp } from './i18n.js';
import { normalize } from './text.js';

// Spotřebitel má v ČR na zboží 24 měsíců. U potravin, drogerie apod. záruku neevidujeme.
export const DEFAULT_WARRANTY = { elektronika: 24, dum: 24, obleceni: 24, sport: 24 };
export const WARRANTY_OPTIONS = [0, 6, 12, 24, 36, 60];

export function defaultWarranty(category) {
  return DEFAULT_WARRANTY[category] || 0;
}

/** Datum konce záruky (ISO) nebo null. */
export function warrantyEnd(r) {
  if (!r.warrantyMonths || !r.date) return null;
  const [y, m, d] = r.date.split('-').map(Number);
  const end = new Date(y, m - 1 + r.warrantyMonths, d);
  // 31. 1. + 1 měsíc → poslední den února, ne 3. března
  if (end.getDate() !== d) end.setDate(0);
  return `${end.getFullYear()}-${String(end.getMonth() + 1).padStart(2, '0')}-${String(end.getDate()).padStart(2, '0')}`;
}

export function daysLeft(iso, now = new Date()) {
  if (!iso) return null;
  const [y, m, d] = iso.split('-').map(Number);
  const end = new Date(y, m - 1, d, 23, 59, 59);
  return Math.ceil((end - now) / 86_400_000);
}

export function inWarranty(r, now = new Date()) {
  const left = daysLeft(warrantyEnd(r), now);
  return left != null && left >= 0;
}

/** Účtenky, kterým záruka končí do `days` dní (seřazené od nejbližší). */
export function expiringWarranties(receipts, days = 60, now = new Date()) {
  return receipts
    .map((r) => ({ r, left: daysLeft(warrantyEnd(r), now) }))
    .filter((x) => x.left != null && x.left >= 0 && x.left <= days)
    .sort((a, b) => a.left - b.left);
}

export function formatLeft(days) {
  if (days == null) return '';
  if (days < 0) return t('záruka skončila');
  if (days === 0) return t('končí dnes');
  if (days < 31) return t('zbývá {0}', [tp(days, 'den')]);
  const months = Math.round(days / 30.4);
  if (months < 12) return t('zbývá {0}', [tp(months, 'měsíc')]);
  const years = Math.floor(months / 12);
  const rest = months % 12;
  return t('zbývá {0}', [tp(years, 'rok') + (rest ? ' ' + tp(rest, 'měsíc') : '')]);
}

// ---------- Duplicity ----------

const merchantKey = (s) => normalize(s).replace(/[^a-z0-9]/g, '');

/** Najde už uloženou účtenku, která je nejspíš stejná (stejné datum a částka, stejný prodejce/IČO). */
export function findDuplicate(receipts, r) {
  if (r.total == null || !r.date) return null;
  return receipts.find((x) => x.id !== r.id && x.total === r.total && x.date === r.date && (
    (r.ico && x.ico === r.ico) ||
    (merchantKey(r.merchant) && merchantKey(x.merchant) === merchantKey(r.merchant)) ||
    (r.invoiceNumber && x.invoiceNumber === r.invoiceNumber)
  )) || null;
}

// ---------- Rozpočty ----------

/** Stav rozpočtů za měsíc: [{ category, limit, spent, ratio }] */
export function budgetStatus(receipts, budgets, month) {
  return Object.entries(budgets || {})
    .filter(([, limit]) => limit > 0)
    .map(([category, limit]) => {
      const spent = receipts
        .filter((r) => r.category === category && r.currency === 'CZK' && r.total != null && r.date?.startsWith(month))
        .reduce((s, r) => s + effectiveTotal(r), 0);
      return { category, limit, spent, ratio: spent / limit };
    })
    .sort((a, b) => b.ratio - a.ratio);
}

// ---------- Filtry ----------

export const EMPTY_FILTER = { from: '', to: '', min: null, max: null, category: null, tag: '', warranty: false, sort: 'new' };

export function isFilterActive(f) {
  return Boolean(f.from || f.to || f.min != null || f.max != null || f.tag || f.warranty || f.sort !== 'new');
}

export function applyFilter(list, f, now = new Date()) {
  let out = list.filter((r) =>
    (!f.from || (r.date && r.date >= f.from)) &&
    (!f.to || (r.date && r.date <= f.to)) &&
    (f.min == null || (r.total != null && r.total >= f.min)) &&
    (f.max == null || (r.total != null && r.total <= f.max)) &&
    (!f.category || r.category === f.category) &&
    (!f.tag || (r.tags || []).some((t) => normalize(t) === normalize(f.tag))) &&
    (!f.warranty || inWarranty(r, now)));
  if (f.sort === 'old') out = [...out].sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  else if (f.sort === 'high') out = [...out].sort((a, b) => (b.total ?? -Infinity) - (a.total ?? -Infinity));
  else if (f.sort === 'low') out = [...out].sort((a, b) => (a.total ?? Infinity) - (b.total ?? Infinity));
  return out;
}

export function allTags(receipts) {
  const seen = new Map();
  for (const r of receipts) for (const tg of r.tags || []) if (!seen.has(normalize(tg))) seen.set(normalize(tg), tg);
  return [...seen.values()].sort((a, b) => a.localeCompare(b, 'cs'));
}

// ---------- Vrácené zboží ----------

/** Částka po odečtení vrácených položek. */
export function effectiveTotal(r) {
  if (r.total == null) return null;
  if (r.returnedAll) return 0;
  const back = (r.items || []).filter((i) => i.returned && i.price > 0).reduce((s, i) => s + i.price, 0);
  return Math.max(0, Math.round((r.total - back) * 100) / 100);
}

export function returnedAmount(r) {
  return r.total == null ? 0 : Math.round((r.total - effectiveTotal(r)) * 100) / 100;
}

// ---------- Vývoj cen ----------

const STOP = new Set(['ks', 'kg', 'g', 'l', 'ml', 'x', 'a', 'b', 'c', 'd']);
export function itemTokens(name) {
  return normalize(name).replace(/[^a-z0-9%]+/g, ' ').split(' ')
    .filter((t) => t.length > 1 && !STOP.has(t) && !/^\d+$/.test(t));
}

function similarity(a, b) {
  const A = new Set(a);
  const B = new Set(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / Math.min(A.size, B.size);
}

/**
 * Kde a za kolik se položka kupovala. Vrací { rows: [{ date, merchant, price, unit, receiptId }], cheapest }.
 * Podobné názvy („MÁSLO 250G“ / „Máslo Jihočeské 250 g“) se berou jako stejná položka.
 */
export function priceHistory(receipts, itemName) {
  const q = itemTokens(itemName);
  const rows = [];
  for (const r of receipts) {
    for (const it of r.items || []) {
      if (it.price == null || it.price <= 0 || it.returned) continue;
      if (similarity(q, itemTokens(it.name)) < 0.75) continue;
      const qty = it.quantity && it.quantity > 0 ? it.quantity : 1;
      rows.push({ date: r.date, merchant: r.merchant || t('Neznámý'), name: it.name, price: it.price, unit: Math.round((it.price / qty) * 100) / 100, receiptId: r.id });
    }
  }
  rows.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  const byMerchant = {};
  for (const row of rows) {
    if (!byMerchant[row.merchant] || row.unit < byMerchant[row.merchant].unit) byMerchant[row.merchant] = row;
  }
  const cheapest = Object.values(byMerchant).sort((a, b) => a.unit - b.unit);
  return { rows, cheapest };
}

// ---------- Předplatná a pravidelné platby ----------

const dayNum = (iso) => { const [y, m, d] = iso.split('-').map(Number); return Date.UTC(y, m - 1, d) / 86_400_000; };
const median = (a) => { const s = [...a].sort((x, y) => x - y); const n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };

/**
 * Pravidelné platby: stejný prodejce zhruba každý měsíc (nebo týden/rok) a podobná částka,
 * nebo účtenky ručně označené jako „pravidelná platba“.
 */
export function detectRecurring(receipts, now = new Date()) {
  const groups = {};
  for (const r of receipts) {
    if (!r.date || r.total == null || r.currency !== 'CZK') continue;
    const key = merchantKey(r.merchant) || r.ico;
    if (!key) continue;
    (groups[key] ||= []).push(r);
  }
  const out = [];
  for (const list of Object.values(groups)) {
    list.sort((a, b) => a.date.localeCompare(b.date));
    const manual = list.some((r) => r.recurring);
    const amounts = list.map((r) => effectiveTotal(r));
    const avg = amounts.reduce((s, v) => s + v, 0) / amounts.length;
    const similar = amounts.every((v) => Math.abs(v - avg) <= Math.max(20, avg * 0.15));
    let period = null;
    if (list.length >= 2) {
      const gaps = list.slice(1).map((r, i) => dayNum(r.date) - dayNum(list[i].date));
      const g = median(gaps);
      const regular = gaps.every((x) => Math.abs(x - g) <= Math.max(5, g * 0.2));
      if (regular) period = g >= 6 && g <= 8 ? 'week' : g >= 25 && g <= 35 ? 'month' : g >= 85 && g <= 95 ? 'quarter' : g >= 350 && g <= 380 ? 'year' : null;
    }
    const auto = list.length >= 3 && similar && period;
    if (!auto && !manual) continue;
    const p = period || 'month';
    const perYear = { week: 52, month: 12, quarter: 4, year: 1 }[p];
    const last = list.at(-1);
    const step = { week: 7, month: 30.44, quarter: 91.3, year: 365.25 }[p];
    const next = new Date((dayNum(last.date) + step) * 86_400_000);
    out.push({
      merchant: last.merchant || t('Neznámý'), category: last.category, period: p, count: list.length,
      amount: Math.round(avg * 100) / 100, yearly: Math.round(avg * perYear),
      lastDate: last.date, nextDate: next.toISOString().slice(0, 10),
      active: (now.getTime() / 86_400_000 - dayNum(last.date)) <= step * 1.6,
      receiptIds: list.map((r) => r.id),
    });
  }
  return out.sort((a, b) => Number(b.active) - Number(a.active) || b.yearly - a.yearly);
}

// ---------- Synchronizace domácnosti ----------

/**
 * Sloučí místní a vzdálený seznam účtenek. Novější úprava vyhrává, smazané (deleted: { id: čas }) se nevrací.
 * Vrací { merged, toAdd (jen na disku), toUpdate (novější na disku), toDelete (smazané jinde) }.
 */
export function mergeReceipts(local, remote, localDeleted = {}, remoteDeleted = {}) {
  const deleted = { ...remoteDeleted };
  for (const [id, t] of Object.entries(localDeleted)) deleted[id] = Math.max(t, deleted[id] || 0);
  const L = new Map(local.map((r) => [r.id, r]));
  const R = new Map(remote.map((r) => [r.id, r]));
  const stamp = (r) => r.updatedAt || r.createdAt || 0;
  const toAdd = [];
  const toUpdate = [];
  const toDelete = [];
  const merged = [];
  for (const id of new Set([...L.keys(), ...R.keys()])) {
    const l = L.get(id);
    const r = R.get(id);
    const newest = Math.max(l ? stamp(l) : 0, r ? stamp(r) : 0);
    if (deleted[id] && deleted[id] >= newest) {
      if (l) toDelete.push(l);
      continue;
    }
    if (l && r) {
      if (stamp(r) > stamp(l)) { toUpdate.push(r); merged.push(r); } else merged.push(l);
    } else if (r) { toAdd.push(r); merged.push(r); } else merged.push(l);
  }
  return { merged, toAdd, toUpdate, toDelete, deleted };
}
