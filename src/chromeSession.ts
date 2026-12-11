/* Chrome real (chrome.exe) + CDP.
   - Perfil fijo en ~/.cord2/chrome-profile (persiste el login).
   - Opcional: CHROME_ATTACH=1 para engancharte a un Chrome que ya abriste con --remote-debugging-port.
   Cookie-Editor desde xbox.com NO alcanza: faltan cookies de login.live.com. */

import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { chromium, type Browser, type BrowserContext, type Cookie, type Page } from 'playwright';
import {
  getStoreCartUrl,
  getMsLocalePath,
  forceActiveStoreUrl,
  setMsMarketFromCulture,
} from './msMarket';

const CDP_PORT = Number(process.env.CHROME_CDP_PORT || 9222);
const CORD2_DIR = path.join(os.homedir(), '.cord2');
const PROFILE_DIR = process.env.CHROME_PROFILE_DIR || path.join(CORD2_DIR, 'chrome-profile');
const STORAGE_STATE_PATH =
  process.env.CHROME_STORAGE_STATE || path.join(CORD2_DIR, 'storage-state.json');

function loginUrl(): string {
  const env = process.env.MS_LOGIN_URL;
  if (env) {
    const forced = forceActiveStoreUrl(env);
    if (forced) {
      console.warn(`[cord2] MS_LOGIN_URL locale distinto → forzado a ${forced}`);
      return forced;
    }
  }
  return getStoreCartUrl();
}

export { getStoreCartUrl as STORE_CART_URL };

/** Referencia opcional a la ficha Xbox (no es el flujo principal del bot). */
export const XBOX_CREW_URL =
  process.env.XBOX_PRODUCT_URL ||
  'https://www.xbox.com/es-ar/games/store/fortnite-crew/cfq7ttc0l23l';

let browser: Browser | null = null;
let context: BrowserContext | null = null;
let page: Page | null = null;
let chromeProc: ChildProcess | null = null;
let launching: Promise<BrowserContext> | null = null;

export function getChromeProfileDir(): string {
  return PROFILE_DIR;
}

export function getCdpPort(): number {
  return CDP_PORT;
}

export function getStorageStatePath(): string {
  return STORAGE_STATE_PATH;
}

function findChromeExecutable(): string {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }
  const candidates = [
    path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  throw new Error(
    'No se encontró chrome.exe. Instalá Google Chrome o definí CHROME_PATH en .env'
  );
}

function cdpReachable(port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: '/json/version', timeout: timeoutMs },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      }
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForCdp(port: number, totalMs = 30000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < totalMs) {
    if (await cdpReachable(port)) return;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Chrome no abrió CDP en :${port} a tiempo`);
}

/** Guarda fetch/XHR nativos antes de que ClickTale / scripts de MS los envuelvan. */
async function installNativeFetchHook(ctx: BrowserContext): Promise<void> {
  await ctx.addInitScript(`(() => {
    try {
      if (!window.__cord2NativeFetch) window.__cord2NativeFetch = window.fetch.bind(window);
      if (!window.__cord2NativeXHR) window.__cord2NativeXHR = window.XMLHttpRequest;
    } catch (e) {}
  })()`);
}

/**
 * Anti IncorrectRegion / PUR ActiveMarketMismatch (como la extensión + updateCart).
 *
 * Flujo real (la SPA BuyNow lo dispara sola; el bot NO llama estas URLs):
 * 1) eligibilityCheck → bloqueamos (rules_block.json de la extensión)
 * 2) updateCart (buynow.production) → el servidor mete events.cart ActiveMarketMismatch;
 *    la UI luego pide errormessage…/PURActiveMarketMismatch (solo el texto).
 *    Abort puro de updateCart rompe el attach de la tarjeta; sanitizamos el JSON
 *    (sacamos events PUR) y devolvemos 200 para que la SPA siga.
 * 3) errorDescription PUR* → abort (banner).
 */
export async function installEligibilityBlock(ctx: BrowserContext): Promise<void> {
  type Route = import('playwright').Route;

  const abortEligibility = async (route: Route) => {
    const u = route.request().url();
    console.log(`[cord2] Bloqueado eligibilityCheck → ${u.slice(0, 160)}`);
    await route.abort('blockedbyclient');
  };

  const abortPurErrorMessage = async (route: Route) => {
    const u = route.request().url();
    console.log(`[cord2] Bloqueado errorDescription PUR → ${u.slice(0, 160)}`);
    await route.abort('blockedbyclient');
  };

  /** updateCart BuyNow: dejar pasar la red pero limpiar ActiveMarketMismatch. */
  const sanitizeBuyNowUpdateCart = async (route: Route) => {
    const u = route.request().url();
    try {
      const resp = await route.fetch();
      const raw = await resp.text();
      let body = raw;
      let stripped = 0;
      try {
        const data = JSON.parse(raw) as {
          events?: { cart?: Array<{ code?: string; data?: { reason?: string } }>; lineItems?: unknown[] };
          cart?: { readyToPurchase?: boolean; orderState?: string; isUpdateCartNeeded?: boolean };
        };
        const before = data.events?.cart?.length ?? 0;
        if (data.events?.cart?.length) {
          data.events.cart = data.events.cart.filter((ev) => {
            const reason = `${ev?.data?.reason || ''}`.toLowerCase();
            const code = `${ev?.code || ''}`.toUpperCase();
            const bad =
              reason.includes('activemarketmismatch') ||
              reason.includes('marketmismatch') ||
              code === 'PUR';
            if (bad) stripped += 1;
            return !bad;
          });
        }
        if (stripped > 0) {
          console.log(
            `[cord2] updateCart BuyNow PUR crudo: ${raw.slice(0, 1500)}`
          );
          try {
            const fs = require('fs') as typeof import('fs');
            const os = require('os') as typeof import('os');
            const p = `${os.tmpdir()}\\cord2-pur-updatecart.json`;
            fs.writeFileSync(p, raw, 'utf8');
            console.log(`[cord2] PUR crudo guardado en ${p}`);
          } catch {
            /* ignore */
          }
          /*
           * Sacamos PUR del JSON. Volvemos a marcar readyToPurchase para que la SPA
           * dispare /purchase (si no, se queda en Editing). interpretPayBody rechaza
           * respuestas PUR/cuerpo chico para no mentir éxito.
           */
          if (data.cart) {
            data.cart.readyToPurchase = true;
            data.cart.isUpdateCartNeeded = false;
            if (data.cart.orderState === 'Editing') data.cart.orderState = 'CheckingOut';
          }
          console.log(
            `[cord2] updateCart BuyNow: saqué ${stripped}/${before} PUR + readyToPurchase=true → ${u.slice(0, 100)}`
          );
          body = JSON.stringify(data);
        } else {
          console.log(`[cord2] updateCart BuyNow OK (sin PUR) → ${u.slice(0, 100)}`);
        }
      } catch {
        /* cuerpo no JSON: reenviar tal cual */
      }
      const headers = { ...resp.headers() };
      delete headers['content-encoding'];
      delete headers['content-length'];
      await route.fulfill({
        status: resp.status(),
        headers,
        contentType: headers['content-type'] || 'application/json',
        body,
      });
    } catch (err) {
      console.warn(
        `[cord2] updateCart BuyNow: fetch falló, abort → ${err instanceof Error ? err.message : err}`
      );
      await route.abort('failed');
    }
  };

  /* 1) eligibilityCheck — misma huella DNR de la extensión */
  await ctx.route('**/*web.dynamics.com*/**/Cart/eligibilityCheck*', abortEligibility);
  await ctx.route('**/v1.0/Cart/eligibilityCheck**', abortEligibility);
  await ctx.route('**/*eligibilityCheck*', abortEligibility);

  /* 2) updateCart en BuyNow (origen del PUR en el JSON) */
  await ctx.route('**/buynow.production.store-web.dynamics.com/**/updateCart*', sanitizeBuyNowUpdateCart);
  await ctx.route('**/buynow.production.store-web.dynamics.com/**/cart/updateCart*', sanitizeBuyNowUpdateCart);

  /* 3) texto localizado del error (secundario; la extensión lo marca así) */
  await ctx.route('**/errormessage.production.store-web.dynamics.com/**/PURActiveMarketMismatch*', abortPurErrorMessage);
  await ctx.route('**/Message/errorDescription/**/PUR*', abortPurErrorMessage);

  await ctx.addInitScript(`(() => {
    const badElig = (u) => /eligibilityCheck/i.test(String(u || ''));
    const badPurMsg = (u) => /PURActiveMarketMismatch|errorDescription\\/[^/]+\\/PUR/i.test(String(u || ''));
    const bad = (u) => badElig(u) || badPurMsg(u);
    try {
      const of = window.fetch.bind(window);
      window.fetch = function(input, init) {
        const u = typeof input === 'string' ? input : (input && input.url) || '';
        if (bad(u)) {
          console.warn('[cord2] fetch bloqueado región', String(u).slice(0, 120));
          return Promise.reject(new TypeError('Failed to fetch'));
        }
        return of(input, init);
      };
    } catch (e) {}
    try {
      const XO = window.XMLHttpRequest;
      function X() {
        const xhr = new XO();
        const open = xhr.open.bind(xhr);
        xhr.open = function(method, url) {
          try {
            if (bad(url)) {
              console.warn('[cord2] XHR bloqueado región', String(url).slice(0, 120));
              url = 'data:text/plain,blocked-region';
            }
          } catch (e) {}
          return open.apply(xhr, arguments);
        };
        return xhr;
      }
      X.prototype = XO.prototype;
      window.XMLHttpRequest = X;
    } catch (e) {}
  })()`);
}

/**
 * Reescribe Store al locale activo (alineado al perfil: es-AR, es-MX, …).
 */
export async function installEsArLocaleLock(ctx: BrowserContext): Promise<void> {
  await ctx.route('https://www.microsoft.com/**', async (route) => {
    const req = route.request();
    const raw = req.url();
    const forced = forceActiveStoreUrl(raw);
    if (!forced || forced === raw) {
      await route.continue();
      return;
    }
    if (req.resourceType() === 'document') {
      console.log(`[cord2] Locale lock: ${raw.slice(0, 90)} → /${getMsLocalePath()}/…`);
      await route.fulfill({
        status: 302,
        headers: { location: forced, 'cache-control': 'no-store' },
        body: '',
      });
      return;
    }
    await route.continue({ url: forced });
  });

  ctx.on('page', (p) => {
    p.on('framenavigated', (frame) => {
      if (frame !== p.mainFrame()) return;
      const forced = forceActiveStoreUrl(frame.url());
      if (!forced) return;
      console.log(`[cord2] Locale lock (nav): → ${forced}`);
      void p.goto(forced, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    });
  });
}

/** Alinea el locale lock al culture del perfil (es-MX, es-AR, …). */
export function alignStoreMarketToCulture(culture: string): void {
  setMsMarketFromCulture(culture);
}

/** Extensiones en el Chrome CDP: envuelven/bloquean fetch y rompen Dynamics. */
async function listExtensionIds(): Promise<string[]> {
  try {
    const list = await new Promise<string>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: CDP_PORT, path: '/json/list', timeout: 1500 }, (res) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => resolve(d));
      }).on('error', reject);
    });
    const ids = (JSON.parse(list) as Array<{ url?: string }>)
      .map((t) => t.url || '')
      .filter((u) => u.startsWith('chrome-extension://'))
      .map((u) => u.split('/')[2])
      .filter(Boolean);
    return [...new Set(ids)];
  } catch {
    return [];
  }
}

/** Mata el proceso que escucha el puerto CDP (Windows) para poder relanzar sin extensiones. */
async function killProcessOnCdpPort(): Promise<void> {
  const { execFile } = await import('child_process');
  const { promisify } = await import('util');
  const execFileAsync = promisify(execFile);

  let pid: number | null = null;
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `(Get-NetTCPConnection -LocalPort ${CDP_PORT} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty OwningProcess)`,
      ],
      { windowsHide: true, timeout: 8000 }
    );
    const n = Number(String(stdout).trim());
    if (Number.isFinite(n) && n > 0) pid = n;
  } catch {
    /* fallback abajo */
  }

  if (!pid) {
    try {
      const { stdout } = await execFileAsync('netstat', ['-ano'], { windowsHide: true, timeout: 8000 });
      for (const line of stdout.split(/\r?\n/)) {
        if (!line.includes(`:${CDP_PORT}`) || !/LISTENING/i.test(line)) continue;
        const parts = line.trim().split(/\s+/);
        const n = Number(parts[parts.length - 1]);
        if (Number.isFinite(n) && n > 0) {
          pid = n;
          break;
        }
      }
    } catch {
      /* ignore */
    }
  }

  if (!pid) {
    console.warn(`[cord2] No encontré PID en :${CDP_PORT}; cerrá Chrome a mano y reiniciá el bot.`);
    return;
  }

  console.warn(`[cord2] Cerrando Chrome con extensiones (pid=${pid}) para relanzar sin ellas…`);
  try {
    await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10000 });
  } catch (err) {
    console.warn(`[cord2] taskkill falló: ${err instanceof Error ? err.message : err}`);
  }

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (!(await cdpReachable(CDP_PORT, 400))) return;
    await new Promise((r) => setTimeout(r, 400));
  }
  console.warn(`[cord2] CDP :${CDP_PORT} sigue activo tras taskkill; cerrá Chrome a mano.`);
}

async function disconnectPlaywright(): Promise<void> {
  page = null;
  context = null;
  if (browser) {
    try {
      await browser.close();
    } catch {
      /* ignore */
    }
    browser = null;
  }
}

async function connectCdp(): Promise<BrowserContext> {
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`, {
    timeout: 15000,
  });
  const contexts = browser.contexts();
  context = contexts[0] ?? (await browser.newContext());
  await installNativeFetchHook(context);
  await installEsArLocaleLock(context);
  await installEligibilityBlock(context);
  const pages = context.pages();
  page = pages[0] ?? (await context.newPage());
  console.log(`[cord2] CDP conectado en :${CDP_PORT} · páginas=${context.pages().length}`);
  console.log(`[cord2] Locale Store fijado: ${getStoreCartUrl()}`);
  console.log(
    '[cord2] Regla activa: eligibilityCheck + updateCart BuyNow (saca PUR, sin forzar readyToPurchase) + errorDescription PUR'
  );
  return context;
}

function spawnBotChrome(): ChildProcess {
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const exe = findChromeExecutable();
  console.log(`[cord2] Lanzando chrome.exe`);
  console.log(`[cord2]   exe=${exe}`);
  console.log(`[cord2]   perfil=${PROFILE_DIR}`);
  console.log(`[cord2]   CDP=:${CDP_PORT}`);

  const proc = spawn(
    exe,
    [
      `--remote-debugging-port=${CDP_PORT}`,
      `--user-data-dir=${PROFILE_DIR}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-sync',
      '--disable-features=TranslateUI',
      '--disable-extensions',
      getStoreCartUrl(),
    ],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    }
  );
  proc.unref();
  chromeProc = proc;
  return proc;
}

export async function ensureChrome(): Promise<BrowserContext> {
  if (context) return context;
  if (launching) return launching;

  launching = (async () => {
    const attachOnly = process.env.CHROME_ATTACH === '1';

    if (await cdpReachable(CDP_PORT)) {
      const extIds = await listExtensionIds();
      if (extIds.length && !attachOnly) {
        console.warn(
          `[cord2] Chrome en :${CDP_PORT} tiene extensiones (${extIds.join(', ')}). ` +
            'Bloquean fetch a Dynamics → lo cierro y abro el Chrome del bot con --disable-extensions.'
        );
        await disconnectPlaywright();
        await killProcessOnCdpPort();
        spawnBotChrome();
        await waitForCdp(CDP_PORT);
        await connectCdp();
      } else {
        if (extIds.length && attachOnly) {
          console.warn(
            `[cord2] AVISO CHROME_ATTACH=1: extensiones activas (${extIds.join(', ')}). ` +
              'Pueden romper loadExistingCart / PrepareCheckout. Quitá CHROME_ATTACH o usá un Chrome sin extensiones.'
          );
        }
        console.log(`[cord2] Ya hay un Chrome con CDP en :${CDP_PORT}, me engancho`);
        await connectCdp();
      }
    } else if (attachOnly) {
      throw new Error(
        `CHROME_ATTACH=1 pero no hay CDP en :${CDP_PORT}. Abrí Chrome con:\n` +
          `  chrome.exe --remote-debugging-port=${CDP_PORT} --user-data-dir="${PROFILE_DIR}"`
      );
    } else {
      spawnBotChrome();
      await waitForCdp(CDP_PORT);
      await connectCdp();
    }

    launching = null;
    return context!;
  })();

  try {
    return await launching;
  } catch (err) {
    launching = null;
    throw err;
  }
}

function isUsablePage(p: Page): boolean {
  try {
    if (p.isClosed()) return false;
    const u = p.url();
    if (!u || u === 'about:blank' || u.startsWith('devtools://') || u.startsWith('chrome://')) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Prefiere microsoft.com / BuyNow; evita DevTools y pestañas muertas. */
export async function getChromePage(): Promise<Page> {
  await ensureChrome();
  const pages = context!.pages().filter(isUsablePage);

  const score = (p: Page): number => {
    try {
      const u = p.url().toLowerCase();
      if (u.includes('buynow') || u.includes('/store/purchase')) return 100;
      if (u.includes('microsoft.com') && u.includes('/store')) return 80;
      if (u.includes('microsoft.com')) return 60;
      if (u.includes('xbox.com')) return 30;
      if (u.includes('login.live.com')) return 20;
      return 10;
    } catch {
      return 0;
    }
  };

  pages.sort((a, b) => score(b) - score(a));

  if (page && isUsablePage(page)) {
    try {
      const title = await page.title().catch(() => '');
      if (!/^error$/i.test(title)) return page;
    } catch {
      /* fall through */
    }
  }

  page = pages[0] ?? (await context!.newPage());
  return page;
}

export async function openLoginWindow(): Promise<{ url: string }> {
  const p = await getChromePage();
  await p.goto(loginUrl(), { waitUntil: 'domcontentloaded', timeout: 90000 });
  try {
    await p.bringToFront();
  } catch {
    /* ignore */
  }
  return { url: p.url() };
}

export async function openStoreCart(): Promise<string> {
  const p = await getChromePage();
  await p.goto(getStoreCartUrl(), { waitUntil: 'domcontentloaded', timeout: 90000 });
  return p.url();
}

export async function openStartPage(): Promise<{
  url: string;
  loggedIn: boolean;
  cookieCount: number;
}> {
  const ctx = await ensureChrome();
  const all = await ctx.cookies();
  const loggedIn = await isMicrosoftLoggedIn();
  let url = page?.url() || '';
  const loc = getMsLocalePath();
  const needsCart =
    !url ||
    url === 'about:blank' ||
    url.startsWith('devtools://') ||
    /xbox\.com/i.test(url) ||
    !!forceActiveStoreUrl(url) ||
    (/microsoft\.com/i.test(url) && !new RegExp(`/${loc}/store`, 'i').test(url));
  if (needsCart) {
    url = loggedIn ? await openStoreCart() : (await openLoginWindow()).url;
  }
  if (forceActiveStoreUrl(url) || (/\/store\//i.test(url) && !new RegExp(`/${loc}/`, 'i').test(url))) {
    url = await openStoreCart();
  }
  return { url, loggedIn, cookieCount: all.length };
}

/**
 * Sesión MSA usable para comprar en Xbox.
 * NO usar “muchas cookies”: el perfil puede tener basura y xbox.com igual pide login.
 */
export async function isMicrosoftLoggedIn(): Promise<boolean> {
  const ctx = await ensureChrome();
  const cookies = await ctx.cookies();
  const names = cookies.map((c) => c.name.toLowerCase());
  const domains = cookies.map((c) => c.domain.toLowerCase());

  const onLive = domains.some((d) => d.includes('live.com'));
  const hasLiveAuth =
    onLive &&
    names.some(
      (n) =>
        n === 'mspauth' ||
        n === 'mspok' ||
        n === 'rpssecauth' ||
        n === '__host-msa' ||
        n.includes('wlssc')
    );

  const hasXboxToken = names.some(
    (n) => n.startsWith('xbxx') || n === 'xbl_pa' || n === 'msa_ra' || n.includes('xboxtoken')
  );

  return hasLiveAuth || hasXboxToken;
}

/** Mira la UI de Xbox: si dice «Iniciar sesión», no hay sesión de compra. */
export async function xboxUiLooksLoggedIn(page?: Page): Promise<boolean> {
  const p = page ?? (await getChromePage());
  try {
    if (!/xbox\.com/i.test(p.url())) {
      await p.goto(XBOX_CREW_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    }
    await new Promise((r) => setTimeout(r, 1500));
    const text = await p.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' '));
    if (/iniciar sesión|sign in|inicia sesión/i.test(text) && !/cerrar sesión|sign out|me\s+[a-z0-9]/i.test(text)) {
      /* Botón ME Iniciar sesión = no logueado. */
      const hasLoginCta = await p.getByRole('button', { name: /iniciar sesión|sign in/i }).count();
      if (hasLoginCta > 0) return false;
    }
    const join = await p.getByRole('button', { name: /únete a fortnite crew|join fortnite crew/i }).count();
    return join > 0 && !(await p.getByRole('button', { name: /iniciar sesión|sign in/i }).count());
  } catch {
    return false;
  }
}

export async function closeChrome(): Promise<void> {
  page = null;
  context = null;
  if (browser) {
    try {
      /* disconnect, no matar el Chrome del usuario si era attach */
      await browser.close();
    } catch {
      /* ignore */
    }
    browser = null;
  }
  /* No matamos chromeProc a propósito: el perfil tiene que poder cerrarse limpio. */
}

/* ---------- Cookies (secundario; hace falta login.live.com) ---------- */

type LooseCookie = Record<string, unknown>;

function mapSameSite(raw: unknown): 'Strict' | 'Lax' | 'None' | undefined {
  const v = String(raw ?? '')
    .toLowerCase()
    .replace(/_/g, '-');
  if (v === 'strict') return 'Strict';
  if (v === 'lax') return 'Lax';
  if (v === 'none' || v === 'no-restriction' || v === 'unspecified') return 'None';
  return undefined;
}

export function parseCookiesFile(filePath: string): Cookie[] {
  if (!fs.existsSync(filePath)) throw new Error(`No existe el archivo: ${filePath}`);
  const text = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim();
  if (!text) throw new Error(`El archivo está vacío: ${filePath}`);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`JSON inválido: ${err instanceof Error ? err.message : String(err)}`);
  }

  let list: LooseCookie[] = [];
  if (Array.isArray(raw)) list = raw as LooseCookie[];
  else if (raw && typeof raw === 'object' && Array.isArray((raw as { cookies?: unknown }).cookies)) {
    list = (raw as { cookies: LooseCookie[] }).cookies;
  } else {
    throw new Error('Esperaba array Cookie-Editor o storageState Playwright');
  }

  const out: Cookie[] = [];
  for (const c of list) {
    const name = String(c.name ?? '');
    const value = String(c.value ?? '');
    if (!name) continue;
    let domain = String(c.domain ?? '').trim();
    if (!domain && typeof c.url === 'string') {
      try {
        domain = new URL(c.url).hostname;
      } catch {
        domain = '';
      }
    }
    if (!domain) continue;

    const expiresRaw = c.expirationDate ?? c.expires ?? c.expiry;
    let expires = -1;
    if (typeof expiresRaw === 'number' && Number.isFinite(expiresRaw)) {
      expires = expiresRaw > 1e12 ? Math.floor(expiresRaw / 1000) : Math.floor(expiresRaw);
    }

    let sameSite = mapSameSite(c.sameSite);
    let secure = Boolean(c.secure ?? true);
    if (sameSite === 'None') secure = true;

    out.push({
      name,
      value,
      domain,
      path: String(c.path ?? '/') || '/',
      expires,
      httpOnly: Boolean(c.httpOnly),
      secure,
      sameSite: sameSite ?? (secure ? 'None' : 'Lax'),
    });
  }
  if (!out.length) throw new Error('Sin cookies válidas');
  return out;
}

async function addCookiesSafe(ctx: BrowserContext, cookies: Cookie[]): Promise<number> {
  let ok = 0;
  for (const cookie of cookies) {
    try {
      await ctx.addCookies([cookie]);
      ok += 1;
    } catch (err) {
      console.warn(
        `[cord2] Cookie omitida ${cookie.name}@${cookie.domain}:`,
        err instanceof Error ? err.message : err
      );
    }
  }
  return ok;
}

export async function persistStorageState(filePath: string = STORAGE_STATE_PATH): Promise<void> {
  if (!context) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  await context.storageState({ path: filePath });
  console.log(`[cord2] Sesión guardada en ${filePath}`);
}

export async function importCookies(filePath: string): Promise<{ count: number; savedTo: string; warning?: string }> {
  const cookies = parseCookiesFile(filePath);
  const ctx = await ensureChrome();
  const count = await addCookiesSafe(ctx, cookies);

  const domains = new Set(cookies.map((c) => c.domain.toLowerCase()));
  const hasLive = [...domains].some((d) => d.includes('live.com'));
  let warning: string | undefined;
  if (!hasLive) {
    warning =
      'Tu export NO tiene cookies de login.live.com (MSPAuth, etc.). ' +
      'Cookie-Editor desde xbox.com/microsoft.com no alcanza. ' +
      'Lo fiable: iniciá sesión UNA vez en la ventana Chrome del bot; el perfil sí persiste.';
    console.warn(`[cord2] ${warning}`);
  }

  try {
    await openStoreCart();
    await new Promise((r) => setTimeout(r, 1000));
  } catch {
    /* ignore */
  }
  await persistStorageState(STORAGE_STATE_PATH);
  return { count, savedTo: STORAGE_STATE_PATH, warning };
}

export async function exportStorageState(filePath: string): Promise<void> {
  await ensureChrome();
  await persistStorageState(filePath);
}
