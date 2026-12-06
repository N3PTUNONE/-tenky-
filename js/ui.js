import { t } from './i18n.js';
// Drobné stavební kameny UI. Text se vkládá vždy jako text, nikdy jako HTML (ochrana proti XSS z OCR / e-mailů).

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function toast(msg, ms = 2600) {
  document.querySelector('.toast')?.remove();
  const el = h('div', { class: 'toast', role: 'status' }, msg);
  document.body.append(el);
  setTimeout(() => el.remove(), ms);
}

export function busy(msg) {
  let el = document.querySelector('.busy');
  if (!msg) { el?.remove(); return; }
  if (!el) {
    el = h('div', { class: 'busy' }, h('div', { class: 'busy-card' }, h('div', { class: 'spinner' }), h('p')));
    document.body.append(el);
  }
  el.querySelector('p').textContent = msg;
}

/**
 * Dialog s tlačítky. buttons: [{ label, value, style: 'primary' | 'danger' | 'plain' }]
 * Vrací hodnotu stisknutého tlačítka (nebo null při zavření).
 */
export function dialog({ icon, title, text, buttons, content }) {
  return new Promise((resolve) => {
    const close = (v) => { wrap.remove(); resolve(v); };
    const wrap = h('div', { class: 'modal-backdrop', onclick: (e) => { if (e.target === wrap) close(null); } },
      h('div', { class: 'modal', role: 'dialog', 'aria-modal': 'true' },
        icon ? h('div', { class: 'modal-icon' }, icon) : null,
        title ? h('h2', {}, title) : null,
        text ? h('p', {}, text) : null,
        content || null,
        h('div', { class: 'modal-actions' },
          buttons.map((b) => h('button', { class: 'btn ' + (b.style || ''), onclick: () => close(typeof b.value === 'function' ? b.value() : b.value) }, b.label)))));
    document.body.append(wrap);
    wrap.querySelector('textarea, input, .btn.primary')?.focus();
  });
}

export function sheet(title, options) {
  return new Promise((resolve) => {
    const close = (v) => { wrap.remove(); resolve(v); };
    const wrap = h('div', { class: 'sheet-backdrop', onclick: (e) => { if (e.target === wrap) close(null); } },
      h('div', { class: 'sheet' },
        h('div', { class: 'sheet-handle' }),
        title ? h('h2', {}, title) : null,
        h('div', { class: 'sheet-list' },
          options.map((o) => h('button', { class: 'sheet-btn', onclick: () => { close(o.value); o.action?.(); } },
            h('span', { class: 'sheet-ico' }, o.icon),
            h('span', { class: 'sheet-txt' }, h('strong', {}, o.label), o.hint ? h('small', {}, o.hint) : null)))),
        h('button', { class: 'sheet-cancel', onclick: () => close(null) }, t('Zrušit'))));
    document.body.append(wrap);
  });
}

/** Otevře výběr souboru. Na iPhonu musí být voláno přímo z klepnutí. */
export function pickFile({ accept, capture, multiple = false }) {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept, capture, multiple, hidden: true });
    input.addEventListener('change', () => { resolve([...(input.files || [])]); input.remove(); });
    input.addEventListener('cancel', () => { resolve([]); input.remove(); });
    document.body.append(input);
    input.click();
  });
}
