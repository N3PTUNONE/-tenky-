import { test } from 'node:test';
import assert from 'node:assert/strict';
import { warrantyEnd, daysLeft, expiringWarranties, formatLeft, findDuplicate, budgetStatus, applyFilter, EMPTY_FILTER, isFilterActive, allTags } from '../js/features.js';
import { makeZip, crc32 } from '../js/zip.js';

const now = new Date(2026, 11, 6, 12);
const R = (o) => ({ id: Math.random().toString(36), currency: 'CZK', tags: [], items: [], ...o });

test('Konec záruky včetně konce měsíce', () => {
  assert.equal(warrantyEnd({ date: '2026-10-14', warrantyMonths: 24 }), '2028-10-14');
  assert.equal(warrantyEnd({ date: '2026-01-31', warrantyMonths: 1 }), '2026-02-28');
  assert.equal(warrantyEnd({ date: '2026-10-14', warrantyMonths: 0 }), null);
  assert.equal(daysLeft('2026-12-06', now), 1);
  assert.equal(formatLeft(400), 'zbývá 1 rok 1 měsíc');
  assert.equal(formatLeft(3), 'zbývá 3 dny');
});

test('Končící záruky', () => {
  const list = [R({ date: '2025-01-20', warrantyMonths: 24 }), R({ date: '2024-11-01', warrantyMonths: 24 }), R({ date: '2026-12-01', warrantyMonths: 24 })];
  const ex = expiringWarranties(list, 60, now);
  assert.equal(ex.length, 1);
  assert.equal(ex[0].r, list[0]);
});

test('Duplicity', () => {
  const a = R({ merchant: 'Billa', date: '2026-11-28', total: 519.7 });
  assert.equal(findDuplicate([a], R({ merchant: 'BILLA', date: '2026-11-28', total: 519.7 })), a);
  assert.equal(findDuplicate([a], R({ merchant: 'Billa', date: '2026-11-29', total: 519.7 })), null);
  assert.equal(findDuplicate([a], R({ merchant: 'Lidl', date: '2026-11-28', total: 519.7 })), null);
  assert.equal(findDuplicate([a], { ...a }), null); // úprava té samé účtenky
});

test('Rozpočty', () => {
  const list = [R({ category: 'restaurace', date: '2026-12-01', total: 2500 }), R({ category: 'restaurace', date: '2026-11-01', total: 900 }), R({ category: 'potraviny', date: '2026-12-02', total: 100 })];
  const s = budgetStatus(list, { restaurace: 3000, potraviny: 5000, phm: 0 }, '2026-12');
  assert.equal(s.length, 2);
  assert.equal(s[0].category, 'restaurace');
  assert.equal(s[0].spent, 2500);
});

test('Filtry', () => {
  const list = [
    R({ id: 'a', category: 'elektronika', date: '2025-05-01', total: 2490, warrantyMonths: 24, tags: ['Práce'] }),
    R({ id: 'b', category: 'elektronika', date: '2025-06-01', total: 300, warrantyMonths: 24 }),
    R({ id: 'c', category: 'potraviny', date: '2026-06-01', total: 1500 }),
  ];
  const f = (o) => applyFilter(list, { ...EMPTY_FILTER, ...o }, now).map((r) => r.id);
  assert.deepEqual(f({ category: 'elektronika', min: 1000, from: '2025-01-01', to: '2025-12-31' }), ['a']);
  assert.deepEqual(f({ warranty: true }), ['a', 'b']);
  assert.deepEqual(f({ tag: 'prace' }), ['a']);
  assert.deepEqual(f({ sort: 'high' }), ['a', 'c', 'b']);
  assert.equal(isFilterActive(EMPTY_FILTER), false);
  assert.deepEqual(allTags(list), ['Práce']);
});

test('ZIP soubor', async () => {
  assert.equal(crc32(new TextEncoder().encode('hello')), 0x3610a686);
  const blob = makeZip([{ name: 'a.txt', data: new TextEncoder().encode('ahoj') }, { name: 'složka/ž.txt', data: new Uint8Array([1, 2, 3]) }]);
  const buf = new Uint8Array(await blob.arrayBuffer());
  const fs = await import('node:fs');
  fs.writeFileSync('/tmp/test.zip', buf);
  const { execSync } = await import('node:child_process');
  const out = execSync('python3 -c "import zipfile;z=zipfile.ZipFile(\'/tmp/test.zip\');print(z.testzip(), z.namelist(), z.read(\'a.txt\'))"').toString();
  assert.match(out, /None \['a.txt', 'složka\/ž.txt'\] b'ahoj'/);
});

test('Vrácené zboží', async () => {
  const { effectiveTotal, returnedAmount } = await import('../js/features.js');
  const r = R({ total: 500, items: [{ name: 'Triko', price: 300, returned: true }, { name: 'Ponožky', price: 200 }] });
  assert.equal(effectiveTotal(r), 200);
  assert.equal(returnedAmount(r), 300);
  assert.equal(effectiveTotal({ ...r, returnedAll: true }), 0);
});

test('Vývoj cen podobných položek', async () => {
  const { priceHistory } = await import('../js/features.js');
  const list = [
    R({ id: '1', merchant: 'Lidl', date: '2026-11-01', items: [{ name: 'MÁSLO 250G', price: 54.9 }] }),
    R({ id: '2', merchant: 'Albert', date: '2026-12-01', items: [{ name: 'Máslo 250 g', price: 64.9 }, { name: 'Mléko', price: 20 }] }),
    R({ id: '3', merchant: 'Lidl', date: '2026-12-03', items: [{ name: 'Maslo 250g', quantity: 2, price: 119.8 }] }),
  ];
  const h = priceHistory(list, 'Máslo 250g');
  assert.equal(h.rows.length, 3);
  assert.equal(h.rows[0].unit, 59.9);
  assert.deepEqual(h.cheapest.map((c) => [c.merchant, c.unit]), [['Lidl', 54.9], ['Albert', 64.9]]);
});

test('Pravidelné platby', async () => {
  const { detectRecurring } = await import('../js/features.js');
  const list = ['2026-09-05', '2026-10-05', '2026-11-04', '2026-12-05'].map((d) => R({ merchant: 'Netflix', date: d, total: 259 }));
  list.push(R({ merchant: 'Albert', date: '2026-11-01', total: 300 }), R({ merchant: 'Albert', date: '2026-11-03', total: 50 }), R({ merchant: 'Albert', date: '2026-11-20', total: 800 }));
  list.push(R({ merchant: 'Pojišťovna', date: '2026-02-01', total: 1200, recurring: true }));
  const rec = detectRecurring(list, now);
  assert.deepEqual(rec.map((x) => x.merchant), ['Netflix', 'Pojišťovna']);
  assert.equal(rec[0].yearly, 3108);
  assert.equal(rec[0].period, 'month');
  assert.equal(rec[0].active, true);
  assert.equal(rec[1].active, false);
});

test('Slučování domácnosti', async () => {
  const { mergeReceipts } = await import('../js/features.js');
  const local = [R({ id: 'a', updatedAt: 5, merchant: 'A1' }), R({ id: 'b', updatedAt: 5 }), R({ id: 'x', updatedAt: 1 })];
  const remote = [R({ id: 'a', updatedAt: 9, merchant: 'A2' }), R({ id: 'c', updatedAt: 3 }), R({ id: 'd', updatedAt: 3 }), R({ id: 'x', updatedAt: 1 })];
  const m = mergeReceipts(local, remote, { d: 4 }, { x: 2 });
  assert.deepEqual(m.toUpdate.map((r) => r.merchant), ['A2']);
  assert.deepEqual(m.toAdd.map((r) => r.id), ['c']);
  assert.deepEqual(m.toDelete.map((r) => r.id), ['x']);
  assert.deepEqual(m.merged.map((r) => r.id).sort(), ['a', 'b', 'c']);
});
