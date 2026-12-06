// Zpracování souboru: zmenšení fotky, náhled, rozpoznání textu (Tesseract) a čtení PDF (pdf.js).
// Vše běží v telefonu; knihovny i jazyková data jsou součástí aplikace.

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
    s.onerror = () => reject(new Error('Nepodařilo se načíst ' + src));
    document.head.appendChild(s);
  });
}

function loadImage(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Obrázek nejde otevřít')); };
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

// Šedotónový obrázek se zvýšeným kontrastem pomáhá OCR u vybledlých účtenek.
function prepareForOcr(canvas) {
  const c = drawScaled(canvas, canvas.width, canvas.height, 2200);
  const ctx = c.getContext('2d');
  const data = ctx.getImageData(0, 0, c.width, c.height);
  const px = data.data;
  for (let i = 0; i < px.length; i += 4) {
    const g = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
    const v = Math.max(0, Math.min(255, (g - 128) * 1.4 + 128));
    px[i] = px[i + 1] = px[i + 2] = v;
  }
  ctx.putImageData(data, 0, 0);
  return c;
}

async function ocrCanvas(canvas) {
  const worker = await getWorker();
  const { data } = await worker.recognize(prepareForOcr(canvas));
  return data.text || '';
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

/**
 * Zpracuje vybraný soubor.
 * Vrací { blob, type, thumb, text } – blob je uložený originál (zmenšená fotka nebo původní PDF).
 */
export async function processFile(file, onProgress = () => {}) {
  progressCb = (m) => {
    if (m.status === 'recognizing text') onProgress(`Čtu text… ${Math.round(m.progress * 100)} %`);
    else if (/load|initializ/.test(m.status)) onProgress('Připravuji rozpoznávání textu…');
  };

  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');
  if (isPdf) {
    onProgress('Otevírám PDF…');
    const pdfjs = await getPdfjs();
    const buf = await file.arrayBuffer();
    const doc = await pdfjs.getDocument({ data: buf.slice(0) }).promise;
    let text = '';
    for (let p = 1; p <= Math.min(doc.numPages, 5); p++) {
      const page = await doc.getPage(p);
      text += pdfTextToLines((await page.getTextContent()).items) + '\n';
    }
    // render první stránky: náhled, případně OCR u naskenovaných PDF
    const pages = [];
    for (let p = 1; p <= Math.min(doc.numPages, text.trim().length > 30 ? 1 : 3); p++) {
      const page = await doc.getPage(p);
      const viewport = page.getViewport({ scale: 2 });
      const canvas = document.createElement('canvas');
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      await page.render({ canvasContext: canvas.getContext('2d'), viewport, canvas }).promise;
      pages.push(canvas);
    }
    if (text.trim().length <= 30) {
      text = '';
      for (const c of pages) text += (await ocrCanvas(c)) + '\n';
    }
    const thumb = drawScaled(pages[0], pages[0].width, pages[0].height, 240).toDataURL('image/jpeg', 0.7);
    return { blob: new Blob([buf], { type: 'application/pdf' }), type: 'application/pdf', thumb, text };
  }

  onProgress('Upravuji fotku…');
  const img = await loadImage(file);
  const full = drawScaled(img, img.naturalWidth, img.naturalHeight, 2000);
  const blob = await toBlob(full);
  const thumb = drawScaled(full, full.width, full.height, 240).toDataURL('image/jpeg', 0.7);
  onProgress('Připravuji rozpoznávání textu…');
  const text = await ocrCanvas(full);
  return { blob, type: 'image/jpeg', thumb, text };
}

/** Znovu přečte text z už uloženého souboru (např. po opravě). */
export async function reprocessBlob(blob, onProgress) {
  const file = new File([blob], blob.type === 'application/pdf' ? 'a.pdf' : 'a.jpg', { type: blob.type });
  return processFile(file, onProgress);
}
