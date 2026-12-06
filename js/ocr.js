// Zpracování souboru: zmenšení fotky, náhled, rozpoznání textu (Tesseract) a čtení PDF (pdf.js).
// Vše běží v telefonu; knihovny i jazyková data jsou součástí aplikace.
import { t } from './i18n.js';

const abs = (p) => new URL(p, location.href).href;
let workerPromise = null;
let progressCb = () => {};

async function getWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      if (!window.Tesseract) await loadScript('vendor/tesseract/tesseract.min.js');
      const worker = await window.Tesseract.createWorker(['ces', 'eng'], 1, {
        workerPath: abs('vendor/tesseract/worker.min.js'),
        corePath: abs('vendor/tesseract/core'),
        langPath: abs('vendor/tesseract/lang'),
        gzip: true,
        logger: (m) => progressCb(m),
      });
      await worker.setParameters({ preserve_interword_spaces: '1' });
      return worker;
    })().catch((e) => { workerPromise = null; throw e; });
  }
  return workerPromise;
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error(t('Nepodařilo se načíst ') + src));
    document.head.appendChild(s);
  });
}

function loadImage(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(t('Obrázek nejde otevřít'))); };
    img.src = url;
  });
}

function drawScaled(source, w, h, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

const toBlob = (canvas, type = 'image/jpeg', q = 0.85) =>
  new Promise((resolve) => canvas.toBlob(resolve, type, q));

export class QualityError extends Error {
  constructor(reason, message, quality) {
    super(message);
    this.reason = reason; // blurry | dark | unreadable
    this.quality = quality;
  }
}

function grayData(canvas) {
  const { width: w, height: h } = canvas;
  const px = canvas.getContext('2d').getImageData(0, 0, w, h).data;
  const g = new Float32Array(w * h);
  for (let i = 0, j = 0; j < g.length; i += 4, j++) g[j] = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
  return g;
}

/**
 * Ostrost a jas fotky. Ostrost = 99,5. percentil Laplaceova operátoru po lehkém odšumění
 * (ostré písmo má silné hrany, rozmazané ne). Hodnoty: ostrá fotka ~50–90, rozmazaná < 12.
 */
export function measureQuality(source) {
  const c = drawScaled(source, source.width, source.height, 1000);
  const { width: w, height: h } = c;
  const a = grayData(c);
  const b = new Float32Array(w * h);
  let sum = 0;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      let s = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) s += a[(y + dy) * w + x + dx];
      b[y * w + x] = s / 9;
      sum += a[y * w + x];
    }
  }
  const hist = new Uint32Array(256);
  let n = 0;
  for (let y = 2; y < h - 2; y++) {
    for (let x = 2; x < w - 2; x++) {
      const i = y * w + x;
      const v = Math.abs(-4 * b[i] + b[i - 1] + b[i + 1] + b[i - w] + b[i + w]);
      hist[Math.min(255, Math.round(v))]++;
      n++;
    }
  }
  let acc = 0;
  let sharpness = 0;
  for (let v = 255; v >= 0; v--) {
    acc += hist[v];
    if (acc >= n * 0.005) { sharpness = v; break; }
  }
  return { sharpness, brightness: Math.round(sum / Math.max(1, (w - 2) * (h - 2))) };
}

const SHARP_REJECT = 12;
const SHARP_DOUBT = 25;

// Vyrovná nerovnoměrné osvětlení (stín ruky, světlo z boku) a převede na šedou – pomáhá OCR.
function prepareForOcr(canvas) {
  // malé písmo zvětšit, velké fotky zmenšit (rychlost)
  const target = Math.max(canvas.width, canvas.height) < 1400 ? 1800 : 2400;
  const scale = target / Math.max(canvas.width, canvas.height);
  const c = document.createElement('canvas');
  c.width = Math.round(canvas.width * scale);
  c.height = Math.round(canvas.height * scale);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, c.width, c.height);

  // odhad pozadí: silně zmenšit a zase zvětšit (rozmaže písmo, zůstane osvětlení)
  const small = document.createElement('canvas');
  small.width = Math.max(1, Math.round(c.width / 24));
  small.height = Math.max(1, Math.round(c.height / 24));
  const sctx = small.getContext('2d');
  sctx.imageSmoothingQuality = 'high';
  sctx.drawImage(c, 0, 0, small.width, small.height);
  const bg = document.createElement('canvas');
  bg.width = c.width;
  bg.height = c.height;
  const bctx = bg.getContext('2d');
  bctx.imageSmoothingQuality = 'high';
  bctx.drawImage(small, 0, 0, c.width, c.height);

  const img = ctx.getImageData(0, 0, c.width, c.height);
  const px = img.data;
  const bpx = bctx.getImageData(0, 0, c.width, c.height).data;
  for (let i = 0; i < px.length; i += 4) {
    const g = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
    const bgv = Math.max(40, 0.299 * bpx[i] + 0.587 * bpx[i + 1] + 0.114 * bpx[i + 2]);
    // poměr k pozadí → papír bílý, písmo tmavé; pak zvýšit kontrast
    let v = (g / bgv) * 255;
    v = (v - 150) * 2.2 + 150;
    px[i] = px[i + 1] = px[i + 2] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

// Najde světlý papír na tmavším pozadí a ořízne okolí (okraje papíru OCR plete jako „|“ a „i“).
function cropToPaper(canvas) {
  const small = drawScaled(canvas, canvas.width, canvas.height, 300);
  const { width: w, height: h } = small;
  const g = grayData(small);
  const sorted = Float32Array.from(g).sort();
  const lo = sorted[Math.floor(sorted.length * 0.05)];
  const hi = sorted[Math.floor(sorted.length * 0.95)];
  if (hi - lo < 50) return canvas; // žádný výrazný rozdíl papír / pozadí
  const thr = (lo + hi) / 2;
  const rowOk = (y) => { let c = 0; for (let x = 0; x < w; x++) if (g[y * w + x] > thr) c++; return c > w * 0.3; };
  const colOk = (x) => { let c = 0; for (let y = 0; y < h; y++) if (g[y * w + x] > thr) c++; return c > h * 0.3; };
  let top = 0; while (top < h && !rowOk(top)) top++;
  let bottom = h - 1; while (bottom > top && !rowOk(bottom)) bottom--;
  let left = 0; while (left < w && !colOk(left)) left++;
  let right = w - 1; while (right > left && !colOk(right)) right--;
  if (right - left < w * 0.25 || bottom - top < h * 0.25) return canvas;
  // kousek dovnitř, ať zmizí i samotná hrana papíru
  const k = canvas.width / w;
  const inset = 3;
  const sx = Math.max(0, (left + inset) * k), sy = Math.max(0, (top + inset) * k);
  const sw = Math.min(canvas.width - sx, (right - left - 2 * inset) * k);
  const sh = Math.min(canvas.height - sy, (bottom - top - 2 * inset) * k);
  if (sw <= 0 || sh <= 0) return canvas;
  const c = document.createElement('canvas');
  c.width = Math.round(sw);
  c.height = Math.round(sh);
  c.getContext('2d').drawImage(canvas, sx, sy, sw, sh, 0, 0, c.width, c.height);
  return c;
}

async function ocrCanvas(canvas) {
  const worker = await getWorker();
  const { data } = await worker.recognize(prepareForOcr(cropToPaper(canvas)));
  return { text: data.text || '', confidence: Math.round(data.confidence || 0) };
}

/** Uložení fotky: max. 1600 px a JPEG zmenšovaný, dokud není pod ~400 kB. */
async function compressForStorage(canvas) {
  const c = drawScaled(canvas, canvas.width, canvas.height, 1600);
  let q = 0.75;
  let blob = await toBlob(c, 'image/jpeg', q);
  while (blob.size > 400_000 && q > 0.4) {
    q -= 0.1;
    blob = await toBlob(c, 'image/jpeg', q);
  }
  return blob;
}

let pdfjsPromise = null;
async function getPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import(abs('vendor/pdfjs/pdf.min.mjs')).then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = abs('vendor/pdfjs/pdf.worker.min.mjs');
      return lib;
    });
  }
  return pdfjsPromise;
}

// Text z PDF po řádcích (seskupení podle svislé polohy).
function pdfTextToLines(items) {
  const rows = [];
  for (const it of items) {
    if (!it.str || !it.str.trim()) continue;
    const y = Math.round(it.transform[5]);
    const x = it.transform[4];
    let row = rows.find((r) => Math.abs(r.y - y) <= 3);
    if (!row) { row = { y, parts: [] }; rows.push(row); }
    row.parts.push({ x, s: it.str });
  }
  rows.sort((a, b) => b.y - a.y);
  return rows.map((r) => r.parts.sort((a, b) => a.x - b.x).map((p) => p.s).join('  ')).join('\n');
}

function setProgress(onProgress) {
  progressCb = (m) => {
    if (m.status === 'recognizing text') onProgress(t("Čtu text… {0} %", [Math.round(m.progress * 100)]));
    else if (/load|initializ/.test(m.status)) onProgress(t('Připravuji rozpoznávání textu…'));
  };
}

const isPdf = (file) => file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');
const isTextLike = (file) =>
  /^(text\/|message\/rfc822|application\/(xml|json))/.test(file.type) || /\.(txt|html?|eml|isdoc|xml)$/i.test(file.name || '');

async function processPdf(file, onProgress) {
  onProgress(t('Otevírám PDF…'));
  const pdfjs = await getPdfjs();
  const buf = await file.arrayBuffer();
  const doc = await pdfjs.getDocument({ data: buf.slice(0) }).promise;
  let text = '';
  for (let p = 1; p <= Math.min(doc.numPages, 5); p++) {
    const page = await doc.getPage(p);
    text += pdfTextToLines((await page.getTextContent()).items) + '\n';
  }
  const scanned = text.replace(/\s/g, '').length <= 30;
  const pages = [];
  for (let p = 1; p <= Math.min(doc.numPages, scanned ? 3 : 1); p++) {
    const page = await doc.getPage(p);
    const viewport = page.getViewport({ scale: 2 });
    const canvas = document.createElement('canvas');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    await page.render({ canvasContext: canvas.getContext('2d'), viewport, canvas }).promise;
    pages.push(canvas);
  }
  let confidence = 100;
  if (scanned) {
    text = '';
    for (const c of pages) {
      const r = await ocrCanvas(c);
      text += r.text + '\n';
      confidence = Math.min(confidence, r.confidence);
    }
  }
  const thumb = drawScaled(pages[0], pages[0].width, pages[0].height, 360).toDataURL('image/jpeg', 0.7);
  return { blob: new Blob([buf], { type: 'application/pdf' }), type: 'application/pdf', thumb, text, confidence };
}

// E-mail (.eml), HTML, text nebo e-faktura ISDOC (XML)
async function processTextFile(file) {
  let raw = await file.text();
  let text = raw;
  let structured = null;
  if (/<Invoice[\s>]/.test(raw) && /isdoc/i.test(raw)) {
    const { parseIsdoc } = await import('./isdoc.js');
    structured = parseIsdoc(raw);
    text = structured.text;
  } else {
    if (/\.eml$/i.test(file.name || '') || file.type === 'message/rfc822') raw = emlToText(raw);
    text = /<(html|body|table|div|p|br)[\s>/]/i.test(raw) ? htmlToText(raw) : raw;
  }
  const blob = new Blob([text], { type: 'text/plain' });
  return { blob, type: 'text/plain', thumb: null, text, confidence: 100, structured };
}

export function htmlToText(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('script,style,head').forEach((e) => e.remove());
  doc.querySelectorAll('br').forEach((e) => e.replaceWith('\n'));
  doc.querySelectorAll('p,div,tr,li,h1,h2,h3,h4,table').forEach((e) => e.append('\n'));
  doc.querySelectorAll('td,th').forEach((e) => e.append('  '));
  return (doc.body?.textContent || '').replace(/[ \t ]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}

// Jednoduché čtení e-mailu: vybere text/html nebo text/plain část a dekóduje quoted-printable / base64.
function emlToText(eml) {
  const parts = eml.split(/\r?\n--[^\r\n]+/);
  const pick = parts.find((p) => /content-type:\s*text\/html/i.test(p)) || parts.find((p) => /content-type:\s*text\/plain/i.test(p)) || eml;
  const sep = pick.search(/\r?\n\r?\n/);
  const headers = sep >= 0 ? pick.slice(0, sep) : '';
  let body = sep >= 0 ? pick.slice(sep).trim() : pick;
  const charset = /charset="?([\w-]+)/i.exec(headers)?.[1] || 'utf-8';
  let bytes = null;
  if (/content-transfer-encoding:\s*base64/i.test(headers)) {
    bytes = Uint8Array.from(atob(body.replace(/\s/g, '')), (c) => c.charCodeAt(0));
  } else if (/content-transfer-encoding:\s*quoted-printable/i.test(headers)) {
    const qp = body.replace(/=\r?\n/g, '');
    const out = [];
    for (let i = 0; i < qp.length; i++) {
      if (qp[i] === '=' && /^[0-9A-F]{2}$/i.test(qp.slice(i + 1, i + 3))) { out.push(parseInt(qp.slice(i + 1, i + 3), 16)); i += 2; }
      else out.push(qp.charCodeAt(i) & 0xff);
    }
    bytes = new Uint8Array(out);
  }
  if (bytes) {
    try { body = new TextDecoder(charset).decode(bytes); } catch { body = new TextDecoder().decode(bytes); }
  }
  // předmět e-mailu se hodí pro vyhledávání
  const subject = /^subject:\s*(.+)$/im.exec(eml)?.[1] || '';
  const from = /^from:\s*(.+)$/im.exec(eml)?.[1] || '';
  return `${from}\n${subject}\n${body}`;
}

/**
 * Zpracuje vybraný soubor (fotka, PDF, e-mail, HTML, text, ISDOC).
 * Vrací { blob, type, thumb, text, confidence, quality, structured }.
 * U fotky kontroluje ostrost – rozmazaná vyhodí QualityError (pokud není force).
 */
export async function processFile(file, onProgress = () => {}, { force = false } = {}) {
  setProgress(onProgress);
  if (isPdf(file)) return processPdf(file, onProgress);
  if (isTextLike(file)) return processTextFile(file);

  onProgress(t('Kontroluji fotku…'));
  const img = await loadImage(file);
  const full = drawScaled(img, img.naturalWidth, img.naturalHeight, 3000);
  const quality = measureQuality(full);
  if (!force) {
    if (quality.sharpness < SHARP_REJECT) {
      throw new QualityError('blurry', t('Fotka je rozmazaná. Vyfoťte účtenku znovu – podržte telefon v klidu a nechte ho zaostřit.'), quality);
    }
    if (quality.brightness < 55) {
      throw new QualityError('dark', t('Fotka je příliš tmavá. Vyfoťte účtenku znovu na světle.'), quality);
    }
  }
  const { text, confidence } = await ocrCanvas(full);
  quality.confidence = confidence;
  if (!force && (confidence < 45 || (quality.sharpness < SHARP_DOUBT && confidence < 60))) {
    throw new QualityError('unreadable', t('Text na fotce nejde spolehlivě přečíst. Zkuste fotku ostřejší, zblízka a bez odlesků.'), quality);
  }
  onProgress(t('Ukládám zmenšenou fotku…'));
  const blob = await compressForStorage(full);
  const thumb = drawScaled(full, full.width, full.height, 360).toDataURL('image/jpeg', 0.7);
  return { blob, type: 'image/jpeg', thumb, text, confidence, quality };
}

export async function makeThumb(blob) {
  if (!blob.type.startsWith('image/')) return null;
  const img = await loadImage(blob);
  return drawScaled(img, img.naturalWidth, img.naturalHeight, 360).toDataURL('image/jpeg', 0.7);
}
