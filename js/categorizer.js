// Kategorie a známí prodejci. Vše běží v telefonu, bez internetu.
import { normalize } from './text.js';

export const CATEGORIES = [
  { id: 'potraviny', name: 'Potraviny', icon: '🛒' },
  { id: 'drogerie', name: 'Drogerie', icon: '🧴' },
  { id: 'restaurace', name: 'Restaurace a kavárny', icon: '🍽️' },
  { id: 'phm', name: 'Pohonné hmoty', icon: '⛽' },
  { id: 'elektronika', name: 'Elektronika', icon: '💻' },
  { id: 'dum', name: 'Dům a zahrada', icon: '🏠' },
  { id: 'obleceni', name: 'Oblečení a obuv', icon: '👕' },
  { id: 'lekarna', name: 'Lékárna a zdraví', icon: '💊' },
  { id: 'doprava', name: 'Doprava', icon: '🚆' },
  { id: 'sport', name: 'Sport a volný čas', icon: '⚽' },
  { id: 'sluzby', name: 'Služby', icon: '🔧' },
  { id: 'ostatni', name: 'Ostatní', icon: '🧾' },
];

export const categoryById = (id) => CATEGORIES.find((c) => c.id === id) || CATEGORIES.at(-1);

// [zobrazený název, kategorie, vzory pro hledání v normalizovaném textu]
const MERCHANTS = [
  ['Albert', 'potraviny', ['albert']],
  ['Billa', 'potraviny', ['billa']],
  ['Lidl', 'potraviny', ['lidl']],
  ['Kaufland', 'potraviny', ['kaufland']],
  ['Tesco', 'potraviny', ['tesco']],
  ['Penny', 'potraviny', ['penny market', 'penny']],
  ['Globus', 'potraviny', ['globus']],
  ['Makro', 'potraviny', ['makro cash', 'makro']],
  ['COOP', 'potraviny', ['coop', 'jednota']],
  ['Žabka', 'potraviny', ['zabka']],
  ['Hruška', 'potraviny', ['hruska']],
  ['Norma', 'potraviny', ['norma']],
  ['Rohlík.cz', 'potraviny', ['rohlik']],
  ['Košík.cz', 'potraviny', ['kosik.cz']],
  ['Rossmann', 'drogerie', ['rossmann']],
  ['dm drogerie', 'drogerie', ['dm drogerie', 'dm-drogerie']],
  ['Teta drogerie', 'drogerie', ['teta drogerie', 'teta']],
  ['Notino', 'drogerie', ['notino']],
  ['Action', 'dum', ['action cz', 'action s.r.o']],
  ['Pepco', 'dum', ['pepco']],
  ['IKEA', 'dum', ['ikea']],
  ['OBI', 'dum', ['obi ']],
  ['Hornbach', 'dum', ['hornbach']],
  ['Bauhaus', 'dum', ['bauhaus']],
  ['Mountfield', 'dum', ['mountfield']],
  ['JYSK', 'dum', ['jysk']],
  ['Alza.cz', 'elektronika', ['alza']],
  ['Datart', 'elektronika', ['datart']],
  ['Electro World', 'elektronika', ['electro world']],
  ['CZC.cz', 'elektronika', ['czc.cz']],
  ['Planeo', 'elektronika', ['planeo']],
  ['Mobil Pohotovost', 'elektronika', ['mobil pohotovost']],
  ['Shell', 'phm', ['shell']],
  ['OMV', 'phm', ['omv']],
  ['MOL', 'phm', ['mol ceska', 'mol cz', ' mol ']],
  ['ORLEN Benzina', 'phm', ['benzina', 'orlen']],
  ['EuroOil', 'phm', ['eurooil']],
  ['Tank ONO', 'phm', ['tank ono']],
  ['McDonald\'s', 'restaurace', ['mcdonald']],
  ['KFC', 'restaurace', ['kfc']],
  ['Burger King', 'restaurace', ['burger king']],
  ['Starbucks', 'restaurace', ['starbucks']],
  ['Costa Coffee', 'restaurace', ['costa coffee']],
  ['Bageterie Boulevard', 'restaurace', ['bageterie']],
  ['Dr.Max', 'lekarna', ['dr.max', 'dr. max', 'drmax']],
  ['BENU Lékárna', 'lekarna', ['benu']],
  ['H&M', 'obleceni', ['h&m', 'hennes']],
  ['Deichmann', 'obleceni', ['deichmann']],
  ['CCC', 'obleceni', ['ccc ']],
  ['Reserved', 'obleceni', ['reserved']],
  ['Decathlon', 'sport', ['decathlon']],
  ['Sportisimo', 'sport', ['sportisimo']],
  ['Intersport', 'sport', ['intersport']],
  ['České dráhy', 'doprava', ['ceske drahy', 'cd.cz']],
  ['RegioJet', 'doprava', ['regiojet']],
  ['Bolt', 'doprava', ['bolt.eu', 'bolt operations']],
  ['Uber', 'doprava', ['uber']],
];

export function knownMerchant(text) {
  const t = ' ' + normalize(text).replace(/\s+/g, ' ') + ' ';
  for (const [name, category, patterns] of MERCHANTS) {
    for (const p of patterns) {
      // celé slovo, ať „teta“ nenajde „vetešnictví“
      const re = new RegExp('(^|[^a-z0-9])' + escapeRe(p.trim()) + '([^a-z0-9]|$)');
      if (re.test(t)) return { name, category };
    }
  }
  return null;
}

const KEYWORDS = {
  phm: ['natural 95', 'natural95', 'nafta', 'diesel', 'benzin', 'lpg', 'cerpaci stanice', 'stojan'],
  restaurace: ['restaurace', 'kavarna', 'bistro', 'pizzerie', 'obsluha', 'stul', 'cisnik', 'espresso', 'cappuccino', 'pivo', 'menu'],
  lekarna: ['lekarna', 'recept', 'doplatek', 'sukl'],
  potraviny: ['rohlik', 'mleko', 'chleb', 'maslo', 'syr', 'jogurt', 'banany', 'vejce', 'pecivo', 'sunka'],
  drogerie: ['sampon', 'zubni pasta', 'mydlo', 'prasek na prani', 'deodorant'],
  elektronika: ['usb', 'nabijecka', 'kabel', 'sluchatka', 'notebook', 'monitor', 'telefon'],
  doprava: ['jizdenka', 'jizdne', 'parkovne', 'parkovani', 'dalnicni'],
  sluzby: ['oprava', 'servis', 'kadernictvi', 'prace', 'sluzba'],
  obleceni: ['triko', 'kalhoty', 'boty', 'bunda', 'ponozky'],
  dum: ['zarovka', 'barva', 'hrebik', 'sroub', 'kvetinac', 'naradi'],
};

export function guessCategory(merchantName, text) {
  const known = knownMerchant(merchantName || '') || knownMerchant(text || '');
  if (known) return known.category;
  const t = normalize(text || '');
  let best = 'ostatni';
  let bestScore = 0;
  for (const [cat, words] of Object.entries(KEYWORDS)) {
    const score = words.reduce((s, w) => s + (t.includes(w) ? 1 : 0), 0);
    if (score > bestScore) { best = cat; bestScore = score; }
  }
  return best;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
