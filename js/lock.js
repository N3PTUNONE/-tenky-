// Zámek aplikace: PIN (uložený jen jako hash) a volitelně Face ID / otisk prstu (WebAuthn).
// Pozor: zámek brání v otevření aplikace, data v telefonu ale nešifruje (to zajišťuje zámek telefonu).
import { t } from './i18n.js';
import { db } from './db.js';
import { h } from './ui.js';
import { icon } from './icons.js';

const enc = new TextEncoder();
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function hashPin(pin, salt) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 200_000, hash: 'SHA-256' }, key, 256);
  return b64(bits);
}

export async function getLockConfig() {
  return (await db.getMeta('lock')) || null;
}

export async function isLockEnabled() {
  return Boolean((await getLockConfig())?.hash);
}

export async function setPin(pin) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cfg = (await getLockConfig()) || { delayMin: 1 };
  cfg.salt = b64(salt);
  cfg.hash = await hashPin(pin, salt);
  cfg.len = pin.length;
  await db.setMeta('lock', cfg);
}

export async function checkPin(pin) {
  const cfg = await getLockConfig();
  if (!cfg?.hash) return true;
  return (await hashPin(pin, unb64(cfg.salt))) === cfg.hash;
}

export async function disableLock() {
  await db.setMeta('lock', null);
}

export async function setDelay(min) {
  const cfg = await getLockConfig();
  if (!cfg) return;
  cfg.delayMin = min;
  await db.setMeta('lock', cfg);
}

export async function biometricsAvailable() {
  try {
    return Boolean(window.PublicKeyCredential && await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable());
  } catch {
    return false;
  }
}

/** Zaregistruje Face ID / otisk prstu tohoto telefonu. */
export async function enableBiometrics() {
  const cred = await navigator.credentials.create({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { name: 'Účtenky', id: location.hostname },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'uctenky', displayName: 'Účtenky' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'discouraged' },
      timeout: 60_000,
    },
  });
  const cfg = await getLockConfig();
  cfg.credId = b64(cred.rawId);
  await db.setMeta('lock', cfg);
}

export async function disableBiometrics() {
  const cfg = await getLockConfig();
  if (!cfg) return;
  delete cfg.credId;
  await db.setMeta('lock', cfg);
}

async function verifyBiometrics(credId) {
  const res = await navigator.credentials.get({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      allowCredentials: [{ type: 'public-key', id: unb64(credId), transports: ['internal'] }],
      userVerification: 'required',
      timeout: 60_000,
    },
  });
  return Boolean(res);
}

// ---------- Zamykací obrazovka ----------

let lockedSince = null;

/** Zobrazí zamykací obrazovku a počká na odemčení. */
export async function showLockScreen({ onReset } = {}) {
  const cfg = await getLockConfig();
  if (!cfg?.hash || document.querySelector('.lock')) return;
  return new Promise((resolve) => {
    let pin = '';
    let busyCheck = false;
    const dots = h('div', { class: 'pin-dots' });
    const msg = h('p', { class: 'lock-msg' }, t('Zadejte PIN'));
    const drawDots = () => dots.replaceChildren(...Array.from({ length: 6 }, (_, i) => h('span', { class: i < pin.length ? 'on' : '' })));
    drawDots();

    const unlock = () => { wrap.remove(); lockedSince = null; resolve(); };
    const press = async (d) => {
      if (busyCheck) return;
      if (d === 'del') { pin = pin.slice(0, -1); drawDots(); return; }
      if (pin.length >= 6) return;
      pin += d;
      drawDots();
      if (pin.length >= 4) {
        busyCheck = true;
        const ok = await checkPin(pin);
        busyCheck = false;
        if (ok) unlock();
        else if (pin.length >= (cfg.len || 6)) {
          msg.textContent = t('Špatný PIN, zkuste to znovu');
          dots.classList.add('shake');
          setTimeout(() => dots.classList.remove('shake'), 400);
          pin = '';
          drawDots();
        }
      }
    };
    const bio = async () => {
      try { if (await verifyBiometrics(cfg.credId)) unlock(); } catch { msg.textContent = t('Ověření se nepovedlo, zadejte PIN'); }
    };

    const key = (d, label = d) => h('button', { class: 'key', onclick: () => press(d), 'aria-label': d === 'del' ? t('Smazat') : d }, label);
    const wrap = h('div', { class: 'lock' },
      h('div', { class: 'lock-ico' }, icon('receipt', 40)),
      h('h1', {}, 'Účtenky'),
      msg,
      dots,
      h('div', { class: 'keypad' },
        ['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => key(d)),
        cfg.credId ? h('button', { class: 'key fn', onclick: bio, 'aria-label': t('Face ID nebo otisk prstu') }, '🙂') : h('span'),
        key('0'),
        key('del', '⌫')),
      h('button', { class: 'lock-forgot', onclick: async () => { if (onReset && await onReset()) unlock(); } }, t('Zapomenutý PIN')));
    document.body.append(wrap);
    // Face ID nabídnout hned (na iPhonu to někdy vyžaduje klepnutí – pak zůstane tlačítko)
    if (cfg.credId) bio();
  });
}

/** Zamkne aplikaci po návratu z pozadí, pokud byla pryč déle než nastavený čas. */
export function watchBackground(opts) {
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden) { lockedSince = Date.now(); return; }
    const cfg = await getLockConfig();
    if (!cfg?.hash || lockedSince == null) return;
    if (Date.now() - lockedSince >= (cfg.delayMin ?? 1) * 60_000) showLockScreen(opts);
  });
}
