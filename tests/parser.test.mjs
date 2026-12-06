import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseReceipt, parseAmount } from '../js/parser.js';
import { search } from '../js/search.js';

const now = new Date(2026, 11, 6, 20);

test('Albert – klasická účtenka', () => {
  const r = parseReceipt(`ALBERT
Albert Česká republika, s.r.o.
Radlická 520/117, Praha 5
IČO: 44012373  DIČ: CZ44012373
Daňový doklad
ROHLÍK TUKOVÝ 43G        3,90 B
MLÉKO POL. 1,5% 1L      24,90 B
2 x 19,90
BANÁNY                  39,80 B
SÝR EIDAM 30%           59,90 B
Mezisoučet             128,50
CELKEM K ÚHRADĚ         128,50 Kč
Platba kartou          128,50
Základ DPH 12%         114,73
Datum: 05.12.2026 18:42`, now);
  assert.equal(r.merchant, 'Albert');
  assert.equal(r.ico, '44012373');
  assert.equal(r.date, '2026-12-05');
  assert.equal(r.total, 128.5);
  assert.equal(r.category, 'potraviny');
  assert.deepEqual(r.items.map((i) => i.name), ['ROHLÍK TUKOVÝ 43G', 'MLÉKO POL. 1,5% 1L', 'BANÁNY', 'SÝR EIDAM 30%']);
  assert.equal(r.items[2].price, 39.8);
});

test('Neznámý prodejce, tisícovky, datum s mezerami', () => {
  const r = parseReceipt(`Daňový doklad č. 2026-0042
KOLA NOVÁK
Hlavní 12, Brno
IČ 12345678
Servis kola              1 250,00
Duše 28"   2 ks            378,00
K ZAPLACENÍ             1 628,00 Kč
6. 11. 2026`, now);
  assert.equal(r.merchant, 'Kola Novák');
  assert.equal(r.ico, '12345678');
  assert.equal(r.date, '2026-11-06');
  assert.equal(r.total, 1628);
  assert.equal(r.items.length, 2);
  assert.equal(r.items[1].quantity, 2);
  assert.equal(r.items[1].name, 'Duše 28"');
});

test('Čerpací stanice a EUR', () => {
  const r = parseReceipt(`OMV Slovensko
Natural 95   42,10 l
SPOLU EUR        68,45
2026-10-01`, now);
  assert.equal(r.merchant, 'OMV');
  assert.equal(r.currency, 'EUR');
  assert.equal(r.total, 68.45);
  assert.equal(r.category, 'phm');
  assert.equal(r.date, '2026-10-01');
});

test('Budoucí a neplatná data se ignorují', () => {
  const r = parseReceipt(`Obchod U Lípy
Záruka do 05.12.2028
31.02.2026
Prodej: 01.12.2026
Celkem 10,00`, now);
  assert.equal(r.date, '2026-12-01');
});

test('parseAmount', () => {
  assert.equal(parseAmount('1 234,50'), 1234.5);
  assert.equal(parseAmount('1.234,50'), 1234.5);
  assert.equal(parseAmount('12, 90'), 12.9);
  assert.equal(parseAmount('-5,00'), -5);
});

test('Vyhledávání bez diakritiky a podle částky', () => {
  const list = [
    { id: 1, merchant: 'Albert', items: [{ name: 'Sýr Eidam' }], rawText: '', note: '', tags: [], date: '2026-12-05', total: 128.5, currency: 'CZK', category: 'potraviny' },
    { id: 2, merchant: 'Alza.cz', items: [{ name: 'Sluchátka Sony' }], rawText: '', note: 'záruka 2 roky', tags: ['práce'], date: '2026-03-01', total: 2490, currency: 'CZK', category: 'elektronika' },
  ];
  assert.deepEqual(search(list, 'syr').map((r) => r.id), [1]);
  assert.deepEqual(search(list, 'sluchatka zaruka').map((r) => r.id), [2]);
  assert.deepEqual(search(list, '2490').map((r) => r.id), [2]);
  assert.deepEqual(search(list, '128,50').map((r) => r.id), [1]);
  assert.deepEqual(search(list, 'prace').map((r) => r.id), [2]);
  assert.deepEqual(search(list, 'brezen').map((r) => r.id), [2]);
  assert.equal(search(list, '').length, 2);
});

test('Lidl z OCR – K PLATBĚ, množství na dalším řádku, sleva', () => {
  const r = parseReceipt(`LIDL Česká republika v.0.S.
Nárožní 1359/11, Praha 5
IČ: 26178541 DIČ: CZ26178541
Rohlík tukový           2,90 B
5 x 2,90
Pečivo celkem          14,50 B
Mléko trv. 1,5%         19,90 B
Kuřecí prsní řízky     129,9O B
Sleva Lidl Plus        -10,00 A
K PLATBĚ            422,90
Platební karta         422,90
A 21% 168,51  35,39
19.11.2026 17:32  Pokl.3`, now);
  assert.equal(r.merchant, 'Lidl');
  assert.equal(r.total, 422.9);
  assert.equal(r.items[0].quantity, 5);
  assert.deepEqual(r.items.map((i) => i.price), [2.9, 19.9, 129.9, -10]);
});

test('Faktura: dodavatel, ne odběratel; DUZP; číslo faktury', () => {
  const r = parseReceipt(`FAKTURA - DAŇOVÝ DOKLAD č. 2026110045
Dodavatel:
Instalatérství Dvořák s.r.o.
Polní 8, 602 00 Brno
IČ: 11223344  DIČ: CZ11223344
Odběratel:
Jan Novák
Lipová 3, Praha
IČ: 99887766
Datum vystavení: 20.11.2026
Datum uskutečnění zdanitelného plnění: 18.11.2026
Datum splatnosti: 04.12.2026
Oprava baterie          1   1 500,00   21 %   1 815,00
Materiál                1     400,00   21 %     484,00
Celkem bez DPH                          1 900,00
Celkem k úhradě                         2 299,00 Kč`, now);
  assert.equal(r.merchant, 'Instalatérství Dvořák s.r.o.');
  assert.equal(r.ico, '11223344');
  assert.equal(r.date, '2026-11-18');
  assert.equal(r.total, 2299);
  assert.equal(r.invoiceNumber, '2026110045');
  assert.deepEqual(r.items.map((i) => i.name), ['Oprava baterie', 'Materiál']);
  assert.equal(r.items.length, 2);
});

test('E-mail s potvrzením objednávky', () => {
  const r = parseReceipt(`Pizzerie U Mostu <objednavky@pizzeriaumostu.cz>
Potvrzení objednávky č. 55821
Datum: 3. 12. 2026
Pizza Margherita 189,00 Kč
Tiramisu 89,00 Kč
Celkem zaplaceno 278,00 Kč`, now);
  assert.equal(r.merchant, 'Pizzerie U Mostu');
  assert.equal(r.total, 278);
  assert.equal(r.date, '2026-12-03');
  assert.equal(r.items.length, 2);
  assert.equal(r.category, 'restaurace');
});

test('QR platba na faktuře', () => {
  const r = parseReceipt(`Dodavatel: Firma ABC s.r.o.
SPD*1.0*ACC:CZ6508000000192000145399*AM:4840.00*CC:CZK*X-VS:2026001
Celkem 4 000,00`, now);
  assert.equal(r.total, 4840);
  assert.equal(r.merchant, 'Firma ABC s.r.o.');
});

test('Spojení více fotek s překryvem', async () => {
  const { joinPages } = await import('../js/parser.js');
  const a = 'LIDL\nRohlík 2,90\nMléko 19,90\nEidam 34,90';
  const b = 'Mléko 19,90\nEidam  34,90\nK PLATBĚ 57,70';
  assert.equal(joinPages([a, b]), 'LIDL\nRohlík 2,90\nMléko 19,90\nEidam 34,90\nK PLATBĚ 57,70');
  assert.equal(joinPages(['x 1', 'y 2']), 'x 1\ny 2');
});
