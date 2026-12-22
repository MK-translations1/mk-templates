import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CATALOG_PATH = path.resolve(__dirname, '../config/catalog.json');

export function loadCatalog(catalogPath) {
  const target = catalogPath ? path.resolve(catalogPath) : DEFAULT_CATALOG_PATH;
  const raw = fs.readFileSync(target, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || !Array.isArray(parsed.documents) || !Array.isArray(parsed.languages) || !parsed.addons) {
    throw new Error(`Некоректна структура каталогу: ${target}`);
  }
  return parsed;
}

export function getDocumentBasePrice(catalog, docId, langId) {
  const doc = catalog.documents.find((d) => d.id === docId);
  if (!doc) return 0;
  if (doc.langPrices && langId && doc.langPrices[langId] !== undefined) {
    return Number(doc.langPrices[langId]);
  }
  return Number(doc.basePrice || 0);
}

export function calculateItemPrice(catalog, { docId, langId, notarization = false, bureau_stamp = false }) {
  const basePrice = getDocumentBasePrice(catalog, docId, langId);
  const nzPrice = notarization ? Number(catalog.addons?.notarization?.price || 0) : 0;
  const pbPrice = bureau_stamp ? Number(catalog.addons?.bureau_stamp?.price || 0) : 0;
  return {
    basePrice,
    nzPrice,
    pbPrice,
    total: basePrice + nzPrice + pbPrice,
  };
}

export function calculateCartSummary(catalog, draft) {
  const lang = catalog.languages.find((l) => l.id === draft?.langId) || null;
  const itemsMap = draft?.items || {};
  const summaryItems = [];

  for (const doc of catalog.documents) {
    const entry = itemsMap[doc.id];
    if (!entry || !entry.selected) continue;
    const notarization = Boolean(entry.notarization);
    const bureau_stamp = Boolean(entry.bureau_stamp);
    const breakdown = calculateItemPrice(catalog, {
      docId: doc.id,
      langId: draft?.langId,
      notarization,
      bureau_stamp,
    });
    summaryItems.push({
      docId: doc.id,
      title: doc.title,
      targetLang: lang ? lang.label : draft?.langLabel || null,
      notarization,
      bureau_stamp,
      ...breakdown,
    });
  }

  const totalAmount = summaryItems.reduce((sum, i) => sum + i.total, 0);
  return {
    currency: catalog.currency || 'UAH',
    lang,
    items: summaryItems,
    totalAmount,
  };
}

export function buildOrderItemsFromDraft(catalog, draft) {
  const summary = calculateCartSummary(catalog, draft);
  return summary.items.map((item) => ({
    title: item.title,
    document_type: item.docId,
    source_lang: 'UK',
    target_lang: item.targetLang,
    notarization: item.notarization,
    bureau_stamp: item.bureau_stamp,
    qty: 1,
    price: item.total,
  }));
}

/**
 * Modular catalog provider: reads prices/languages/documents from catalog.json
 * (or custom catalogData) so pricing updates require editing only 1 JSON file.
 */
export class CatalogService {
  constructor({ catalogPath = null, catalogData = null } = {}) {
    this.catalogPath = catalogPath ? path.resolve(catalogPath) : DEFAULT_CATALOG_PATH;
    this.catalogData = catalogData;
  }

  getCatalog() {
    if (this.catalogData) return this.catalogData;
    return loadCatalog(this.catalogPath);
  }
}
