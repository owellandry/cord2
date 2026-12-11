/** Mercado Store fijo es-AR (requerido). */

export const MS_LOCALE_PATH = 'es-ar';
export const MS_MARKET = 'AR';
export const MS_LOCALE = 'es-AR';
export const MS_DEFAULT_MARKET = 'es-ar';

export const STORE_CART_URL = `https://www.microsoft.com/${MS_LOCALE_PATH}/store/cart`;

/** BuyNow siempre con market=AR & locale=es-AR. */
export const BUYNOW_ACTION =
  `https://www.microsoft.com/store/buynow?noCanonical=true&market=${MS_MARKET}&locale=${MS_LOCALE}&clientName=XboxCom`;

export function getMsLocalePath(): string {
  return MS_LOCALE_PATH;
}
export function getMsMarket(): string {
  return MS_MARKET;
}
export function getMsLocale(): string {
  return MS_LOCALE;
}
export function getMsDefaultMarket(): string {
  return MS_DEFAULT_MARKET;
}
export function getStoreCartUrl(): string {
  return STORE_CART_URL;
}
export function getBuyNowAction(): string {
  return BUYNOW_ACTION;
}

/** No-op: el mercado no sigue al perfil; siempre AR. */
export function setMsMarketFromCulture(culture: string): {
  market: string;
  locale: string;
  localePath: string;
} {
  if (culture && !/^es-AR$/i.test(culture) && !/^ar$/i.test(culture)) {
    console.warn(
      `[cord2] Perfil culture=${culture} pero el bot fuerza AR. Si ves ActiveMarketMismatch, la cuenta debe quedar en Argentina.`
    );
  }
  return { market: MS_MARKET, locale: MS_LOCALE, localePath: MS_LOCALE_PATH };
}

export function setMsMarketExplicit(_marketCode: string, _localeCode?: string): void {
  console.warn('[cord2] setMsMarketExplicit ignorado: mercado fijo AR');
}

/**
 * Si la URL es microsoft.com/<locale>/store/... y locale ≠ es-ar,
 * reescribe a es-ar. Deja pasar login.live, account, etc.
 */
export function forceEsArStoreUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (!/(^|\.)microsoft\.com$/i.test(u.hostname)) return null;

  const path = u.pathname;
  const m = path.match(/^\/([a-z]{2}-[a-z]{2})(\/store(?:\/.*)?)\/?$/i);
  if (m) {
    if (m[1].toLowerCase() === MS_LOCALE_PATH) return null;
    u.pathname = `/${MS_LOCALE_PATH}${m[2] || '/store/cart'}`;
    return u.toString();
  }

  if (/^\/store\/cart\/?$/i.test(path)) {
    u.pathname = `/${MS_LOCALE_PATH}/store/cart`;
    return u.toString();
  }

  return null;
}

export function forceActiveStoreUrl(raw: string): string | null {
  return forceEsArStoreUrl(raw);
}
