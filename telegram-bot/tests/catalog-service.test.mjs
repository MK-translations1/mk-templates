import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildOrderItemsFromDraft,
  calculateCartSummary,
  calculateItemPrice,
  CatalogService,
  getDocumentBasePrice,
} from '../src/domain/catalog-service.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultCatalogPath = path.resolve(__dirname, '../src/config/catalog.json');

test('CatalogService loads default modular catalog with doc=400, NZ=200, PB=100, 3 languages, and 5 MVP docs', () => {
  const service = new CatalogService({ catalogPath: defaultCatalogPath });
  const catalog = service.getCatalog();

  assert.equal(catalog.currency, 'UAH');
  assert.equal(catalog.addons.notarization.price, 200);
  assert.equal(catalog.addons.bureau_stamp.price, 100);
  assert.equal(catalog.languages.length, 3);
  assert.deepEqual(
    catalog.documents.map((d) => d.id),
    ['passport', 'birth', 'marriage', 'diploma', 'reserve']
  );

  // Single document pricing breakdown
  const noExtras = calculateItemPrice(catalog, { docId: 'passport', langId: 'en', notarization: false, bureau_stamp: false });
  assert.deepEqual(noExtras, { basePrice: 400, nzPrice: 0, pbPrice: 0, total: 400 });

  const withNz = calculateItemPrice(catalog, { docId: 'passport', langId: 'en', notarization: true, bureau_stamp: false });
  assert.equal(withNz.nzPrice, 200);
  assert.equal(withNz.total, 600);

  const withPb = calculateItemPrice(catalog, { docId: 'birth', langId: 'en', notarization: false, bureau_stamp: true });
  assert.equal(withPb.pbPrice, 100);
  assert.equal(withPb.total, 500);

  const withBoth = calculateItemPrice(catalog, { docId: 'diploma', langId: 'de', notarization: true, bureau_stamp: true });
  assert.equal(withBoth.total, 400 + 200 + 100);
});

test('Modular catalog swaps prices and items cleanly without code changes', () => {
  const customCatalog = {
    currency: 'UAH',
    addons: {
      notarization: { label: 'Нотаріальне засвідчення', shortLabel: 'НЗ', price: 950 },
      bureau_stamp: { label: 'Печатка бюро', shortLabel: 'ПБ', price: 700 },
    },
    languages: [{ id: 'fr', label: 'Французька', flag: '🇫🇷' }],
    documents: [
      { id: 'apostille', title: 'Довідка про несудимість', basePrice: 650, langPrices: { fr: 800 } },
    ],
  };

  assert.equal(getDocumentBasePrice(customCatalog, 'apostille', 'fr'), 800);
  const service = new CatalogService({ catalogData: customCatalog });

  const draft = {
    langId: 'fr',
    items: {
      apostille: { selected: true, notarization: true, bureau_stamp: true },
    },
  };
  const summary = calculateCartSummary(service.getCatalog(), draft);
  assert.equal(summary.totalAmount, 800 + 950 + 700);
  assert.equal(summary.items.length, 1);

  const orderItems = buildOrderItemsFromDraft(service.getCatalog(), draft);
  assert.deepEqual(orderItems, [
    {
      title: 'Довідка про несудимість',
      document_type: 'apostille',
      source_lang: 'UK',
      target_lang: 'Французька',
      notarization: true,
      bureau_stamp: true,
      qty: 1,
      price: 2450,
    },
  ]);
});
