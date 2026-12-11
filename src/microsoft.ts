/* Cliente de Microsoft Store / Account.
   Cuenta y catálogo: HTTP directo con axios (responden 200 con WLID).
   TODO el flujo del carrito: Playwright + navegador real (Chrome con puerto 9222)
   para sortear el 423 de Akamai. El navegador se mantiene abierto entre comandos
   para conservar las cookies de Akamai validadas (_abck, ak_bmsc, etc.).
   WLID se lee de variables de entorno o de /cuenta, nunca se imprime. */

import axios, { AxiosInstance } from 'axios';
import { chromium, ChromiumBrowser, BrowserContext, Page, Response as PwResponse } from 'playwright';
import { logTrace, attachAxiosLogger } from './logger';
import {
  BUYNOW_ACTION,
  MS_LOCALE,
  MS_MARKET,
  STORE_CART_URL,
  getBuyNowAction,
  getMsLocale,
  getMsMarket,
  getStoreCartUrl,
  setMsMarketFromCulture,
} from './msMarket';
import {
  MicrosoftAccountInfo,
  PaymentInstrument,
  CartState,
  CheckoutResult,
  StoreOffer,
  CheckoutFailReason,
} from './types';

const CART_BASE = 'https://cart.production.store-web.dynamics.com/v1.0/Cart';
const PAYMENT_BASE = 'https://paymentinstruments.mp.microsoft.com/v6.0/users/me';

type CartProduct = { productId: string; skuId: string; availabilityId: string };

interface RawAddress { country: string; region?: string; }
interface RawMethod { paymentMethodFamily?: string; paymentMethodType?: string; display?: { name?: string }; }
interface RawInstrument { id?: string; status?: string; paymentMethod?: RawMethod; details?: { accountHolderName?: string; lastFourDigits?: string; expiryMonth?: string | number; expiryYear?: string | number }; }

function methodLabel(m: RawMethod | undefined): string {
  return m?.display?.name || m?.paymentMethodType || m?.paymentMethodFamily || '—';
}

/** Ticket pelado (sin WLID1.0 / t=). Los headers vuelven a armar `WLID1.0=t=<ticket>`. */
function normalizeWlidToken(raw: string): string {
  let v = raw.trim().replace(/^["']|["']$/g, '').trim();
  v = v.replace(/^WLID1\.0\s*=?\s*(?:t\s*=\s*)?/i, '');
  v = v.replace(/^t\s*=\s*/i, '');
  if (
    (v.startsWith('"') && v.endsWith('"')) ||
    (v.startsWith("'") && v.endsWith("'"))
  ) {
    v = v.slice(1, -1).trim();
  }
  return v.trim();
}

interface PayOpts {
  cvv?: string;
  cve?: string;
  paymentInstrumentId?: string;
  paymentInstrumentType?: string;
  chargeThreshold?: number;
}

export class MicrosoftClient {
  private http: AxiosInstance;
  private accountHttp: AxiosInstance;
  private browser: ChromiumBrowser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private browserReady = false;
  /** productId/sku por cartId (para reabrir BuyNow en /pagar). */
  private cartProducts = new Map<string, CartProduct>();
  /** Si el clic «Suscribirse» ya disparó purchase, /pagar no vuelve a pedir XHR. */
  private lastUiPurchase: { cartId: string; result: CheckoutResult } | null = null;

  private readonly wlid: string;
  private readonly market: string;
  private readonly skuId: string;
  private readonly availabilityId: string;

  constructor(wlid: string, market: string = 'es-ar', skuId: string = 'CFQ7TTC0L23L', availabilityId: string = 'CFQ7TTC0K511') {
    this.wlid = normalizeWlidToken(wlid);
    this.market = market;
    this.skuId = skuId;
    this.availabilityId = availabilityId;

    this.http = axios.create({
      baseURL: CART_BASE,
      timeout: 30000,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    });

    this.accountHttp = axios.create({
      baseURL: PAYMENT_BASE,
      timeout: 20000,
      headers: { Accept: 'application/json' },
    });

    attachAxiosLogger(this.http, 'cart');
    attachAxiosLogger(this.accountHttp, 'account');
  }

  /* ==================== Navegador (Playwright) ==================== */

  async ensureBrowser(): Promise<ChromiumBrowser> {
    if (this.browser && this.browserReady) {
      let alive = false;
      try {
        alive = this.browser.isConnected();
      } catch {
        alive = false;
      }
      if (alive) return this.browser;
      console.warn('[cord2] Conexión CDP perdida, reconectando…');
      this.browser = null;
      this.context = null;
      this.page = null;
      this.browserReady = false;
    }

    try {
      this.browser = await chromium.connectOverCDP('http://localhost:9222');
      this.browserReady = true;
      console.log('[cord2] Conectado a Chrome existente por CDP (puerto 9222)');
      return this.browser;
    } catch {
      const userDataDir = 'C:/Users/owell/AppData/Local/Google/Chrome/User Data/Default';
      const ctx = await chromium.launchPersistentContext(userDataDir, { headless: false, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
      this.context = ctx;
      this.browser = {
        contexts: () => [ctx],
        newContext: async () => ctx,
        close: async () => await ctx.close(),
        version: () => 'chromium-persistent',
      } as unknown as ChromiumBrowser;
      this.browserReady = true;
      console.log('[cord2] Chromium lanzado con perfil de usuario de Chrome');
      return this.browser as ChromiumBrowser;
    }
  }

  private resolveWlid(token?: string): string {
    const v = normalizeWlidToken(token || this.wlid);
    if (!v) throw new Error('No hay WLID. Ejecuta /cuenta primero.');
    return v;
  }

  private async getPage(): Promise<Page> {
    const usable = (p: Page | null | undefined): p is Page => {
      if (!p) return false;
      try {
        if (p.isClosed()) return false;
        const u = p.url();
        return !u.startsWith('devtools://') && !u.startsWith('chrome-extension://');
      } catch {
        return false;
      }
    };

    if (usable(this.page)) return this.page;

    const browser = await this.ensureBrowser();
    const contexts = browser.contexts();
    this.context = contexts.length > 0 ? contexts[0] : await browser.newContext();
    const pages = this.context.pages().filter((p) => usable(p));
    const ms = pages.find((p) => /microsoft\.com/i.test(p.url()));
    this.page = ms ?? pages[0] ?? (await this.context.newPage());
    return this.page;
  }

  /** goto con reintento si la pestaña/navegador se cerró. */
  private async safeGoto(url: string, options: Parameters<Page['goto']>[1]): Promise<Page> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const page = await this.getPage();
      try {
        await page.goto(url, options);
        return page;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/has been closed|Target closed|disconnected|Browser closed/i.test(msg) || attempt === 2) throw err;
        console.warn(`[cord2] Pestaña cerrada durante goto (intento ${attempt + 1}/3), reintento…`);
        this.page = null;
        if (/browser|disconnected/i.test(msg)) {
          this.browser = null;
          this.browserReady = false;
        }
      }
    }
    throw new Error('safeGoto: sin reintentos');
  }

  /* Warm-up: cargar la página del carrito para que Akamai asigne cookies válidas */
  private async warmUp(): Promise<void> {
    const market = getMsMarket();
    const locale = getMsLocale();
    const url = `${getStoreCartUrl()}?market=${market}&locale=${locale}`;
    await this.safeGoto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    console.log(`[cord2] Warm-up: carrito ${market}/${locale} (cookies Akamai)`);
  }

  async openLogin(): Promise<{ loggedIn: boolean; url: string }> {
    const page = await this.getPage();
    const regionUpper = this.market.split('-')[1] ?? this.market.split('-')[0] ?? this.market;
    const locale = this.market.includes('-') ? `${this.market.split('-')[0].toLowerCase()}-${regionUpper}` : this.market;
    const url = `https://www.microsoft.com/store/purchase/buynowui/buynow?noCanonical=true&market=${regionUpper}&locale=${locale}&clientName=XboxCom`;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    // Detectar si hay sesión: buscar indicadores de login en la página
    const loggedIn = await page.evaluate(() => {
      const html = document.documentElement.innerHTML || '';
      return !html.includes('Inicia sesión') && !html.includes('Sign in') && !html.includes('account.microsoft.com');
    });
    return { loggedIn, url };
  }

  async browserStatus(): Promise<{ loggedIn: boolean; url: string }> {
    if (!this.page) return { loggedIn: false, url: '' };
    try {
      const url = this.page.url();
      const loggedIn = await this.page.evaluate(() => {
        const html = document.documentElement.innerHTML || '';
        return !html.includes('Inicia sesión') && !html.includes('Sign in') && !html.includes('account.microsoft.com');
      });
      return { loggedIn, url };
    } catch {
      return { loggedIn: false, url: this.page.url() };
    }
  }

  /* ==================== Cuenta (HTTP directo) ==================== */

  private authHeaders(token?: string, tryQuoted = false): Record<string, string> {
    const value = this.resolveWlid(token);
    return {
      Authorization: tryQuoted ? `WLID1.0="${value}"` : `WLID1.0=t=${value}`,
    };
  }

  async getAccountInfo(token?: string): Promise<MicrosoftAccountInfo> {
    const tryAuth = async (quoted: boolean) => {
      const headers = this.authHeaders(token, quoted);
      return await Promise.all([
        this.accountHttp.get<RawAddress[]>('/addresses', { headers }),
        this.accountHttp.get<RawInstrument[]>('/paymentInstrumentsEx?status=active&language=es-AR&partner=northstarweb', { headers }),
      ]);
    };
    try {
      const [addressRes, instrumentRes] = await tryAuth(false);
      return this.buildAccountInfo(addressRes, instrumentRes);
    } catch (err: any) {
      if (err?.response?.status === 401) {
        const [addressRes, instrumentRes] = await tryAuth(true);
        return this.buildAccountInfo(addressRes, instrumentRes);
      }
      throw err;
    }
  }

  private buildAccountInfo(ar: { data: RawAddress[] }, ir: { data: RawInstrument[] }): MicrosoftAccountInfo {
    const addresses = (ar.data ?? []).filter(i => i.country).map(i => ({ country: i.country, region: i.region }));
    const name = (ir.data ?? []).map(i => i.details?.accountHolderName?.trim()).find(h => !!h);
    return { country: addresses[0]?.country ?? '', region: addresses[0]?.region ?? '', name, addresses };
  }

  async getPaymentInstruments(token?: string): Promise<PaymentInstrument[]> {
    const tryAuth = async (quoted: boolean) => {
      const headers = this.authHeaders(token, quoted);
      return await this.accountHttp.get<RawInstrument[]>('/paymentInstrumentsEx?status=active&language=es-AR&partner=northstarweb', { headers });
    };
    try {
      const { data } = await tryAuth(false);
      return this.buildInstruments(data);
    } catch (err: any) {
      if (err?.response?.status === 401) {
        const { data } = await tryAuth(true);
        return this.buildInstruments(data);
      }
      throw err;
    }
  }

  private buildInstruments(data: RawInstrument[]): PaymentInstrument[] {
    return (data ?? []).map(i => ({
      id: i.id ?? '',
      type: i.paymentMethod?.paymentMethodFamily ?? 'unknown',
      brand: methodLabel(i.paymentMethod),
      lastFour: i.details?.lastFourDigits || undefined,
      expirationMonth: (() => { const m = i.details?.expiryMonth; return Number.isFinite(Number(m)) && Number(m) > 0 ? Number(m) : undefined; })(),
      expirationYear: (() => { const y = i.details?.expiryYear; return Number.isFinite(Number(y)) && Number(y) > 0 ? Number(y) : undefined; })(),
      isDefault: false,
      status: i.status,
    }));
  }

  /* ==================== Perfil / dirección (HTTP directo, write) ====================

     El PUR ActiveMarketMismatch se dispara cuando el país del perfil/dirección de
     facturación no coincide con el mercado del carrito. AutoXGP y proxies AR
     demuestran que la fix real es escribir profileCountry=ar y una dirección de
     facturación en AR ANTES de prepareCheckout/purchase. WLID autentica estos
     endpoints directamente (sin Playwright). */

  async postProfile(token?: string, profileCountry = 'ar', culture = 'es-AR'): Promise<{ ok: boolean; status: number; text: string }> {
    const wlid = this.resolveWlid(token);
    const headers = this.authHeaders(wlid);
    const body = {
      profileType: 'consumerprerequisites',
      profileCountry,
      profileOperation: 'add',
      type: 'consumer',
      first_name: 'Usuario',
      last_name: 'cord2',
      email_address: '',
      culture,
    };
    try {
      const res = await this.accountHttp.post('/profiles', body, { headers });
      return { ok: true, status: res.status, text: JSON.stringify(res.data) };
    } catch (err: any) {
      const status = err?.response?.status ?? 0;
      const text = err?.response?.data ?? err?.message ?? String(err);
      return { ok: false, status, text: typeof text === 'string' ? text : JSON.stringify(text) };
    }
  }

  async postAddress(token?: string, address?: Record<string, unknown>): Promise<{ ok: boolean; status: number; text: string; id?: string }> {
    const wlid = this.resolveWlid(token);
    const headers = this.authHeaders(wlid);
    const body: Record<string, unknown> = {
      addressCountry: 'ar',
      addressType: 'billing',
      address_line1: 'Av. Corrientes 1234',
      address_line2: '',
      city: 'Ciudad Autonoma de Buenos Aires',
      country: 'ar',
      postal_code: '1043',
      region: 'C',
      ...address,
    };
    try {
      const res = await this.accountHttp.post('/addresses', body, { headers });
      let id: string | undefined;
      try { id = String(res.data?.id ?? ''); } catch { /* ignore */ }
      return { ok: true, status: res.status, text: JSON.stringify(res.data), id };
    } catch (err: any) {
      const status = err?.response?.status ?? 0;
      const text = err?.response?.data ?? err?.message ?? String(err);
      return { ok: false, status, text: typeof text === 'string' ? text : JSON.stringify(text) };
    }
  }

  /* ==================== fetch dentro de Chrome (robusto) ==================== */

  /** Asegura que la pestaña esté en microsoft.com (origen válido para CORS hacia dynamics). */
  private async ensureMsOrigin(): Promise<Page> {
    let page = await this.getPage();
    const cart = getStoreCartUrl();
    const onStore = /^https:\/\/(www\.)?microsoft\.com/i.test(page.url());
    const onActiveLocale = new RegExp(`/${getMsLocale().split('-').join('-').toLowerCase()}/store`, 'i').test(
      page.url()
    );
    /* getMsLocalePath is lowercase es-mx; URL may vary */
    const locPath = getStoreCartUrl().match(/microsoft\.com\/([^/]+)\//i)?.[1] || 'es-ar';
    const onLocale = new RegExp(`/${locPath}/store`, 'i').test(page.url());
    if (!onStore || !onLocale) {
      page = await this.safeGoto(cart, { waitUntil: 'domcontentloaded', timeout: 60000 });
    }
    void onActiveLocale;
    return page;
  }

  /**
   * Llamada HTTP desde el Chrome real. Si window.fetch está envuelto/bloqueado por algo
   * (extensión, ClickTale, etc.) cae a fetch nativo guardado y luego a XMLHttpRequest.
   */
  private async browserFetch(
    label: string,
    url: string,
    init: { method: string; headers?: Record<string, string>; body?: unknown },
    timeoutMs = 35000
  ): Promise<{ status: number; text: string; via: string }> {
    const page = await this.ensureMsOrigin();
    logTrace(`browserFetch:${label}`, 'request', { url, method: init.method, headers: init.headers, body: init.body, pageUrl: page.url() });
    try {
      const res = await page.evaluate(
        async ({ url, method, headers, body, timeoutMs }) => {
          const payload = body === undefined || body === null ? undefined : JSON.stringify(body);
          const errors: string[] = [];

          const viaFetch = async (f: typeof fetch, name: string) => {
            const ctrl = new AbortController();
            const t = setTimeout(() => ctrl.abort(), timeoutMs);
            try {
              const r = await f(url, { method, headers, body: payload, credentials: 'include', signal: ctrl.signal });
              return { status: r.status, text: await r.text(), via: name };
            } finally {
              clearTimeout(t);
            }
          };

          const viaXhr = () =>
            new Promise<{ status: number; text: string; via: string }>((resolve, reject) => {
              const NativeXHR: typeof XMLHttpRequest = (window as any).__cord2NativeXHR || XMLHttpRequest;
              const xhr = new NativeXHR();
              xhr.open(method, url, true);
              xhr.timeout = timeoutMs;
              xhr.withCredentials = true;
              const skip = /^(host|content-length|user-agent|origin|referer|connection|cookie)$/i;
              Object.keys(headers || {}).forEach((k) => {
                if (skip.test(k)) return;
                try { xhr.setRequestHeader(k, headers[k]); } catch { /* ignore */ }
              });
              xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText || '', via: 'xhr' });
              xhr.onerror = () => reject(new Error('xhr network error'));
              xhr.ontimeout = () => reject(new Error('xhr timeout'));
              xhr.send(payload ?? null);
            });

          const attempts: Array<() => Promise<{ status: number; text: string; via: string }>> = [];
          const nativeFetch = (window as any).__cord2NativeFetch as typeof fetch | undefined;
          if (nativeFetch) attempts.push(() => viaFetch(nativeFetch, 'native-fetch'));
          attempts.push(() => viaFetch(window.fetch.bind(window), 'fetch'));
          attempts.push(viaXhr);

          for (const run of attempts) {
            try {
              return await run();
            } catch (e) {
              errors.push(e instanceof Error ? e.message : String(e));
            }
          }
          throw new Error(`todas las vías fallaron: ${errors.join(' | ')}`);
        },
        { url, method: init.method, headers: init.headers || {}, body: init.body, timeoutMs }
      );
      logTrace(`browserFetch:${label}`, 'response', { status: res.status, via: res.via, len: res.text.length, text: res.text.slice(0, 6000) });
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logTrace(`browserFetch:${label}`, 'error', { url, error: msg });
      console.error(`[cord2] ${label}: ${msg}`);
      throw new Error(`${label}: ${msg}`);
    }
  }

  private msHeaders(wlid: string, extra?: Record<string, string>): Record<string, string> {
    return {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `WLID1.0=t=${wlid}`,
      'x-ms-client-type': 'XboxCom',
      'x-ms-market': getMsMarket(),
      ...extra,
    };
  }

  private parseBootstrap(html: string) {
    return {
      len: html.length,
      cartId: html.match(/"cartId"\s*:\s*"([0-9a-f-]{36})"/i)?.[1] ?? null,
      riskId: html.match(/"riskId"\s*:\s*"([0-9a-f-]{36})"/i)?.[1] ?? null,
      alternativeMuid: html.match(/"alternativeMuid"\s*:\s*"([0-9A-F]{32})"/i)?.[1] ?? null,
      vectorId: html.match(/"vectorId"\s*:\s*"([0-9A-F]{64})"/i)?.[1] ?? null,
      cvServerStart: html.match(/"cvServerStart"\s*:\s*"([^"]+)"/i)?.[1] ?? null,
      title: html.match(/<title>([^<]*)<\/title>/i)?.[1] ?? '',
    };
  }

  private classifyFailure(status: number | undefined, text: string, fallback: string): { reason: CheckoutFailReason; hint: string } {
    const blob = `${fallback}\n${text}`.toLowerCase();
    /* In-page a Dynamics sin _abck → Akamai 423; CORS lo muestra como Failed to fetch / ERR_FAILED. */
    if (status === 423 || /akamai|access denied|err_failed|failed to fetch|xhr network error|todas las v[ií]as/.test(blob)) {
      return {
        reason: 'akamai_423',
        hint: 'Akamai bloquea el XHR a Dynamics (sin cookie _abck). El bot debe pagar con clic «Suscribirse» en BuyNow, no con fetch. Reiniciá el bot y reintentá /pagar.',
      };
    }
    if (/incorrectregion|activemarketmismatch|puractivemarketmismatch|regi[oó]n incorrecta|app-missingprerequisites|hubo un problema/.test(blob)) {
      return {
        reason: 'region',
        hint: 'Microsoft rechazó ActiveMarketMismatch (PUR). Aunque culture/paymentinstruments esté en es-AR y el carrito diga market=AR, el país MSA (account.live.com/editprof → Country/region) o una suscripción/dirección anclada a otro mercado (p. ej. MX) sigue bloqueando el cobro AR.',
      };
    }
    if (/cvv|cvc|csv|security.?code/.test(blob)) return { reason: 'cvv', hint: 'Revisa el CVV de la tarjeta.' };
    if (/declin|insufficient|do not honor|rechazad/.test(blob)) return { reason: 'payment_declined', hint: 'La tarjeta fue rechazada.' };
    if (status === 401 || status === 403) return { reason: 'auth', hint: 'El WLID expiró o no autoriza. Ejecuta /cuenta con un WLID fresco.' };
    if (/timeout|timed out/.test(blob)) return { reason: 'timeout', hint: 'La operación tardó demasiado. Reintenta.' };
    if (/no_cta|suscrib|no se encontr/.test(blob)) {
      return { reason: 'no_cta', hint: 'No apareció el botón Suscribirse en BuyNow. Mirá la ventana Chrome del bot.' };
    }
    return { reason: 'unknown', hint: 'Revisa el archivo logs/cord2-*.log para ver la respuesta completa.' };
  }

  async getCartPaymentMethodDescriptions(cartId: string, token: string, opts?: { chargeThreshold?: number }): Promise<{ sessionId: string; allowedPaymentMethods: string[] }> {
    const wlid = this.resolveWlid(token);
    const headers = this.msHeaders(wlid);

    let sessionId = '';
    try {
      const cartRes = await this.browserFetch(
        'loadExistingCart(pm)',
        'https://buynow.production.store-web.dynamics.com/v1.0/cart/loadExistingCart?products=true&ratings=false&appId=BuyNow',
        { method: 'PUT', headers, body: { cartId, locale: 'es-AR', market: 'AR', catalogClientType: '', clientContext: { client: 'XboxCom', deviceFamily: 'Web' } } }
      );
      try { sessionId = JSON.parse(cartRes.text).sessionId || ''; } catch { /* ignore */ }
    } catch { /* opcional */ }

    const sessionData = JSON.stringify({
      piid: '', language: 'es-AR', partner: 'webblends', piCid: '', amount: opts?.chargeThreshold || 683,
      currency: 'ARS', country: 'AR', hasPreOrder: 'false', challengeScenario: 'RecurringTransaction',
      challengeWindowSize: '03', purchaseOrderId: cartId,
    });
    const piRes = await this.browserFetch(
      'PaymentSessionDescriptions',
      `https://paymentinstruments.mp.microsoft.com/v6.0/users/me/PaymentSessionDescriptions?operation=Add&paymentSessionData=${encodeURIComponent(sessionData)}`,
      { method: 'GET', headers: { accept: 'application/json', authorization: `WLID1.0=t=${wlid}` } }
    );
    if (piRes.status < 200 || piRes.status >= 300) {
      throw new Error(`getCartPaymentMethodDescriptions falló con ${piRes.status}: ${piRes.text.slice(0, 300)}`);
    }
    try { sessionId = JSON.parse(piRes.text).sessionId || sessionId; } catch { /* ignore */ }

    return { sessionId, allowedPaymentMethods: ['credit_card', 'online_bank_transfer', 'ewallet', 'buy_now_pay_later', 'real_time_payments'] };
  }

  /* ==================== Catálogo (HTTP directo) ==================== */

  async listOffers(productId: string, market: string): Promise<StoreOffer[]> {
    const parts = market.split('-');
    const region = (parts[1] ?? parts[0] ?? market).toUpperCase();
    const language = parts[1] ? `${parts[0].toLowerCase()}-${region}` : market;
    const { data } = await axios.get(`https://displaycatalog.mp.microsoft.com/v7.0/products/${encodeURIComponent(productId)}`, {
      timeout: 20000, params: { market: region, languages: language }, headers: { Accept: 'application/json' },
    });
    const blocks = data?.Product?.DisplaySkuAvailabilities ?? [];
    const offers: StoreOffer[] = [];
    for (const block of blocks) {
      const sku = block?.Sku ?? {};
      const recurrence = sku?.RecurrencePolicy ?? sku?.Properties?.RecurrencePolicy;
      const duration = recurrence?.Duration;
      if (!duration || duration.UnitType !== 'Month') continue;
      const title = sku?.LocalizedProperties?.[0]?.SkuTitle ?? sku.SkuId ?? 'Pase';
      const purchase = (block.Availabilities ?? []).find((a: { Actions?: string[] }) => (a.Actions ?? []).includes('Purchase'));
      const price = purchase?.OrderManagementData?.Price;
      offers.push({ productId, skuId: String(sku.SkuId), availabilityId: purchase?.AvailabilityId, title, months: Number(duration.Units), recurring: recurrence?.IsRecurring === true, purchasable: !!purchase, price: typeof price?.ListPrice === 'number' ? price.ListPrice : undefined, currency: price?.CurrencyCode });
    }
    return offers.sort((a, b) => a.months - b.months);
  }

  /* ==================== Carrito (Playwright + navegador real) ==================== */

  private goodArAddress() {
    return {
      address_line1: 'Av. Corrientes 1234',
      city: 'Ciudad Autonoma de Buenos Aires',
      country: 'AR',
      postal_code: '1043',
      region: 'C',
    };
  }

  private buyNowFields(
    wlid: string,
    product: CartProduct,
    payOpts?: PayOpts
  ): Record<string, string> {
    const market = getMsMarket();
    const locale = getMsLocale();
    /* data mínimo: soldTo/billTo extra rompieron el bootstrap (title=error). */
    const dataObj: Record<string, unknown> = { usePurchaseSdk: true };
    if (payOpts?.paymentInstrumentId) {
      dataObj.paymentInstrumentId = payOpts.paymentInstrumentId;
      dataObj.primaryPaymentInstrumentId = payOpts.paymentInstrumentId;
    }
    const fields: Record<string, string> = {
      data: JSON.stringify(dataObj),
      market,
      cV: payOpts?.cvv || payOpts?.cve || '',
      locale,
      xToken: `WLID1.0=t=${wlid}`,
      pageFormat: 'full',
      products: JSON.stringify([product]),
      campaignId: 'xboxcomct',
      callerApplicationId: 'XboxCom',
      clientType: 'XboxCom',
      layout: 'Modal',
      theme: 'light',
      sdkVersion: '6.4.9',
      urlRef: getStoreCartUrl(),
    };
    if (payOpts?.paymentInstrumentId) {
      fields.paymentInstrumentId = payOpts.paymentInstrumentId;
      fields.primaryPaymentInstrumentId = payOpts.paymentInstrumentId;
    }
    return fields;
  }

  /**
   * Lee profiles.culture. El bot sigue en AR; si el perfil no es es-AR avisamos
   * (ActiveMarketMismatch típico con culture es-MX).
   */
  async alignMarketFromProfile(token?: string): Promise<string> {
    const headers = this.authHeaders(token);
    const { data } = await this.accountHttp.get<{ culture?: string; default_address_id?: string }>(
      '/profiles',
      { headers }
    );
    const culture = data?.culture || 'es-AR';
    setMsMarketFromCulture(culture);
    if (!/^es-AR$/i.test(culture)) {
      console.warn(
        `[cord2] Cuenta culture=${culture} vs Store AR → riesgo ActiveMarketMismatch. ` +
          'Seguimos en AR; si PUR, hace falta país Argentina en el perfil.'
      );
    }
    return culture;
  }

  /** Obtiene cartId del HTML de BuyNow: primero fetch POST; si no, envío real de formulario + DOM. */
  private async bootstrapBuyNow(page: Page, wlid: string, product: CartProduct) {
    const action = getBuyNowAction();
    const fields = this.buyNowFields(wlid, product);

    /* Intento 1: POST por fetch/XHR (si el navegador lo permite). */
    try {
      const html = await page.evaluate(async ({ action, fields }) => {
        const body = new URLSearchParams(fields).toString();
        const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html,application/xhtml+xml' };
        try {
          const nf = ((window as any).__cord2NativeFetch as typeof fetch | undefined) || window.fetch.bind(window);
          const r = await nf(action, { method: 'POST', headers, body, credentials: 'include' });
          return await r.text();
        } catch {
          return await new Promise<string>((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open('POST', action, true);
            xhr.setRequestHeader('Content-Type', headers['Content-Type']);
            xhr.withCredentials = true;
            xhr.onload = () => resolve(xhr.responseText || '');
            xhr.onerror = () => reject(new Error('xhr network error'));
            xhr.send(body);
          });
        }
      }, { action, fields });
      const parsed = this.parseBootstrap(html);
      logTrace('bootstrap', 'fetch-result', { ...parsed, snippet: html.replace(/\s+/g, ' ').slice(0, 500) });
      console.log(`[cord2] Bootstrap buynow (fetch): len=${parsed.len} cartId=${parsed.cartId}`);
      if (parsed.cartId) return parsed;
    } catch (err) {
      console.warn(`[cord2] Bootstrap por fetch falló (${err instanceof Error ? err.message : err}); uso formulario real`);
    }

    /* Intento 2: formulario real con navegación (la SPA arma el carrito en el DOM). */
    await page.evaluate(({ action, fields }) => {
      const form = document.createElement('form');
      form.method = 'POST';
      form.action = action;
      form.acceptCharset = 'UTF-8';
      form.style.display = 'none';
      for (const [name, value] of Object.entries(fields)) {
        const input = document.createElement('input');
        input.type = 'hidden';
        input.name = name;
        input.value = value;
        form.appendChild(input);
      }
      document.body.appendChild(form);
      form.submit();
    }, { action, fields });

    try { await page.waitForURL(/store\/buynow|buynowui/i, { timeout: 45000 }); } catch { /* sigue */ }

    let last = this.parseBootstrap('');
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1000));
      let html = '';
      try { html = await page.content(); } catch { continue; }
      last = this.parseBootstrap(html);
      if (last.cartId) break;
    }
    logTrace('bootstrap', 'form-result', { ...last, url: page.url() });
    console.log(`[cord2] Bootstrap buynow (form): url=${page.url().slice(0, 90)} len=${last.len} cartId=${last.cartId}`);
    return last;
  }

  async createCart(token?: string, offer?: StoreOffer): Promise<CartState> {
    const wlid = this.resolveWlid(token);
    try {
      await this.alignMarketFromProfile(token);
    } catch (err) {
      console.warn(
        `[cord2] No pude leer profiles.culture: ${err instanceof Error ? err.message : err}`
      );
    }
    const product = {
      productId: offer?.productId || this.skuId,
      skuId: offer?.skuId || '0005',
      availabilityId: offer?.availabilityId || this.availabilityId,
    };

    await this.warmUp();
    const page = await this.ensureMsOrigin();

    const bootstrap = await this.bootstrapBuyNow(page, wlid, product);
    if (!bootstrap.cartId) {
      throw new Error(`No se pudo crear el carrito en buynow (title="${bootstrap.title}", len=${bootstrap.len}). Revisa que el WLID de /cuenta sea válido y no haya expirado.`);
    }

    /* El bootstrap ya creó el carrito; loadExistingCart solo enriquece. Si la red a Dynamics
       falla (extensión, Akamai, CORS), devolvemos el cartId igual para poder seguir con /pagar. */
    let cartRes: { status: number; text: string; via: string } | null = null;
    let loadNote: string | undefined;
    try {
      cartRes = await this.browserFetch(
        'loadExistingCart',
        'https://buynow.production.store-web.dynamics.com/v1.0/cart/loadExistingCart?products=true&ratings=false&appId=BuyNow',
        {
          method: 'PUT',
          headers: this.msHeaders(wlid, {
            ...(bootstrap.alternativeMuid ? { 'x-authorization-muid': bootstrap.alternativeMuid } : {}),
            ...(bootstrap.vectorId ? { 'x-ms-vector-id': bootstrap.vectorId } : {}),
            ...(bootstrap.cvServerStart ? { 'ms-cv': bootstrap.cvServerStart } : {}),
          }),
          body: {
            cartId: bootstrap.cartId, locale: getMsLocale(), market: getMsMarket(), catalogClientType: '',
            clientContext: { client: 'XboxCom', deviceFamily: 'Web' },
            itemsToAdd: { items: [{ ...product, quantity: 1 }] },
            flights: [], promoCodes: [], checkoutScenario: 'msa', riskSessionId: bootstrap.riskId || '', testScenarios: 'None', friendlyName: `cart-${getMsMarket()}`,
          },
        }
      );
      console.log(`[cord2] loadExistingCart: status=${cartRes.status} via=${cartRes.via}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      loadNote =
        'loadExistingCart no respondió (red/extensión). CartId del bootstrap; si /pagar falla, cerrá el Chrome del bot y reiniciá (sin extensiones).';
      console.warn(`[cord2] loadExistingCart red falló (${msg.slice(0, 200)}); sigo con cartId del bootstrap`);
    }

    let cart: { id?: string; market?: string; totalAmount?: { amount?: number; currencyCode?: string } } = {};
    if (cartRes && cartRes.status >= 200 && cartRes.status < 300) {
      try { cart = JSON.parse(cartRes.text).cart || {}; } catch { /* ignore */ }
    } else if (cartRes) {
      loadNote = `loadExistingCart HTTP ${cartRes.status}; sigo con cartId del bootstrap.`;
      console.warn(`[cord2] loadExistingCart ${cartRes.status}: ${cartRes.text.slice(0, 200)}; sigo con el cartId del bootstrap`);
    }

    const cartId = cart.id || bootstrap.cartId;
    this.cartProducts.set(cartId, product);
    this.lastUiPurchase = null;

    return {
      cartId,
      appId: 'BuyNow',
      market: cart.market ?? this.market,
      total: typeof cart.totalAmount?.amount === 'number' ? cart.totalAmount.amount : (offer?.price ?? 0),
      currency: cart.totalAmount?.currencyCode ?? offer?.currency ?? 'ARS',
      items: [],
      ms_cv: bootstrap.cvServerStart ?? undefined,
      eligibilityError: loadNote,
    };
  }

  async getCart(cartId: string, token?: string): Promise<CartState> {
    const wlid = this.resolveWlid(token);
    const res = await this.browserFetch(
      'getCart',
      'https://buynow.production.store-web.dynamics.com/v1.0/cart/loadExistingCart?products=true&ratings=false&appId=BuyNow',
      { method: 'PUT', headers: this.msHeaders(wlid), body: { cartId, locale: 'es-AR', market: 'AR', catalogClientType: '', clientContext: { client: 'XboxCom', deviceFamily: 'Web' } } }
    );
    if (res.status < 200 || res.status >= 300) throw new Error(`getCart falló con ${res.status}: ${res.text.slice(0, 300)}`);
    let cart: { id?: string; market?: string; totalAmount?: { amount?: number; currencyCode?: string } } = {};
    try { cart = JSON.parse(res.text).cart || {}; } catch { /* ignore */ }
    return { cartId: cart.id || cartId, appId: 'BuyNow', market: cart.market ?? this.market, total: typeof cart.totalAmount?.amount === 'number' ? cart.totalAmount.amount : 0, currency: cart.totalAmount?.currencyCode ?? 'ARS', items: [], ms_cv: undefined, eligibilityError: undefined };
  }

  /** Navega a BuyNow con form POST real (la SPA puede hablar con Dynamics; el fetch XHR no, sin _abck). */
  private async submitBuyNowForm(
    page: Page,
    wlid: string,
    product: CartProduct,
    payOpts?: PayOpts
  ): Promise<void> {
    const action = getBuyNowAction();
    const fields = this.buyNowFields(wlid, product, payOpts);
    console.log(
      `[cord2] BuyNow UI: POST form product=${product.productId}/${product.skuId} pi=${payOpts?.paymentInstrumentId ? 'sí' : 'no'}`
    );
    await page.evaluate(({ action, fields }) => {
      const form = document.createElement('form');
      form.method = 'POST';
      form.action = action;
      form.acceptCharset = 'UTF-8';
      form.style.display = 'none';
      for (const [name, value] of Object.entries(fields)) {
        const input = document.createElement('input');
        input.type = 'hidden';
        input.name = name;
        input.value = value;
        form.appendChild(input);
      }
      document.body.appendChild(form);
      form.submit();
    }, { action, fields });
    try {
      await page.waitForURL(/store\/buynow|buynowui|purchase/i, { timeout: 45000 });
    } catch {
      /* sigue; a veces la SPA no cambia el path de inmediato */
    }
  }

  /** Clic rápido en Suscribirse / Place order (page + frames + shadow DOM). */
  private async clickSuscribirseFast(page: Page): Promise<boolean> {
    const clicked = await page.evaluate(() => {
      /* Exacto sobre el label del botón; evita «suscripción» en legales. */
      const re = /^(suscribirse|subscribe|place order|confirmar compra|pagar ahora|buy now)$/i;
      const tryClick = (root: Document | ShadowRoot): boolean => {
        const nodes = Array.from(root.querySelectorAll('button, [role="button"], input[type="submit"]'));
        for (const el of nodes) {
          const text = `${(el as HTMLElement).innerText || ''} ${(el as HTMLInputElement).value || ''} ${el.getAttribute('aria-label') || ''}`.trim();
          if (!re.test(text)) continue;
          try {
            (el as HTMLElement).click();
            return true;
          } catch {
            /* ignore */
          }
        }
        for (const el of Array.from(root.querySelectorAll('*'))) {
          const sr = (el as HTMLElement).shadowRoot;
          if (sr && tryClick(sr)) return true;
        }
        return false;
      };
      if (tryClick(document)) return true;
      for (let i = 0; i < window.frames.length; i++) {
        try {
          const doc = window.frames[i].document;
          if (doc && tryClick(doc)) return true;
        } catch {
          /* cross-origin */
        }
      }
      return false;
    });
    if (clicked) {
      console.log('[cord2] Clic Suscribirse OK');
      return true;
    }
    /* Fallback Playwright: nombre exacto del botón (evita «suscripción» en legales). */
    const exactNames = [/^\s*Suscribirse\s*$/i, /^\s*Subscribe\s*$/i, /^\s*Place order\s*$/i, /^\s*Confirmar compra\s*$/i, /^\s*Pagar ahora\s*$/i, /^\s*Buy now\s*$/i];
    for (const name of exactNames) {
      try {
        const loc = page.getByRole('button', { name, exact: true });
        if ((await loc.count()) > 0) {
          await loc.first().click({ timeout: 3000 });
          console.log('[cord2] Clic Suscribirse OK (locator)');
          return true;
        }
      } catch {
        /* try next */
      }
    }
    try {
      const primary = page.locator('button.primary--').filter({ hasText: /^(Suscribirse|Subscribe|Place order|Confirmar compra|Pagar ahora|Buy now)$/i });
      if ((await primary.count()) > 0) {
        await primary.first().click({ timeout: 3000 });
        console.log('[cord2] Clic Suscribirse OK (primary)');
        return true;
      }
    } catch {
      /* ignore */
    }
    for (const frame of page.frames()) {
      for (const name of exactNames) {
        try {
          const btn = frame.getByRole('button', { name, exact: true });
          if ((await btn.count()) > 0) {
            await btn.first().click({ timeout: 3000 });
            console.log('[cord2] Clic Suscribirse OK (frame)');
            return true;
          }
        } catch {
          /* ignore */
        }
      }
    }
    return false;
  }

  /**
   * BuyNow AR a menudo pide «Confirma la dirección de facturación» antes de Suscribirse.
   * Elige una dirección real en Argentina (evita basura tipo ragwegaweg).
   */
  private async confirmBillingAddressOnBuyNow(page: Page): Promise<boolean> {
    const url = page.url();
    const body = await page.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' '));
    const needsConfirm = /confirma la direcci[oó]n de facturaci[oó]n|confirm.*(billing )?address/i.test(body);
    const onSelect = /select-billing-address/i.test(url) || /ind[ií]canos qu[eé] direcci[oó]n|which address/i.test(body);

    if (needsConfirm && !onSelect) {
      const clicked = await page.evaluate(() => {
        const re = /confirma la direcci[oó]n|confirm.*(billing )?address|siguiente|next/i;
        for (const el of Array.from(document.querySelectorAll('button, [role="button"], a'))) {
          const t = `${(el as HTMLElement).innerText || ''}`.replace(/\s+/g, ' ').trim();
          if (!re.test(t)) continue;
          if (/cancelar|cancel|atr[aá]s|back/i.test(t)) continue;
          (el as HTMLElement).click();
          return t.slice(0, 80);
        }
        return null;
      });
      console.log('[cord2] billing confirm click:', clicked);
      await new Promise((r) => setTimeout(r, 3500));
    }

    const url2 = page.url();
    const body2 = await page.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' '));
    if (!/select-billing-address/i.test(url2) && !/ind[ií]canos qu[eé] direcci[oó]n|elegir/i.test(body2)) {
      return false;
    }

    const picked = await page.evaluate(() => {
      const bad = /ragweg|ahaweg|test|asdf|xxx|fake/i;
      const good = /buenos aires|santa fe|corrientes|c\s?1\d{3}|\bAR\b|argentina|caba|ciudad autonoma/i;
      const nodes = Array.from(document.querySelectorAll('button, [role="button"], [role="option"]'));
      const score = (t: string): number => {
        if (t.length < 12 || t.length > 400) return -1;
        if (/agregar una nueva|add a new|atr[aá]s|back/i.test(t)) return -1;
        if (bad.test(t)) return 0;
        if (good.test(t)) return 2;
        if (/\bAR\b/.test(t)) return 1;
        return -1;
      };
      let best: { el: HTMLElement; s: number; t: string } | null = null;
      for (const el of nodes) {
        const t = `${(el as HTMLElement).innerText || ''}`.replace(/\s+/g, ' ').trim();
        const s = score(t);
        if (s < 0) continue;
        if (!best || s > best.s) best = { el: el as HTMLElement, s, t };
      }
      if (!best) return null;
      best.el.click();
      return best.t.slice(0, 100);
    });
    console.log('[cord2] billing address elegida:', picked);
    if (!picked) return false;
    await new Promise((r) => setTimeout(r, 4500));
    return true;
  }

  /**
   * Si BuyNow pide método de pago, elige tarjeta existente (****8941 / MasterCard) en mercado AR.
   */
  private async ensurePaymentMethodOnBuyNow(
    page: Page,
    payOpts?: PayOpts,
    cvv?: string
  ): Promise<void> {
    const snap = await page.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' '));
    if (!/agrega un m[eé]todo de pago|add a payment method|elige.*m[eé]todo|select.*payment|elegir una forma de pago/i.test(snap)) {
      return;
    }
    console.log('[cord2] BuyNow pide método de pago → abro selector');
    const opened = await page.evaluate(() => {
      const re = /agrega un m[eé]todo|add a payment|m[eé]todo de pago|payment method|cambiar/i;
      for (const el of Array.from(document.querySelectorAll('button, a, [role="button"]'))) {
        const t = `${(el as HTMLElement).innerText || ''} ${el.getAttribute('aria-label') || ''}`;
        if (re.test(t)) {
          (el as HTMLElement).click();
          return t.slice(0, 60);
        }
      }
      return null;
    });
    console.log('[cord2] click pago:', opened);
    await new Promise((r) => setTimeout(r, 4000));
    console.log('[cord2] payment url', page.url());

    /* En select-payment-method-to-add: entrar a «Tarjeta de crédito o de débito». */
    const family = await page.evaluate(() => {
      const re = /cr[eé]dito|d[eé]bito|credit|debit|tarjeta/i;
      const nodes = Array.from(document.querySelectorAll('button, a, [role="button"], [role="option"], li, div'));
      for (const el of nodes) {
        const t = `${(el as HTMLElement).innerText || ''} ${el.getAttribute('aria-label') || ''}`.trim();
        if (t.length < 6 || t.length > 120) continue;
        if (!re.test(t)) continue;
        if (/ewallet|paypal|canjear|redeem|elegir una forma/i.test(t) && !/cr[eé]dito|tarjeta/i.test(t)) continue;
        try {
          (el as HTMLElement).click();
          return t.slice(0, 80);
        } catch {
          /* ignore */
        }
      }
      return null;
    });
    console.log('[cord2] familia pago:', family);
    await new Promise((r) => setTimeout(r, 5000));
    console.log('[cord2] after family url', page.url());
    console.log(
      '[cord2] after family ui',
      await page.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 400))
    );

    const last4 = '8941';
    const selected = await page.evaluate((four) => {
      const re = new RegExp(`${four}|mastercard|visa|\\*\\*\\*|lucia`, 'i');
      const walk = (root: Document | ShadowRoot): string | null => {
        for (const el of Array.from(
          root.querySelectorAll('button, a, [role="button"], [role="option"], label, div, span')
        )) {
          const t = `${(el as HTMLElement).innerText || ''} ${el.getAttribute('aria-label') || ''}`.trim();
          if (t.length < 4 || t.length > 160) continue;
          if (!re.test(t)) continue;
          try {
            (el as HTMLElement).click();
            return t.slice(0, 80);
          } catch {
            /* ignore */
          }
        }
        for (const n of Array.from(root.querySelectorAll('*'))) {
          const sr = (n as HTMLElement).shadowRoot;
          if (sr) {
            const hit = walk(sr);
            if (hit) return hit;
          }
        }
        return null;
      };
      return walk(document);
    }, last4);
    console.log('[cord2] tarjeta elegida:', selected);

    if (cvv) await this.fillCvvOnBuyNow(page, cvv);

    await page.evaluate(() => {
      const re = /guardar|save|usar|use|continuar|continue|listo|done|siguiente|next|enviar|submit/i;
      for (const el of Array.from(document.querySelectorAll('button, [role="button"]'))) {
        const t = `${(el as HTMLElement).innerText || ''}`;
        if (re.test(t)) {
          (el as HTMLElement).click();
          return;
        }
      }
    });
    await new Promise((r) => setTimeout(r, 4000));
    void payOpts;
  }

  private async fillCvvOnBuyNow(page: Page, cvv: string): Promise<void> {
    if (!/^\d{3,4}$/.test(cvv)) return;
    const filled = await page.evaluate((code) => {
      const sels = [
        'input[autocomplete="cc-csc"]',
        'input[name*="cvv" i]',
        'input[name*="cvc" i]',
        'input[id*="cvv" i]',
        'input[aria-label*="seguridad" i]',
        'input[aria-label*="security" i]',
        'input[placeholder*="CVV" i]',
        'input[placeholder*="CSC" i]',
        'input[type="password"]',
      ];
      const fillIn = (root: Document | ShadowRoot): boolean => {
        for (const sel of sels) {
          let el: Element | null = null;
          try {
            el = root.querySelector(sel);
          } catch {
            continue;
          }
          if (!el || !(el instanceof HTMLInputElement)) continue;
          el.focus();
          el.value = code;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        }
        for (const node of Array.from(root.querySelectorAll('*'))) {
          const sr = (node as HTMLElement).shadowRoot;
          if (sr && fillIn(sr)) return true;
        }
        return false;
      };
      return fillIn(document);
    }, cvv);
    if (filled) {
      console.log('[cord2] CVV cargado en BuyNow');
      return;
    }
    try {
      const loc = page.locator('input[autocomplete="cc-csc"], input[type="password"]').first();
      if ((await loc.count()) > 0) {
        await loc.fill(cvv, { timeout: 2000 });
        console.log('[cord2] CVV cargado en BuyNow (locator)');
      }
    } catch {
      console.warn('[cord2] No encontré campo CVV en BuyNow; la SPA puede no pedirlo aún');
    }
  }

  private isDynamicsPayResponse(res: PwResponse): boolean {
    const u = res.url();
    return /store-web\.dynamics\.com/i.test(u) && /preparecheckout|(?:\/|\?)cart\/purchase|\/purchase\?/i.test(u);
  }

  /**
   * HTTP 200 en /purchase NO alcanza: a veces devuelve JSON chico con error
   * (p. ej. len≈164) y el bot marcaba éxito falso sin Crew nuevo.
   */
  private interpretPayBody(
    label: string,
    status: number,
    text: string
  ): CheckoutResult {
    const requiresCVE = /cve|challenge|two.?factor|verific|security.?code/i.test(text);
    const snippet = text.replace(/\s+/g, ' ').slice(0, 400);
    console.log(`[cord2] ${label} body status=${status} len=${text.length} snippet=${snippet.slice(0, 220)}`);

    if (status < 200 || status >= 300) {
      const { reason, hint } = this.classifyFailure(status, text, `HTTP ${status}`);
      return { ok: false, error: `HTTP ${status}`, detail: snippet, requiresCVE, reason, hint };
    }

    let detail: unknown = snippet;
    try {
      detail = JSON.parse(text);
    } catch {
      /* texto plano */
    }

    const blob = typeof detail === 'string' ? detail : JSON.stringify(detail);
    const lower = blob.toLowerCase();

    const errCode =
      (detail && typeof detail === 'object' && !Array.isArray(detail)
        ? String(
            (detail as { code?: string; errorCode?: string; innererror?: { code?: string } }).code ||
              (detail as { errorCode?: string }).errorCode ||
              (detail as { innererror?: { code?: string } }).innererror?.code ||
              ''
          )
        : '') || '';

    const cart =
      detail && typeof detail === 'object' && !Array.isArray(detail)
        ? (detail as { cart?: { orderState?: string; readyToPurchase?: boolean; id?: string } }).cart
        : undefined;
    const orderState = `${cart?.orderState || ''}`;
    const hasOrderId = /"orderId"\s*:/i.test(blob);
    const purchased =
      /purchased|completed|charged|fulfilled|success/i.test(orderState) ||
      (hasOrderId && !/error|denied|declin|invalid|mismatch|failed/i.test(lower));

    const hasErrorSignal =
      !!errCode ||
      /"error"\s*:/i.test(blob) ||
      /activemarketmismatch|incorrectregion|invalidcart|cartnotfound|denied|declin|failed|cannot|unable/i.test(
        lower
      ) ||
      (Array.isArray((detail as { events?: { cart?: unknown[] } })?.events?.cart) &&
        ((detail as { events: { cart: unknown[] } }).events.cart?.length ?? 0) > 0);

    if (hasErrorSignal && !purchased) {
      const { reason, hint } = this.classifyFailure(status, blob, errCode || 'purchase body error');
      return {
        ok: false,
        error: errCode || 'purchase_rejected',
        detail: snippet,
        requiresCVE,
        reason,
        hint:
          hint ||
          'Dynamics respondió 200 pero el JSON indica error (no hay Crew nuevo). Revisá región/tarjeta/CVV en Chrome.',
      };
    }

    /* Cuerpo muy chico sin señales de orden → sospechoso (el falso éxito era ~164 bytes). */
    if (!purchased && text.length < 280 && !hasOrderId) {
      return {
        ok: false,
        error: 'purchase_body_too_small',
        detail: snippet,
        requiresCVE,
        reason: 'ui_error',
        hint:
          'La API purchase respondió 200 con un cuerpo mínimo (sin orderId). No se activó el Crew. Reintentá /pagar y mirá la ventana BuyNow.',
      };
    }

    if (!purchased && /editing|error|pending/i.test(orderState)) {
      return {
        ok: false,
        error: `orderState=${orderState}`,
        detail: snippet,
        requiresCVE,
        reason: 'ui_error',
        hint: `El carrito quedó en estado ${orderState}, no comprado. Revisá BuyNow en Chrome.`,
      };
    }

    return { ok: true, detail, requiresCVE, ms_cv: undefined };
  }

  /**
   * Pago real: abre BuyNow (form), completa CVV, clic Suscribirse, captura PrepareCheckout/purchase
   * de la red de la SPA. El XHR manual a Dynamics falla con Akamai 423 sin _abck.
   */
  private async checkoutViaBuyNowUi(
    cartId: string,
    token: string | undefined,
    payOpts?: PayOpts
  ): Promise<{ prepare?: CheckoutResult; purchase?: CheckoutResult; pageError?: string }> {
    const wlid = this.resolveWlid(token);
    const product =
      this.cartProducts.get(cartId) ||
      ({
        productId: this.skuId,
        skuId: '0005',
        availabilityId: this.availabilityId,
      } satisfies CartProduct);

    await this.warmUp();
    let page = await this.ensureMsOrigin();
    /* Forzar cookies de mercado AR aunque el perfil diga es-MX. */
    try {
      const ctx = page.context();
      await ctx.addCookies([
        { name: 'market', value: 'AR', domain: '.microsoft.com', path: '/' },
        { name: 'display-culture', value: 'es-AR', domain: '.microsoft.com', path: '/' },
        { name: 'market', value: 'AR', domain: 'www.microsoft.com', path: '/' },
        { name: 'display-culture', value: 'es-AR', domain: 'www.microsoft.com', path: '/' },
      ]);
      await page.evaluate(() => {
        document.cookie = 'market=AR; path=/; domain=.microsoft.com';
        document.cookie = 'display-culture=es-AR; path=/; domain=.microsoft.com';
      });
    } catch (err) {
      console.warn('[cord2] cookies AR:', err instanceof Error ? err.message : err);
    }
    /* Sin PI en el form: con paymentInstrumentId a veces no aparece Suscribirse. */
    await this.submitBuyNowForm(page, wlid, product, {
      cvv: payOpts?.cvv,
      cve: payOpts?.cve,
    });

    /* Esperar CTA; avanzar confirmación de dirección AR si aparece. */
    let pageError = '';
    const deadline = Date.now() + 45000;
    let ready = false;
    const cvv = payOpts?.cvv || payOpts?.cve || '';
    while (Date.now() < deadline) {
      const advanced = await this.confirmBillingAddressOnBuyNow(page);
      if (advanced) {
        console.log('[cord2] BuyNow: dirección de facturación AR confirmada');
      }
      await this.ensurePaymentMethodOnBuyNow(page, payOpts, cvv);

      const snap = await page.evaluate(() => {
        const text = (document.body?.innerText || '').replace(/\s+/g, ' ');
        /* No usar /suscrib/ suelto: matchea «suscripción» en los términos legales. */
        const ctaRe = /^(suscribirse|subscribe|place order|confirmar compra|pagar ahora|buy now)$/i;
        let hasCta = false;
        let ctaEnabled = false;
        for (const el of Array.from(document.querySelectorAll('button, [role="button"], input[type="submit"]'))) {
          const t = `${(el as HTMLElement).innerText || (el as HTMLInputElement).value || ''}`.trim();
          if (!ctaRe.test(t)) continue;
          hasCta = true;
          const btn = el as HTMLButtonElement;
          ctaEnabled = !btn.disabled && btn.getAttribute('aria-disabled') !== 'true' && !/disabled/i.test(btn.className || '');
          break;
        }
        const needsBilling = /confirma la direcci[oó]n de facturaci[oó]n|ind[ií]canos qu[eé] direcci[oó]n/i.test(text);
        const err =
          /hubo un problema|inténtalo de nuevo|incorrect region|app-missingprerequisites|sign in|inicia sesión|activemarket/i.test(
            text
          );
        return { hasCta, ctaEnabled, needsBilling, err, text: text.slice(0, 240), url: location.href };
      });
      console.log(
        `[cord2] BuyNow wait: cta=${snap.hasCta} en=${snap.ctaEnabled} bill=${snap.needsBilling} err=${snap.err} url=${snap.url.slice(0, 80)} ui=${snap.text.slice(0, 100)}`
      );
      if (snap.hasCta) {
        await this.fillCvvOnBuyNow(page, cvv);
        if (snap.ctaEnabled) {
          ready = true;
          break;
        }
        /* CTA visible pero disabled: a veces habilita tras CVV / breve espera. */
        await new Promise((r) => setTimeout(r, 1200));
        const enabledNow = await page.evaluate(() => {
          const ctaRe = /^(suscribirse|subscribe|place order|confirmar compra|pagar ahora|buy now)$/i;
          for (const el of Array.from(document.querySelectorAll('button'))) {
            const t = `${(el as HTMLElement).innerText || ''}`.trim();
            if (!ctaRe.test(t)) continue;
            const btn = el as HTMLButtonElement;
            return !btn.disabled && btn.getAttribute('aria-disabled') !== 'true' && !/disabled/i.test(btn.className || '');
          }
          return false;
        });
        if (enabledNow) {
          ready = true;
          break;
        }
        /* Seguir esperando un poco más con CTA disabled; no marcar ready aún. */
      }
      if (snap.err && !snap.hasCta && !snap.needsBilling) {
        pageError = snap.text;
      }
      await new Promise((r) => setTimeout(r, 800));
    }

    if (!ready && pageError) {
      console.warn(`[cord2] BuyNow UI error: ${pageError.slice(0, 160)}`);
      const { reason, hint } = this.classifyFailure(undefined, pageError, pageError);
      return {
        prepare: { ok: false, error: pageError.slice(0, 200), detail: pageError, reason, hint, requiresCVE: false },
      };
    }

    await this.fillCvvOnBuyNow(page, cvv);

    /* Si el CTA sigue disabled, intentar un clic igual (algunas builds solo miran el handler). */
    const stillDisabled = await page.evaluate(() => {
      const ctaRe = /^(suscribirse|subscribe|place order|confirmar compra|pagar ahora|buy now)$/i;
      for (const el of Array.from(document.querySelectorAll('button'))) {
        const t = `${(el as HTMLElement).innerText || ''}`.trim();
        if (!ctaRe.test(t)) continue;
        const btn = el as HTMLButtonElement;
        return btn.disabled || btn.getAttribute('aria-disabled') === 'true' || /disabled/i.test(btn.className || '');
      }
      return false;
    });
    if (stillDisabled) {
      console.warn('[cord2] Suscribirse sigue disabled; fuerzo enable+click');
      await page.evaluate(() => {
        const ctaRe = /^(suscribirse|subscribe|place order|confirmar compra|pagar ahora|buy now)$/i;
        for (const el of Array.from(document.querySelectorAll('button'))) {
          const t = `${(el as HTMLElement).innerText || ''}`.trim();
          if (!ctaRe.test(t)) continue;
          const btn = el as HTMLButtonElement;
          btn.disabled = false;
          btn.removeAttribute('disabled');
          btn.setAttribute('aria-disabled', 'false');
          btn.className = btn.className.replace(/disabled--\S+/g, '').trim();
        }
      });
    }

    const hits: Array<{ url: string; status: number; text: string }> = [];
    const onResponse = async (res: PwResponse) => {
      if (!this.isDynamicsPayResponse(res)) return;
      try {
        const text = await res.text();
        hits.push({ url: res.url(), status: res.status(), text });
        console.log(`[cord2] BuyNow red: ${res.status()} ${res.url().slice(0, 100)} len=${text.length}`);
      } catch {
        hits.push({ url: res.url(), status: res.status(), text: '' });
      }
    };
    page.on('response', onResponse);

    const waitHit = page
      .waitForResponse((r) => this.isDynamicsPayResponse(r), { timeout: 45000 })
      .catch(() => null);

    let clicked = await this.clickSuscribirseFast(page);
    for (let i = 0; !clicked && i < 10; i++) {
      await new Promise((r) => setTimeout(r, 500));
      clicked = await this.clickSuscribirseFast(page);
    }
    if (!clicked) {
      page.off('response', onResponse);
      return {
        prepare: {
          ok: false,
          error: 'no_cta Suscribirse',
          detail: 'No se encontró el botón Suscribirse',
          reason: 'no_cta',
          hint: 'No apareció el botón Suscribirse en BuyNow. Mirá la ventana Chrome del bot.',
          requiresCVE: false,
        },
      };
    }

    await waitHit;
    await new Promise((r) => setTimeout(r, 5000));
    page.off('response', onResponse);

    const uiText = await page.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 400));
    console.log(`[cord2] BuyNow UI post-clic: ${uiText.slice(0, 220)}`);

    const prepHit = hits.find((h) => /preparecheckout/i.test(h.url));
    const purchaseHit = [...hits].reverse().find((h) => /purchase/i.test(h.url) && !/preparecheckout/i.test(h.url));

    if (!prepHit && !purchaseHit) {
      console.warn(`[cord2] BuyNow: sin PrepareCheckout/purchase en red. UI: ${uiText}`);
      const { reason, hint } = this.classifyFailure(undefined, uiText, 'sin respuesta dynamics');
      const regionUi = /activemarketmismatch|región|region|mercado|market/i.test(uiText);
      return {
        prepare: {
          ok: false,
          error: 'BuyNow no disparó PrepareCheckout/purchase',
          detail: uiText,
          reason: regionUi ? 'region' : reason === 'akamai_423' ? 'ui_error' : reason,
          hint:
            regionUi
              ? 'BuyNow muestra error de región/mercado. La cuenta necesita dirección de facturación AR válida (no inventada) y mercado es-AR.'
              : hint ||
                'La SPA no llamó a Dynamics tras Suscribirse. Revisá la ventana Chrome (login, región, error).',
          requiresCVE: false,
        },
      };
    }

    const prepare = prepHit ? this.interpretPayBody('PrepareCheckout', prepHit.status, prepHit.text) : undefined;
    const purchase = purchaseHit
      ? this.interpretPayBody('purchase', purchaseHit.status, purchaseHit.text)
      : undefined;

    /* Confirmación visual: si la API parece OK pero la UI sigue en error, no mentir. */
    if (purchase?.ok && /hubo un problema|inténtalo de nuevo|error|mismatch|declin/i.test(uiText) &&
      !/gracias|thank you|pedido confirmado|order confirmed|ya sos|you're all set|listo/i.test(uiText)) {
      purchase.ok = false;
      purchase.error = 'ui_still_error_after_purchase';
      purchase.reason = 'ui_error';
      purchase.hint =
        'Dynamics devolvió 200 pero BuyNow sigue mostrando error. No hay Crew nuevo. Revisá la ventana Chrome.';
      purchase.detail = uiText;
    }

    return { prepare: prepare || purchase, purchase };
  }

  async prepareCheckout(cartId: string, token?: string, payOpts?: PayOpts): Promise<CheckoutResult> {
    console.log(`[cord2] prepareCheckout vía BuyNow UI (cart=${cartId})`);
    try {
      try {
        await this.alignMarketFromProfile(token);
      } catch (err) {
        console.warn(`[cord2] alignMarket en pagar: ${err instanceof Error ? err.message : err}`);
      }
      const { prepare, purchase } = await this.checkoutViaBuyNowUi(cartId, token, payOpts);
      if (purchase?.ok) {
        this.lastUiPurchase = { cartId, result: purchase };
      } else {
        this.lastUiPurchase = null;
      }
      if (prepare) return prepare;
      if (purchase) return purchase;
      return {
        ok: false,
        error: 'BuyNow UI sin resultado',
        reason: 'ui_error',
        hint: 'BuyNow no devolvió PrepareCheckout. Revisá la ventana Chrome del bot.',
        requiresCVE: false,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const { reason, hint } = this.classifyFailure(undefined, '', msg);
      return { ok: false, error: msg, detail: msg, reason, hint, requiresCVE: false };
    }
  }

  async purchase(cartId: string, token?: string, payOpts?: PayOpts): Promise<CheckoutResult> {
    if (this.lastUiPurchase?.cartId === cartId && this.lastUiPurchase.result.ok) {
      console.log('[cord2] purchase: reutilizo resultado del clic Suscribirse');
      const result = this.lastUiPurchase.result;
      this.lastUiPurchase = null;
      return result;
    }
    console.log(`[cord2] purchase vía BuyNow UI (cart=${cartId})`);
    try {
      const { purchase, prepare } = await this.checkoutViaBuyNowUi(cartId, token, payOpts);
      if (purchase) return purchase;
      if (prepare?.ok) {
        return {
          ok: false,
          error: 'PrepareCheckout OK pero sin purchase en red',
          detail: prepare.detail,
          reason: 'ui_error',
          hint: 'PrepareCheckout pasó; no se vio purchase. Reintentá /pagar.',
          requiresCVE: prepare.requiresCVE,
        };
      }
      return (
        prepare || {
          ok: false,
          error: 'BuyNow UI sin purchase',
          reason: 'ui_error',
          hint: 'No se capturó purchase. Revisá la ventana Chrome del bot.',
          requiresCVE: false,
        }
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const { reason, hint } = this.classifyFailure(undefined, '', msg);
      return { ok: false, error: msg, detail: msg, reason, hint, requiresCVE: false };
    }
  }

  async close() {
    if (this.context) { try { await this.context.close(); } catch {} this.context = null; }
    if (this.browser) { try { await this.browser.close(); } catch {} this.browser = null; }
    this.page = null;
    this.browserReady = false;
  }
}
