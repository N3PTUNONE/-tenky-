// Záloha na Google Disk. Aplikace má oprávnění jen „drive.file“:
// vidí a mění pouze soubory, které sama vytvořila (složku „Účtenky“), nic jiného na Disku.
import { db } from './db.js';
import { t } from './i18n.js';

const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_NAME = 'Účtenky';
const INDEX_NAME = 'uctenky.json';

let token = null; // { access_token, expires_at }
let tokenClient = null;
let gisPromise = null;

function loadGis() {
  if (!gisPromise) {
    gisPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://accounts.google.com/gsi/client';
      s.onload = resolve;
      s.onerror = () => { gisPromise = null; reject(new Error(t('Nepodařilo se spojit s Googlem. Jste online?'))); };
      document.head.appendChild(s);
    });
  }
  return gisPromise;
}

export async function getClientId() {
  return (await db.getMeta('googleClientId')) || '';
}

export async function setClientId(id) {
  await db.setMeta('googleClientId', id.trim());
  tokenClient = null;
}

export async function isConnected() {
  return Boolean(await db.getMeta('driveConnected'));
}

async function loadToken() {
  if (token && token.expires_at > Date.now() + 60_000) return token;
  const saved = await db.getMeta('driveToken');
  if (saved && saved.expires_at > Date.now() + 60_000) token = saved;
  return token && token.expires_at > Date.now() + 60_000 ? token : null;
}

export async function hasValidToken() {
  return Boolean(await loadToken());
}

/** Přihlášení ke Googlu. Musí se volat z klepnutí uživatele (otevírá okno Googlu). */
export async function connect({ silent = false } = {}) {
  const clientId = await getClientId();
  if (!clientId) throw new Error(t('Nejdřív v Nastavení vložte Google Client ID.'));
  await loadGis();
  return new Promise((resolve, reject) => {
    tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: SCOPE,
      callback: async (resp) => {
        if (resp.error) { reject(new Error(t('Přihlášení se nepovedlo: ') + resp.error)); return; }
        token = { access_token: resp.access_token, expires_at: Date.now() + (resp.expires_in - 30) * 1000 };
        await db.setMeta('driveToken', token);
        await db.setMeta('driveConnected', true);
        resolve(true);
      },
      error_callback: (err) => reject(new Error(err?.type === 'popup_closed' ? t('Okno přihlášení bylo zavřeno.') : t('Přihlášení se nepovedlo.'))),
    });
    tokenClient.requestAccessToken({ prompt: silent ? '' : 'consent' });
  });
}

export async function disconnect() {
  const tok = await loadToken();
  if (tok && window.google?.accounts?.oauth2) window.google.accounts.oauth2.revoke(tok.access_token, () => {});
  token = null;
  await db.setMeta('driveToken', null);
  await db.setMeta('driveConnected', false);
  await db.setMeta('driveFolderId', null);
  await db.setMeta('driveIndexId', null);
}

async function api(url, opts = {}) {
  const tok = await loadToken();
  if (!tok) throw Object.assign(new Error(t('Je potřeba se znovu přihlásit ke Googlu.')), { needsLogin: true });
  const res = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + tok.access_token } });
  if (res.status === 401) {
    token = null;
    await db.setMeta('driveToken', null);
    throw Object.assign(new Error(t('Přihlášení vypršelo.')), { needsLogin: true });
  }
  if (!res.ok && res.status !== 404) throw new Error(t('Google Disk odpověděl chybou {0}', [res.status]));
  return res;
}

async function findInFolder(name, folderId, mime) {
  const q = [`name = '${name.replace(/'/g, "\\'")}'`, 'trashed = false'];
  if (folderId) q.push(`'${folderId}' in parents`);
  if (mime) q.push(`mimeType = '${mime}'`);
  const res = await api(`${API}/files?q=${encodeURIComponent(q.join(' and '))}&fields=files(id,name)&spaces=drive`);
  const data = await res.json();
  return data.files?.[0]?.id || null;
}

async function ensureFolder() {
  let id = await db.getMeta('driveFolderId');
  if (id) {
    const res = await api(`${API}/files/${id}?fields=id,trashed`);
    if (res.ok && !(await res.json()).trashed) return id;
  }
  id = await findInFolder(FOLDER_NAME, null, 'application/vnd.google-apps.folder');
  if (!id) {
    const res = await api(`${API}/files?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
    });
    id = (await res.json()).id;
  }
  await db.setMeta('driveFolderId', id);
  return id;
}

async function uploadNew(name, blob, folderId) {
  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify({ name, parents: [folderId] })], { type: 'application/json' }));
  form.append('file', blob);
  const res = await api(`${UPLOAD}/files?uploadType=multipart&fields=id`, { method: 'POST', body: form });
  return (await res.json()).id;
}

async function updateContent(fileId, blob) {
  const res = await api(`${UPLOAD}/files/${fileId}?uploadType=media&fields=id`, {
    method: 'PATCH',
    headers: { 'Content-Type': blob.type },
    body: blob,
  });
  return res.ok;
}

function fileName(r, i, type) {
  const date = r.date || 'bez-data';
  const merchant = (r.merchant || 'uctenka').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  const ext = type === 'application/pdf' ? 'pdf' : type === 'text/plain' ? 'txt' : 'jpg';
  return `${date}_${merchant}_${r.id.slice(0, 8)}${i ? '_' + (i + 1) : ''}.${ext}`;
}

async function readRemoteIndex(folderId) {
  let indexId = await db.getMeta('driveIndexId');
  if (indexId) {
    const res = await api(`${API}/files/${encodeURIComponent(indexId)}?alt=media`);
    if (res.ok) return { indexId, data: await res.json().catch(() => null) };
  }
  indexId = await findInFolder(INDEX_NAME, folderId);
  if (!indexId) return { indexId: null, data: null };
  const res = await api(`${API}/files/${encodeURIComponent(indexId)}?alt=media`);
  return { indexId, data: res.ok ? await res.json().catch(() => null) : null };
}

function migrateLegacy(r) {
  if (!r.files) {
    r.files = r.fileId ? [{ id: r.fileId, type: r.fileType, driveFileId: r.driveFileId, thumb: r.thumb }] : [];
    delete r.fileId; delete r.fileType; delete r.driveFileId;
  }
  return r;
}

async function downloadFiles(r, makeThumb) {
  for (const f of r.files || []) {
    if (!f.driveFileId || typeof f.id !== 'string') continue;
    if (await db.getFile(f.id)) continue;
    const res = await api(`${API}/files/${encodeURIComponent(f.driveFileId)}?alt=media`);
    if (!res.ok) continue;
    const blob = new Blob([await res.arrayBuffer()], { type: f.type || 'image/jpeg' });
    await db.putFile(f.id, blob);
    if (makeThumb && !f.thumb) f.thumb = await makeThumb(blob).catch(() => null);
  }
}

/**
 * Obousměrná synchronizace s Diskem (záloha i sdílená domácnost):
 * stáhne účtenky přidané/změněné jinde, smaže smazané jinde, nahraje nové místní a uloží společný seznam.
 * Vrací { uploaded, downloaded, removed }.
 */
export async function sync(onProgress = () => {}, makeThumb = null) {
  const { mergeReceipts } = await import('./features.js');
  const folderId = await ensureFolder();
  const { indexId: foundIndexId, data } = await readRemoteIndex(folderId);
  const remote = Array.isArray(data?.receipts) ? data.receipts.filter((r) => typeof r?.id === 'string').map(migrateLegacy) : [];
  const local = (await db.allReceipts()).map(migrateLegacy);
  const localDeleted = (await db.getMeta('deletedIds')) || {};
  const m = mergeReceipts(local, remote, localDeleted, data?.deleted || {});
  let downloaded = 0;
  let uploaded = 0;

  for (const r of [...m.toAdd, ...m.toUpdate]) {
    onProgress(`Stahuji ${++downloaded}…`);
    const old = local.find((x) => x.id === r.id);
    // náhledy se na Disk neukládají – převzít místní, pokud soubor zůstal stejný
    for (const f of r.files || []) f.thumb ||= old?.files?.find((o) => o.id === f.id)?.thumb || null;
    await downloadFiles(r, makeThumb);
    // soubory, které už k účtence nepatří, smazat z telefonu
    for (const f of old?.files || []) if (!(r.files || []).some((x) => x.id === f.id)) await db.deleteFile(f.id);
    await db.putReceipt(r);
  }
  for (const r of m.toDelete) {
    await db.deleteReceipt(r.id);
    for (const f of r.files || []) await db.deleteFile(f.id);
  }

  for (const r of await db.allReceipts()) {
    migrateLegacy(r);
    let changed = false;
    for (const [i, f] of (r.files || []).entries()) {
      if (f.driveFileId) continue;
      const file = await db.getFile(f.id);
      if (!file) continue;
      onProgress(t('Nahrávám {0}…', [++uploaded]));
      f.driveFileId = await uploadNew(fileName(r, i, file.blob.type), file.blob, folderId);
      changed = true;
    }
    if (changed) await db.putReceipt(r);
  }

  const pendingDeletes = (await db.getMeta('drivePendingDeletes')) || [];
  for (const id of pendingDeletes) {
    await api(`${API}/files/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
  }
  await db.setMeta('drivePendingDeletes', []);

  // záznamy o smazání stačí držet půl roku
  const cutoff = Date.now() - 180 * 86_400_000;
  const deleted = Object.fromEntries(Object.entries(m.deleted).filter(([, t]) => t > cutoff));
  await db.setMeta('deletedIds', deleted);

  const final = await db.allReceipts();
  const index = new Blob([JSON.stringify({
    app: 'uctenky', version: 3, exportedAt: new Date().toISOString(), deleted,
    receipts: final.map(({ _idx, ...rest }) => ({ ...rest, files: (rest.files || []).map(({ thumb, ...f }) => f) })),
  }, null, 1)], { type: 'application/json' });

  let indexId = foundIndexId;
  if (!indexId || !(await updateContent(indexId, index).catch(() => false))) {
    indexId = await uploadNew(INDEX_NAME, index, folderId);
  }
  await db.setMeta('driveIndexId', indexId);
  await db.setMeta('driveLastSync', Date.now());
  await db.setMeta('driveDirty', false);
  return { uploaded, downloaded, removed: m.toDelete.length };
}

export async function markDeleted(driveFileId) {
  if (!driveFileId) return;
  const list = (await db.getMeta('drivePendingDeletes')) || [];
  list.push(driveFileId);
  await db.setMeta('drivePendingDeletes', list);
}

/** Obnova z Disku = synchronizace (doplní, co v telefonu chybí). */
export async function restore(onProgress = () => {}, makeThumb = null) {
  const res = await sync(onProgress, makeThumb);
  return res.downloaded;
}
