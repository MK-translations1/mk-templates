import { renderTermsPage } from './terms-page.mjs';
import { renderPrivacyPage } from './privacy-page.mjs';
import { renderOfferPage } from './offer-page.mjs';

export { renderTermsPage, renderPrivacyPage, renderOfferPage };

/**
 * Resolves a legal page HTML string by URL pathname, or null if not a legal route.
 */
export function renderLegalPageByPath(urlPath, legalMeta) {
  switch (urlPath) {
    case '/terms':
    case '/terms.html':
      return renderTermsPage(legalMeta);
    case '/privacy':
    case '/privacy.html':
      return renderPrivacyPage(legalMeta);
    case '/offer':
    case '/offer.html':
      return renderOfferPage(legalMeta);
    default:
      return null;
  }
}
