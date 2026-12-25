export function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function isPlaceholder(value) {
  return /^\[.+\]$/.test(String(value ?? '').trim());
}

export function renderField(value) {
  const str = String(value ?? '').trim();
  if (isPlaceholder(str)) {
    return `<mark class="legal-placeholder">${esc(str)}</mark>`;
  }
  return esc(str);
}

export function renderEmailField(value) {
  const str = String(value ?? '').trim();
  if (isPlaceholder(str)) return renderField(str);
  return `<a href="mailto:${esc(str)}">${esc(str)}</a>`;
}

export function renderPhoneField(value) {
  const str = String(value ?? '').trim();
  if (isPlaceholder(str)) return renderField(str);
  const hrefTel = str.replace(/[^\d+]/g, '');
  return `<a href="tel:${esc(hrefTel)}">${esc(str)}</a>`;
}

const LEGAL_NAV_ITEMS = Object.freeze([
  Object.freeze({ slug: 'offer', href: '/offer', label: 'Публічна оферта' }),
  Object.freeze({ slug: 'privacy', href: '/privacy', label: 'Політика конфіденційності' }),
  Object.freeze({ slug: 'terms', href: '/terms', label: 'Угода користувача' }),
]);

/**
 * Renders shared DOCU-branded layout for standalone legal pages.
 */
export function renderLegalLayout({
  title,
  subtitle = '',
  activeSlug,
  effectiveDate,
  botUsername = 'docu_me_bot',
  contentHtml,
}) {
  const safeBot = String(botUsername || 'docu_me_bot').replace(/^@/, '');
  const navLinks = LEGAL_NAV_ITEMS.map((item) => {
    const active = item.slug === activeSlug ? ' aria-current="page" class="active"' : '';
    return `<a href="${item.href}"${active}>${esc(item.label)}</a>`;
  }).join('');

  return `<!doctype html>
<html lang="uk">
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="light dark">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} — DOCU</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>
  *{box-sizing:border-box}
  html{--blue:#2445d6;--ink:#111827;--muted:#545c6d;--line:#e4e6eb;--paper:#f6f4ef;--surface:#fff;--bg:#f6f7fc;--ph-bg:#fef3c7;--ph-ink:#92400e;--tab-bg:#eef1ff}
  @media(prefers-color-scheme:dark){
    html{--blue:#a4bcff;--ink:#f6f7fc;--muted:#c3cbdd;--line:#344055;--paper:#171d29;--surface:#192131;--bg:#10141e;--ph-bg:#451a03;--ph-ink:#fde68a;--tab-bg:#233456}
  }
  body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.62 -apple-system,BlinkMacSystemFont,"Helvetica Neue",Arial,sans-serif;letter-spacing:-.01em}
  a{color:var(--blue);text-decoration:none}
  a:hover{text-decoration:underline}
  .wrap{width:min(92%,880px);margin:0 auto}
  header{background:var(--surface);border-bottom:1px solid var(--line)}
  .topbar{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:72px;padding:10px 0;flex-wrap:wrap}
  .logo{display:inline-flex;align-items:center;gap:8px;letter-spacing:.02em;font-size:22px;font-weight:800;color:var(--ink);text-decoration:none}
  .logo:hover{text-decoration:none}
  .logo svg{width:32px;height:32px;flex:none}
  .logo-dot{color:var(--blue)}
  .header-actions{display:flex;align-items:center;gap:16px;font-size:15px;font-weight:500}
  .header-actions .back{color:var(--ink)}
  .legal-tabs{display:flex;flex-wrap:wrap;gap:8px;padding:24px 0 0}
  .legal-tabs a{display:inline-flex;align-items:center;padding:9px 14px;border-radius:999px;font-size:14px;font-weight:550;color:var(--muted);background:var(--surface);border:1px solid var(--line);text-decoration:none}
  .legal-tabs a:hover{color:var(--blue);border-color:var(--blue);text-decoration:none}
  .legal-tabs a.active{color:var(--blue);background:var(--tab-bg);border-color:var(--blue)}
  main{padding:16px 0 56px}
  .legal-doc{max-width:780px;background:var(--surface);border:1px solid var(--line);border-radius:22px;padding:clamp(24px,4vw,48px);box-shadow:0 12px 36px rgba(17,24,39,.05)}
  .legal-doc h1{margin:0;font-size:clamp(30px,4vw,42px);line-height:1.12;letter-spacing:-.04em}
  .legal-subtitle{margin:10px 0 0;font-size:clamp(17px,2vw,20px);font-weight:600;color:var(--ink)}
  .legal-date{margin:10px 0 26px;font-size:14.5px;color:var(--muted);padding-bottom:18px;border-bottom:1px solid var(--line)}
  .legal-doc h2{margin:28px 0 10px;font-size:20px;line-height:1.3;letter-spacing:-.025em;color:var(--ink)}
  .legal-doc p{margin:0 0 14px;color:var(--ink)}
  .legal-doc ul{margin:0 0 14px;padding-left:22px}
  .legal-doc li{margin:0 0 8px}
  .legal-placeholder{background:var(--ph-bg);color:var(--ph-ink);padding:1px 6px;border-radius:6px;font-weight:600;font-size:.95em}
  footer{border-top:1px solid var(--line);padding:26px 0 40px;font-size:14px;color:var(--muted)}
  .footer-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:14px 24px}
  .footer-links{display:flex;flex-wrap:wrap;gap:12px 18px}
  .footer-links a{color:var(--muted)}
  .footer-links a:hover{color:var(--blue)}
  @media(max-width:600px){
    .header-actions{gap:12px;font-size:14px}
    .legal-doc{border-radius:16px;padding:22px 18px}
  }
</style>
</head>
<body>
  <header>
    <div class="wrap topbar">
      <a href="/" class="logo"><svg viewBox="0 0 38 38" aria-hidden="true"><path fill="#2445D6" d="M10.5 2H23l9 9v20.5a4.5 4.5 0 0 1-4.5 4.5h-17A4.5 4.5 0 0 1 6 31.5v-25A4.5 4.5 0 0 1 10.5 2Z"/><path fill="#111E5C" d="M23 2v6.5A2.5 2.5 0 0 0 25.5 11H32L23 2Z"/><path fill="#FFFFFF" d="M19 11.8Q19.8 18.7 26.7 19.5Q19.8 20.3 19 27.2Q18.2 20.3 11.3 19.5Q18.2 18.7 19 11.8Z"/></svg><span class="logo-word">DOCU<span class="logo-dot">.</span>ME</span></a>
      <div class="header-actions">
        <a class="back" href="/">← На головну</a>
        <a href="https://t.me/${esc(safeBot)}" target="_blank" rel="noopener">Написати в Telegram</a>
      </div>
    </div>
  </header>
  <div class="wrap">
    <nav class="legal-tabs" aria-label="Юридичні документи">${navLinks}</nav>
  </div>
  <main class="wrap">
    <article class="legal-doc">
      <h1>${esc(title)}</h1>
      ${subtitle ? `<p class="legal-subtitle">${esc(subtitle)}</p>` : ''}
      <p class="legal-date">Редакція від ${renderField(effectiveDate)}</p>
      ${contentHtml}
    </article>
  </main>
  <footer>
    <div class="wrap footer-row">
      <span>© 2026 DOCU</span>
      <div class="footer-links">
        <a href="/">Головна</a>
        <a href="/offer">Публічна оферта</a>
        <a href="/privacy">Політика конфіденційності</a>
        <a href="/terms">Угода користувача</a>
        <a href="https://t.me/${esc(safeBot)}" target="_blank" rel="noopener">@${esc(safeBot)}</a>
      </div>
    </div>
  </footer>
</body>
</html>`;
}
