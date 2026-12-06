import { test } from 'node:test';
import assert from 'node:assert/strict';
import { t, tp, setLang, monthName } from '../js/i18n.js';
import { DICT, PLURALS } from '../js/i18n-data.js';

const ph = (s) => (s.match(/\{\d\}/g) || []).sort().join();

test('každý překlad má 4 jazyky a stejné zástupné znaky', () => {
  for (const [cs, row] of Object.entries(DICT)) {
    assert.equal(row.length, 4, cs);
    for (const tr of row) { assert.ok(tr, cs); assert.equal(ph(tr), ph(cs), cs); }
  }
});

test('tvary slov podle čísla', () => {
  setLang('cs');
  assert.equal(tp(1, 'účtenka'), '1 účtenka');
  assert.equal(tp(3, 'účtenka'), '3 účtenky');
  assert.equal(tp(5, 'účtenka'), '5 účtenek');
  assert.equal(tp(2, 'rok'), '2 roky');
  setLang('en');
  assert.equal(tp(1, 'účtenka'), '1 receipt');
  assert.equal(tp(5, 'účtenka'), '5 receipts');
  setLang('de');
  assert.equal(tp(2, 'měsíc'), '2 Monate');
  setLang('uk');
  assert.equal(tp(1, 'den'), '1 день');
  assert.equal(tp(3, 'den'), '3 дні');
  assert.equal(tp(11, 'den'), '11 днів');
  assert.equal(tp(21, 'den'), '21 день');
  setLang('sk');
  assert.equal(tp(5, 'výsledek'), '5 výsledkov');
  setLang('cs');
});

test('překlad textu a měsíců', () => {
  setLang('de');
  assert.equal(t('Uložit'), 'Speichern');
  assert.equal(t('Cena: {0}', ['5 €']), 'Preis: 5 €');
  assert.equal(t('Text, který není ve slovníku'), 'Text, který není ve slovníku');
  assert.equal(monthName(3), 'März');
  setLang('cs');
  assert.equal(t('Uložit'), 'Uložit');
  assert.equal(monthName(1), 'Leden');
});
