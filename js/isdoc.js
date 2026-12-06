import { t } from './i18n.js';
// Česká e-faktura ISDOC (XML). Údaje jsou strukturované, takže se nemusí nic odhadovat.
const first = (el, name) => el?.getElementsByTagNameNS('*', name)[0] || null;
const text = (el, name) => first(el, name)?.textContent.trim() || '';
const num = (s) => {
  const v = Number.parseFloat(String(s).replace(',', '.'));
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
};

export function parseIsdoc(xml) {
  const doc = new DOMParser().parseFromString(xml, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error(t('Soubor ISDOC je poškozený.'));
  const inv = first(doc, 'Invoice');
  const supplier = first(first(inv, 'AccountingSupplierParty'), 'Party');
  const merchant = text(first(supplier, 'PartyName'), 'Name');
  const ico = text(first(supplier, 'PartyIdentification'), 'ID');
  const totals = first(inv, 'LegalMonetaryTotal');
  const total = num(text(totals, 'TaxInclusiveAmount') || text(totals, 'PayableAmount'));
  const items = [...(first(inv, 'InvoiceLines')?.getElementsByTagNameNS('*', 'InvoiceLine') || [])].map((line) => ({
    name: text(first(line, 'Item'), 'Description') || text(line, 'Note') || 'Položka',
    quantity: num(text(line, 'InvoicedQuantity')) || 1,
    price: num(text(line, 'LineExtensionAmountTaxInclusive') || text(line, 'LineExtensionAmount')),
  }));
  const parsed = {
    merchant,
    ico,
    invoiceNumber: text(inv, 'ID'),
    date: (text(inv, 'TaxPointDate') || text(inv, 'IssueDate')).slice(0, 10) || null,
    total,
    currency: text(inv, 'LocalCurrencyCode') || 'CZK',
    items,
  };
  const lines = [
    `Faktura ${parsed.invoiceNumber}`, `Dodavatel: ${merchant}`, `IČ: ${ico}`, `Datum: ${parsed.date}`,
    ...items.map((i) => `${i.name}  ${i.price ?? ''}`), `Celkem k úhradě: ${total ?? ''} ${parsed.currency}`,
  ];
  return { parsed, text: lines.join('\n') };
}
