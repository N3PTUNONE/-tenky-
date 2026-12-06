// Překlady. Klíčem je český text; ostatní jazyky jsou v i18n-data.js.
import { DICT, PLURALS } from './i18n-data.js';

export const LANGUAGES = [
  { id: 'cs', name: 'Čeština', locale: 'cs-CZ' },
  { id: 'sk', name: 'Slovenčina', locale: 'sk-SK' },
  { id: 'en', name: 'English', locale: 'en-GB' },
  { id: 'de', name: 'Deutsch', locale: 'de-DE' },
  { id: 'uk', name: 'Українська', locale: 'uk-UA' },
];
const IDX = { sk: 0, en: 1, de: 2, uk: 3 };

function detect() {
  if (!globalThis.document) return 'cs'; // testy v Node
  try {
    const saved = globalThis.localStorage?.getItem('lang');
    if (saved && LANGUAGES.some((l) => l.id === saved)) return saved;
  } catch { /* soukromý režim */ }
  const nav = (globalThis.navigator?.language || 'cs').slice(0, 2).toLowerCase();
  return LANGUAGES.some((l) => l.id === nav) ? nav : 'cs';
}

let lang = detect();

export const getLang = () => lang;
export const locale = () => LANGUAGES.find((l) => l.id === lang).locale;

export function setLang(id) {
  if (!LANGUAGES.some((l) => l.id === id)) return;
  lang = id;
  try { localStorage.setItem('lang', id); } catch { /* nic */ }
  if (globalThis.document) document.documentElement.lang = id;
}

const fill = (s, vars) => (vars ? s.replace(/\{(\d+)\}/g, (_, i) => (vars[i] ?? '')) : s);

/** Přeloží český text. vars nahradí {0}, {1}… */
export function t(cs, vars) {
  if (lang === 'cs') return fill(cs, vars);
  const row = DICT[cs];
  const tr = row ? row[IDX[lang]] : null;
  return fill(tr || cs, vars);
}

/** Číslo se správným tvarem slova: tp(5, 'účtenka') → „5 účtenek“. */
export function tp(n, word) {
  const forms = PLURALS[word]?.[lang] || PLURALS[word]?.cs || [word];
  const cat = new Intl.PluralRules(locale()).select(n);
  // pořadí tvarů: [one, few, many/other]
  let f;
  if (cat === 'one') f = forms[0];
  else if (cat === 'few' || (cat === 'other' && forms.length === 2)) f = forms[1] ?? forms[0];
  else f = forms[2] ?? forms[1] ?? forms[0];
  // desetinná čísla v češtině/slovenštině používají tvar „many“ (1,5 litru)
  const num = Number.isInteger(n) ? String(n) : n.toLocaleString(locale());
  return `${num} ${f}`;
}

export function monthName(m, style = 'long') {
  const d = new Date(2026, m - 1, 15);
  const s = new Intl.DateTimeFormat(locale(), { month: style }).format(d).replace('.', '');
  return s[0].toUpperCase() + s.slice(1);
}

if (globalThis.document) document.documentElement.lang = lang;
