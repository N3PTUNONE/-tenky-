// Ikony (tahové SVG ve stylu Feather, kreslené ručně).
const NS = 'http://www.w3.org/2000/svg';
const P = (d) => ['path', { d }];
const L = (x1, y1, x2, y2) => ['line', { x1, y1, x2, y2 }];
const C = (cx, cy, r) => ['circle', { cx, cy, r }];
const PL = (points) => ['polyline', { points }];

const ICONS = {
  receipt: [P('M5 2h14v20l-2.5-1.6L14 22l-2-1.6L10 22l-2.5-1.6L5 22z'), L(9, 7, 15, 7), L(9, 11, 15, 11), L(9, 15, 13, 15)],
  chart: [L(18, 20, 18, 10), L(12, 20, 12, 4), L(6, 20, 6, 14)],
  plus: [L(12, 5, 12, 19), L(5, 12, 19, 12)],
  share: [C(18, 5, 3), C(6, 12, 3), C(18, 19, 3), L(8.6, 13.5, 15.4, 17.5), L(15.4, 6.5, 8.6, 10.5)],
  settings: [L(4, 21, 4, 14), L(4, 10, 4, 3), L(12, 21, 12, 12), L(12, 8, 12, 3), L(20, 21, 20, 16), L(20, 12, 20, 3), L(1, 14, 7, 14), L(9, 8, 15, 8), L(17, 16, 23, 16)],
  camera: [P('M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z'), C(12, 13, 4)],
  image: [['rect', { x: 3, y: 3, width: 18, height: 18, rx: 2 }], C(8.5, 8.5, 1.5), PL('21 15 16 10 5 21')],
  file: [P('M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z'), PL('14 2 14 8 20 8'), L(8, 13, 16, 13), L(8, 17, 16, 17)],
  paste: [P('M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2'), ['rect', { x: 8, y: 2, width: 8, height: 4, rx: 1 }]],
  pen: [P('M12 20h9'), P('M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z')],
  search: [C(11, 11, 8), L(21, 21, 16.65, 16.65)],
  back: [PL('15 18 9 12 15 6')],
  next: [PL('9 18 15 12 9 6')],
  trash: [PL('3 6 5 6 21 6'), P('M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2')],
  cloud: [P('M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z')],
  send: [L(22, 2, 11, 13), ['polygon', { points: '22 2 15 22 11 13 2 9 22 2' }]],
  copy: [['rect', { x: 9, y: 9, width: 13, height: 13, rx: 2 }], P('M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1')],
  x: [L(18, 6, 6, 18), L(6, 6, 18, 18)],
  layers: [['polygon', { points: '12 2 2 7 12 12 22 7 12 2' }], PL('2 17 12 22 22 17'), PL('2 12 12 17 22 12')],
};

export function icon(name, size = 22) {
  const svg = document.createElementNS(NS, 'svg');
  for (const [k, v] of Object.entries({
    viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor',
    'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  })) svg.setAttribute(k, v);
  for (const [tag, attrs] of ICONS[name] || []) {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    svg.append(el);
  }
  return svg;
}
