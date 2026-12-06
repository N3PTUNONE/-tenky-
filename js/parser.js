// Heuristický rozbor textu účtenky: prodejce, IČO, datum, celková částka, položky.
// Nepoužívá internet ani AI, jen pravidla. Vše jde v aplikaci ručně opravit.
import { normalize, toISO } from './text.js';
import { knownMerchant, guessCategory } from './categorizer.js';

// Částka na konci řádku: „1 234,50“, „12.90 Kč“, „-5,00 A“, „99,90 CZK B“, „12, 90“
const AMOUNT_AT_END =
  /(-?\d{1,3}(?:[  .]\d{3})+[.,]\s?\d{2}|-?\d+\s?[.,]\s?\d{2})\s*(?:kč|kc|czk|eur|€|,-)?\s*(?:[a-d]|\d{1,2}\s?%)?\s*$/i;

export function parseAmount(raw) {
  let s = String(raw).replace(/[\s ]/g, '');
  const last = Math.max(s.lastIndexOf(','), s.lastIndexOf('.'));
  if (last >= 0) {
    s = s.slice(0, last).replace(/[.,]/g, '') + '.' + s.slice(last + 1);
  }
  const v = Number.parseFloat(s);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}

export function amountAtEnd(line) {
  const m = AMOUNT_AT_END.exec(line);
  if (!m) return null;
  const value = parseAmount(m[1]);
  if (value == null) return null;
  return { value, index: m.index };
}

function detectCurrency(text) {
  const t = normalize(text);
  const eur = t.includes('€') || /\beur\b/.test(t);
  const czk = /\bkc\b|czk/.test(t);
  return eur && !czk ? 'EUR' : 'CZK';
}

// ---------- Celková částka ----------

const TOTAL_KEYWORDS = [
  ['celkem k uhrade', 12], ['celkem k platbe', 12], ['castka k uhrade', 11], ['celkem s dph', 11], ['celkem vc. dph', 11],
  ['celkem vcetne dph', 11], ['k uhrade', 10], ['k zaplaceni', 10], ['k platbe', 10], ['grand total', 10], ['amount due', 10],
  ['celkova castka', 9], ['celkova cena', 9], ['cena celkem', 9], ['zaplatit', 8],
  ['celkem', 8], ['spolu', 6], ['suma', 6], ['total', 6], ['summe', 6],
  ['zaplaceno', 5], ['platba kartou', 4], ['karta', 2], ['hotovost', 2],
];
const NOT_TOTAL = ['mezisoucet', 'dph', 'zaklad', 'sazba', 'vraceno', 'vratit', 'bez dph', 'pocet polozek', 'uspora', 'zaloh', 'uhrazeno zalohou'];

function detectTotal(lines) {
  // QR platba na faktuře: SPD*1.0*ACC:…*AM:1234.50*
  for (const [i, line] of lines.entries()) {
    const m = /SPD\*1\.0\*.*?\bAM:(\d+(?:\.\d{1,2})?)/.exec(line);
    if (m) return { value: Math.round(Number.parseFloat(m[1]) * 100) / 100, index: i };
  }
  let best = null;
  lines.forEach((line, i) => {
    const n = normalize(line);
    const scores = TOTAL_KEYWORDS.filter(([k]) => n.includes(k)).map(([, s]) => s);
    if (!scores.length) return;
    const score = Math.max(...scores);
    if (score < 10 && NOT_TOTAL.some((k) => n.includes(k))) return;
    if (n.includes('bez dph') && !/(s|vc\.?|vcetne) dph/.test(n)) return;
    let value = amountAtEnd(line)?.value ?? null;
    if (value == null && i + 1 < lines.length) value = amountAtEnd(lines[i + 1])?.value ?? null;
    if (value == null || value <= 0) return;
    if (!best || score > best.score || (score === best.score && value > best.value)) {
      best = { score, value, index: i };
    }
  });
  if (best) return { value: best.value, index: best.index };
  // bez klíčového slova: největší částka
  const amounts = lines.map((l) => amountAtEnd(l)?.value).filter((v) => v != null && v > 0);
  return { value: amounts.length ? Math.max(...amounts) : null, index: null };
}

// ---------- Datum ----------

const DATE_PATTERNS = [
  // 06.12.2026, 6. 12. 2026, 06/12/2026, 06-12-2026
  [/(?<!\d)(\d{1,2})\s?[./-]\s?(\d{1,2})\s?[./-]\s?(\d{4})(?!\d)/g, (m) => [+m[3], +m[2], +m[1]]],
  // 2026-12-06
  [/(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/g, (m) => [+m[1], +m[2], +m[3]]],
  // 06.12.26
  [/(?<!\d)(\d{1,2})\.(\d{1,2})\.(\d{2})(?![\d.])/g, (m) => [2000 + +m[3], +m[2], +m[1]]],
];

function validDate(y, m, d) {
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1) return false;
  return d <= new Date(y, m, 0).getDate();
}

function detectDate(lines, now) {
  const latest = new Date(now.getTime() + 2 * 86400000);
  const candidates = [];
  for (const line of lines) {
    const n = normalize(line);
    const priority = /splatnost|due date|platnost|zaruk|expir/.test(n) ? -1
      : /uskutec|duzp|zdanitel/.test(n) ? 2
      : /datum|date|prodej|vystaven/.test(n) ? 1 : 0;
    for (const [re, build] of DATE_PATTERNS) {
      for (const m of line.matchAll(re)) {
        const [y, mo, d] = build(m);
        if (!validDate(y, mo, d)) continue;
        const date = new Date(y, mo - 1, d, 12);
        if (date > latest) continue;
        candidates.push({ iso: toISO(y, mo, d), priority, time: date.getTime() });
      }
    }
  }
  candidates.sort((a, b) => b.priority - a.priority || a.time - b.time);
  return candidates[0]?.iso ?? null;
}

// ---------- IČO ----------

function detectICO(lines) {
  const sup = supplierBlock(lines);
  for (const line of sup || lines) {
    const m = /\bI[CČ]\s*O?\s*[:.]?\s*(\d{8})\b/i.exec(line);
    if (m) return m[1];
  }
  return '';
}

// ---------- Prodejce ----------

const HEADER_NOISE = [
  'danovy doklad', 'uctenka', 'pokladni doklad', 'zjednodusen', 'faktura', 'dic', 'ico', 'ic:', 'tel',
  'www', 'http', '@', 'provozovna', 'pokladna', 'kasa', 'datum', 'cislo', 'dokladu', 'vitejte', 'dekujeme',
  'eet', 'fik', 'bkp', 'doklad', 'ulice', 'nam.', 'psc',
];

export function cleanMerchant(line) {
  const t = line.replace(/^[\s*\-=_#.:]+|[\s*\-=_#:]+$/g, '');
  if (t.length > 3 && t === t.toUpperCase() && /[A-ZÁ-Ž]/.test(t)) {
    return t.toLowerCase().replace(/(^|\s)(\p{L})/gu, (_, s, c) => s + c.toUpperCase())
      .replace(/\bS\.r\.o\.?/i, 's.r.o.').replace(/\bA\.s\.?/i, 'a.s.');
  }
  return t;
}

// Faktura: údaje dodavatele (prodejce), ne odběratele (vás).
function supplierBlock(lines) {
  const start = lines.findIndex((l) => /^(dodavatel|prodavajici|supplier|seller|vystavil)\b/i.test(normalize(l)));
  if (start < 0) return null;
  let end = lines.findIndex((l, i) => i > start && /^(odberatel|kupujici|prijemce|customer|buyer|fakturacni adresa|dodaci adresa)\b/i.test(normalize(l)));
  if (end < 0 || end - start > 10) end = Math.min(lines.length, start + 8);
  const first = lines[start].replace(/^\s*\S+\s*:?\s*/, '');
  return [first, ...lines.slice(start + 1, end)].filter(Boolean);
}

function emailSender(lines) {
  const m = /^(?:from:\s*)?"?([^"<@\n]{2,60}?)"?\s*<[^>]+@[^>]+>$/i.exec(lines[0] || '');
  if (!m || /no-?reply|info|noreply/i.test(m[1])) return null;
  return m[1].trim();
}

function detectMerchant(lines) {
  const sup = supplierBlock(lines);
  if (sup) {
    const known = knownMerchant(sup.join('\n'));
    if (known) return known.name;
    const line = sup.find((l) => (l.match(/\p{L}/gu) || []).length >= 3 && !/\d{3}\s?\d{2}|ic|dic/i.test(normalize(l).slice(0, 4)));
    if (line) return cleanMerchant(line);
  }
  const sender = emailSender(lines);
  const head = lines.slice(0, 10);
  const known = knownMerchant(head.join('\n')) || knownMerchant(lines.join('\n'));
  if (known) return known.name;
  if (sender) return sender;

  for (const line of head) {
    const n = normalize(line);
    const letters = (line.match(/\p{L}/gu) || []).length;
    const nonSpace = line.replace(/\s/g, '').length;
    if (letters < 3 || letters * 2 < nonSpace) continue;
    if (HEADER_NOISE.some((k) => n.includes(k))) continue;
    if (amountAtEnd(line)) continue;
    return cleanMerchant(line);
  }
  const legal = lines.find((l) => /s\.\s?r\.\s?o|a\.\s?s\.|spol\./i.test(l));
  return legal ? cleanMerchant(legal) : '';
}

// ---------- Položky ----------

const ITEM_NOISE = [
  'celkem', 'k uhrade', 'k zaplaceni', 'mezisoucet', 'dph', 'zaklad', 'sazba', 'hotovost', 'karta',
  'platba', 'vraceno', 'zaplaceno', 'suma', 'total', 'zaokrouhl', 'visa', 'mastercard', 'ic', 'dic', 'ico',
  'datum', 'cas', 'pokladna', 'body', 'bonus', 'uspora', 'spolu', 'fik', 'bkp', 'tel',
];
const ITEM_NOISE_RE = new RegExp('(^|[^a-z])(' + ITEM_NOISE.join('|') + ')([^a-z]|$)');
const QTY_RE = /(?<![\p{L}\d])(\d+(?:[.,]\d+)?)(?:\s*(?:x|×|\*)|\s+ks)(?![\p{L}])\s*(?:\d+\s?[.,]\s?\d{2})?/iu;

function detectItems(lines, totalIndex) {
  const end = totalIndex ?? lines.length;
  const items = [];
  let pendingName = null;

  for (const line of lines.slice(0, end)) {
    const n = normalize(line);
    if (ITEM_NOISE_RE.test(n)) { pendingName = null; continue; }
    const amount = amountAtEnd(line);
    if (!amount) {
      const letters = (line.match(/\p{L}/gu) || []).length;
      pendingName = letters >= 3 ? line : null;
      continue;
    }
    let name = line.slice(0, amount.index).trim();
    let quantity = 1;
    const q = QTY_RE.exec(name);
    if (q) {
      quantity = Number.parseFloat(q[1].replace(',', '.')) || 1;
      name = (name.slice(0, q.index) + name.slice(q.index + q[0].length)).trim();
    }
    // sloupce faktury (množství, cena za kus, DPH) oddělené více mezerami
    name = name.replace(/(\s{2,}[\d\s.,%]*(?:ks|kus|hod|m|kg|l|%)?)+$/i, '');
    name = name.replace(/^[\s*\-=.:]+|[\s*\-=.:]+$/g, '');
    if ((name.match(/\p{L}/gu) || []).length < 2) {
      // „5 x 2,90“ pod položkou = množství předchozí položky
      if (q && !pendingName && items.length) {
        items[items.length - 1].quantity = quantity;
        continue;
      }
      if (!pendingName) continue;
      name = pendingName.trim();
    }
    pendingName = null;
    items.push({ name, quantity, price: amount.value });
  }
  return items.length > 80 ? [] : items;
}

// ---------- Hlavní funkce ----------

export function parseReceipt(text, now = new Date()) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => fixOcrDigits(l.trim()))
    .filter(Boolean);
  const total = detectTotal(lines);
  const merchant = detectMerchant(lines);
  return {
    merchant,
    ico: detectICO(lines),
    date: detectDate(lines, now),
    total: total.value,
    currency: detectCurrency(text),
    items: detectItems(lines, total.index),
    category: guessCategory(merchant, text),
    invoiceNumber: detectInvoiceNumber(lines),
  };
}

// Časté chyby OCR v číslech: „29,9O“ → „29,90“, „l2,50“ → „12,50“
// a smetí z okraje papíru: „| Mléko … 19,90 B     »“
function fixOcrDigits(line) {
  return line
    .replace(/^(?:[|{}\[\]()!¦]+\s*)+/, '')
    .replace(/^\S{1,2}\s{3,}(?=\p{L})/u, '')
    .replace(/(?:\s{3,}\S{1,2})+$/, '')
    .replace(/\s*[|{}\[\]¦]+$/, '')
    .trim()
    .replace(/(\d[.,]\d?)[Oo]\b/g, '$10')
    .replace(/(\d)[Oo](?=\d)/g, '$10')
    .replace(/\b[lI](?=\d[\d ]*[.,]\d{2}\b)/g, '1')
    .replace(/(\d),\s(\d{2})\b/g, '$1,$2');
}

function detectInvoiceNumber(lines) {
  for (const line of lines) {
    const n = normalize(line);
    const m = /(?:faktura|danovy doklad|cislo (?:faktury|dokladu)|doklad c\.|invoice|variabilni symbol|order|objednavk[ay])\s*(?:c\.|cislo|no\.?|number|#)?\s*:?\s*([a-z]{0,4}[-/]?\d[\d\-/]{3,})/i.exec(n);
    if (m) return m[1].toUpperCase();
  }
  return '';
}

/** Spojí text stran; řádky, které se na konci jedné a začátku další fotky opakují (překryv), vezme jen jednou. */
export function joinPages(pages) {
  const norm = (l) => normalize(l).replace(/[^a-z0-9]/g, '');
  let out = [];
  for (const page of pages) {
    const lines = String(page || '').split(/\r?\n/).filter((l) => l.trim());
    let skip = 0;
    for (let k = Math.min(8, out.length, lines.length); k > 0; k--) {
      const tail = out.slice(-k).map(norm).join('|');
      const head = lines.slice(0, k).map(norm).join('|');
      if (tail && tail === head) { skip = k; break; }
    }
    out = out.concat(lines.slice(skip));
  }
  return out.join('\n');
}

