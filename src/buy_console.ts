/* cord2 buy_console — Compra de pase Fortnite desde consola (CLI).
 * Reutiliza MicrosoftClient + Playwright del bot. Lee wlid.txt y cvv.txt
 * de la raíz. Fuerza mercado es-AR y detecta/sanea el mensaje de región
 * (PUR / IncorrectRegion) sin cambiar la región de la cuenta MSA. */
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { MicrosoftClient } from './microsoft';
import { MS_DEFAULT_MARKET } from './msMarket';

const ROOT = path.resolve(__dirname, '..');
const WLID_FILE = path.join(ROOT, 'wlid.txt');
const CVV_FILE = path.join(ROOT, 'cvv.txt');
const SKU = process.env.FORTNITE_CREW_SKU ?? 'CFQ7TTC0L23L';
const AVAILABILITY_ID = process.env.FORTNITE_CREW_AVAILABILITY_ID ?? 'CFQ7TTC0K511';

function readFirstLine(file: string): string {
  return fs.readFileSync(file, 'utf8').split('\n')[0].trim();
}

function normalizeWlid(raw: string): string {
  let v = raw.trim().replace(/^["']|["']$/g, '').trim();
  v = v.replace(/^WLID1\.0\s*=?\s*(?:t\s*=\s*)?/i, '');
  v = v.replace(/^t\s*=\s*/i, '');
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1).trim();
  }
  return v.trim();
}

async function main(): Promise<void> {
  if (!fs.existsSync(WLID_FILE)) {
    console.error(`[buy:console] Falta ${WLID_FILE}`);
    process.exit(2);
  }
  if (!fs.existsSync(CVV_FILE)) {
    console.error(`[buy:console] Falta ${CVV_FILE}`);
    process.exit(2);
  }

  const wlidRaw = readFirstLine(WLID_FILE);
  const cvv = readFirstLine(CVV_FILE);
  const wlid = normalizeWlid(wlidRaw);

  if (!/^\d{3,4}$/.test(cvv)) {
    console.error(`[buy:console] CVV inválido en cvv.txt: "${cvv}" (necesito 3-4 dígitos)`);
    process.exit(2);
  }

  const microsoft = new MicrosoftClient(wlid, MS_DEFAULT_MARKET, SKU, AVAILABILITY_ID);

  try {
    /* Abre Chrome (perfil persistente) para el flujo BuyNow real. */
    await microsoft.ensureBrowser();

    console.log('[buy:console] Consultando cuenta e instrumentos…');
    const info = await microsoft.getAccountInfo();
    console.log(`[buy:console] cuenta country=${info.country} region=${info.region} name=${info.name ?? '—'}`);
    console.log(`[buy:console] direcciones: ${JSON.stringify(info.addresses)}`);

    /* ==== Fix raíz de PUR: perfil país AR + dirección de facturación en AR ====
       ActiveMarketMismatch se dispara cuando país del perfil / billing address
       no coincide con el mercado del carrito (AR). Escribimos ambos antes de
       comprar, sin tocar el país de la cuenta MSA (solo perfil y dirección). */
    const hasArAddress = (info.addresses ?? []).some((a) => /^ar$/i.test(a.country));
    if (!hasArAddress) {
      console.log('[buy:console] Sin dirección AR → posteando perfil es-AR y dirección de facturación AR…');
      const prof = await microsoft.postProfile(undefined, 'ar', 'es-AR');
      console.log(`[buy:console] postProfile status=${prof.status} ok=${prof.ok}`);
      const addr = await microsoft.postAddress(undefined);
      console.log(`[buy:console] postAddress status=${addr.status} ok=${addr.ok} id=${addr.id ?? '—'}`);
      if (!prof.ok || !addr.ok) {
        console.warn('[buy:console] Aviso: perfil/dirección AR no se wrote completamente; PUR puede seguir apareciendo.');
      }
      /* Refrescar info de cuenta tras escribir. */
      const info2 = await microsoft.getAccountInfo();
      console.log(`[buy:console] direcciones tras write: ${JSON.stringify(info2.addresses)}`);
    }

    const instruments = await microsoft.getPaymentInstruments();
    const card =
      instruments.find((i) => /card|credit|debit|visa|master|amex/i.test(`${i.type} ${i.brand}`)) ||
      instruments[0];
    if (!card?.id) {
      console.error('[buy:console] No hay instrumento de pago. Agregá una tarjeta en account.microsoft.com.');
      process.exit(1);
    }
    console.log(`[buy:console] tarjeta ${card.brand ?? card.type} ****${card.lastFour ?? '????'} id=${card.id}`);

    /* Buscar oferta Fortnite Crew (1 mes). */
    const offers = await microsoft.listOffers(SKU, MS_DEFAULT_MARKET);
    const offer = offers.find((o) => o.months === 1 && o.purchasable) || offers[0];
    if (!offer) {
      console.error('[buy:console] No hay oferta de Fortnite Crew disponible en es-AR.');
      process.exit(1);
    }
    console.log(`[buy:console] oferta ${offer.title} ${offer.months} mes(es) ${offer.price ?? '—'} ${offer.currency ?? ''} sku=${offer.skuId}`);

    /* Crear carrito (usa Playwright warmUp + bootstrap BuyNow). */
    const cart = await microsoft.createCart(undefined, offer);
    console.log(`[buy:console] carrito ${cart.cartId} mercado=${cart.market} total=${cart.total} ${cart.currency}`);
    if (cart.eligibilityError) {
      console.log(`[buy:console] nota carrito: ${cart.eligibilityError}`);
    }

    const payOpts = {
      cvv,
      cve: cvv,
      paymentInstrumentId: card.id,
      paymentInstrumentType: card.type || '',
    };

    console.log('[buy:console] prepareCheckout (clic Suscribirse en BuyNow)…');
    const prep = await microsoft.prepareCheckout(cart.cartId, undefined, payOpts);
    console.log(`[buy:console] prepareCheckout ok=${prep.ok} reason=${prep.reason} error=${prep.error}`);
    if (prep.detail) console.log(`[buy:console] prepareCheckout detail=${String(prep.detail).slice(0, 300)}`);
    if (prep.hint) console.log(`[buy:console] prepareCheckout hint=${prep.hint}`);

    if (!prep.ok) {
      console.error('[buy:console] prepareCheckout falló, no se continúa con purchase.');
      process.exit(1);
    }

    console.log('[buy:console] purchase (cobro)…');
    const purch = await microsoft.purchase(cart.cartId, undefined, payOpts);
    console.log(`[buy:console] purchase ok=${purch.ok} reason=${purch.reason} error=${purch.error}`);
    if (purch.detail) console.log(`[buy:console] purchase detail=${String(purch.detail).slice(0, 300)}`);
    if (purch.hint) console.log(`[buy:console] purchase hint=${purch.hint}`);

    if (purch.ok) {
      console.log('[buy:console] ✅ Compra lanzada.');
    } else {
      console.error('[buy:console] ❌ Compra no completada.');
      process.exit(1);
    }
  } finally {
    await microsoft.close();
  }
}

main().catch((err) => {
  console.error('[buy:console] error fatal:', err instanceof Error ? err.message : err);
  process.exit(1);
});
