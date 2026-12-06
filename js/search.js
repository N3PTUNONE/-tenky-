// Fulltextové vyhledávání: všechna slova musí sedět, bez ohledu na diakritiku a velikost písmen.
import { normalize } from './text.js';
import { categoryById } from './categorizer.js';
import { monthName } from './i18n.js';

const MONTHS = ['leden', 'unor', 'brezen', 'duben', 'kveten', 'cerven', 'cervenec', 'srpen', 'zari', 'rijen', 'listopad', 'prosinec'];

export function searchIndex(r) {
  const parts = [r.merchant, r.ico, r.note, r.rawText, categoryById(r.category).name, ...(r.tags || [])];
  for (const it of r.items || []) parts.push(it.name);
  if (r.date) {
    const [y, m, d] = r.date.split('-').map(Number);
    parts.push(`${d}.${m}.${y}`, `${d}. ${m}. ${y}`, String(y), MONTHS[m - 1], monthName(m));
  }
  if (r.total != null) {
    const fixed = r.total.toFixed(2);
    parts.push(fixed, fixed.replace('.', ','), String(Math.round(r.total)), r.currency);
  }
  return normalize(parts.filter(Boolean).join(' ')).replace(/\s+/g, ' ');
}

export function search(receipts, query) {
  const tokens = normalize(query).split(/\s+/).filter(Boolean);
  if (!tokens.length) return receipts;
  return receipts.filter((r) => {
    const idx = r._idx || (r._idx = searchIndex(r));
    return tokens.every((t) => idx.includes(t));
  });
}
