/* Punto de entrada del bot cord2.
   Lee configuración de variables de entorno y arranca Discord.
   Al iniciar abre Chrome (perfil persistente) para login Xbox / carrito. */

import 'dotenv/config';
import { initRunLogger } from './logger';
initRunLogger();
import { createBot, BotDeps } from './bot';
import { MicrosoftClient } from './microsoft';
import {
  getChromeProfileDir,
  getCdpPort,
  openStartPage,
} from './chromeSession';
import { MS_DEFAULT_MARKET, STORE_CART_URL } from './msMarket';

const DISCORD_TOKEN = process.env.DISCORD_TOKEN;

/* Mercado Store fijo es-ar. */
const DEFAULT_MARKET = MS_DEFAULT_MARKET;
if (process.env.DEFAULT_MARKET && process.env.DEFAULT_MARKET.toLowerCase() !== MS_DEFAULT_MARKET) {
  console.warn(
    `[cord2] DEFAULT_MARKET=${process.env.DEFAULT_MARKET} ignorado → ${MS_DEFAULT_MARKET} (${STORE_CART_URL})`
  );
}
const DEFAULT_SKU = process.env.FORTNITE_CREW_SKU ?? 'CFQ7TTC0L23L';

/* Opcional: token WLID por defecto para todos los usuarios.
   SENSIBLE: no escribir en logs ni en mensajes de Discord. */
const DEFAULT_WLID = process.env.MICROSOFT_WLID;

if (!DISCORD_TOKEN) {
  console.error('[cord2] Falta DISCORD_TOKEN en .env');
  process.exit(1);
}

if (DEFAULT_WLID) {
  console.warn(
    '[cord2] Se detectó MICROSOFT_WLID por defecto. Úsalo solo en entorno privado y de confianza.'
  );
}

const microsoft = new MicrosoftClient(
  DEFAULT_WLID ?? '',
  DEFAULT_MARKET,
  DEFAULT_SKU,
  process.env.FORTNITE_CREW_AVAILABILITY_ID ?? 'CFQ7TTC0K511'
);

const deps: BotDeps = {
  microsoft,
  defaultMarket: DEFAULT_MARKET,
  defaultSku: DEFAULT_SKU,
  wlidToken: DEFAULT_WLID,
};

const client = createBot(deps);

async function main(): Promise<void> {
  try {
    const start = await openStartPage();
    console.log(
      `[cord2] Chrome listo · perfil=${getChromeProfileDir()} · CDP=:${getCdpPort()} · cookies=${start.cookieCount}`
    );
    if (start.loggedIn) {
      console.log(`[cord2] Sesión Microsoft detectada → ${start.url}`);
    } else {
      console.log(
        `[cord2] Sin sesión: iniciá sesión Xbox/Microsoft en la ventana Chrome del bot (una vez). Perfil fijo.`
      );
      console.log(`[cord2] URL → ${start.url}`);
    }
  } catch (err) {
    console.error(
      '[cord2] No se pudo abrir Chrome. Instalá Google Chrome o definí CHROME_PATH en .env.',
      err instanceof Error ? err.message : err
    );
  }

  await client.login(DISCORD_TOKEN);
}

main().catch((err) => {
  console.error('[cord2] No se pudo iniciar:', err);
  process.exit(1);
});
