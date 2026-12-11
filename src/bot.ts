/* Cliente de Discord con slash commands.
   Registra los comandos automáticamente al iniciar y maneja las interacciones. */

import {
  Client,
  GatewayIntentBits,
  Events,
  ChatInputCommandInteraction,
  SlashCommandBuilder,
  MessageFlags,
} from 'discord.js';
import { MicrosoftClient } from './microsoft';
import {
  getSession,
  setSession,
  removeSession,
  getPendingCVE,
  setPendingCVE,
  removePendingCVE,
} from './store';
import type { CheckoutResult, PaymentInstrument } from './types';
import { logTrace } from './logger';

export interface BotDeps {
  microsoft: MicrosoftClient;
  defaultMarket: string;
  defaultSku: string;
  wlidToken?: string;
}

/* Definición de slash commands. */
export const commands = [
  new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Prueba que el bot responde.'),
  new SlashCommandBuilder()
    .setName('cuenta')
    .setDescription('Guarda un WLID y muestra país/región y perfil de esa cuenta.')
    .addStringOption((opt) =>
      opt
        .setName('wlid')
        .setDescription('Token WLID de Microsoft. Queda solo en memoria, asociado a tu usuario.')
        .setRequired(true)
        .setMaxLength(6000)
    ),
  new SlashCommandBuilder()
    .setName('pago')
    .setDescription('Instrumentos de pago asociados (tarjetas, últimos 4 dígitos).'),
  new SlashCommandBuilder()
    .setName('carrito')
    .setDescription('Elige cuántos meses de Fortnite Crew y crea el carrito.')
    .addIntegerOption((opt) =>
      opt
        .setName('meses')
        .setDescription('Duración. En es-AR solo se vende 1 mes; 12 meses es canje.')
        .setRequired(true)
        .setMinValue(1)
        .setMaxValue(12)
    ),
  new SlashCommandBuilder()
    .setName('pagar')
    .setDescription('Autopaga un carrito: pedí el CVV de la tarjeta.')
    .addStringOption((opt) =>
      opt.setName('cartid').setDescription('ID del carrito (cartId)').setRequired(true)
    )
    .addStringOption((opt) =>
      opt
        .setName('cvv')
        .setDescription('CVV/CVE de la tarjeta (3 o 4 dígitos)')
        .setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName('cve')
    .setDescription('Reenvía un CVE/2FA o CVV pendiente y reintenta el pago.')
    .addStringOption((opt) =>
      opt.setName('codigo').setDescription('Código CVE/CVV').setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName('cancelar')
    .setDescription('Cancela la operación de pago pendiente.'),
  new SlashCommandBuilder()
    .setName('login')
    .setDescription('Abre Chrome para iniciar sesión Xbox/Microsoft (sesión del carrito).'),
  new SlashCommandBuilder()
    .setName('ayuda')
    .setDescription('Muestra la lista de comandos disponibles.'),
].map((cmd) => cmd.toJSON());

export function createBot(deps: BotDeps): Client {
  const { microsoft, defaultMarket, defaultSku, wlidToken } = deps;

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
    ],
  });

  /* Sin este listener, un rechazo suelto (por ejemplo 10062) cierra el proceso. */
  client.on(Events.Error, (err) => {
    console.error('[cord2] Error del cliente de Discord:', summarizeError(err));
  });

  client.on(Events.ClientReady, async (readyClient) => {
    console.log(`[cord2] Bot listo como ${readyClient.user.tag}`);

    /* Registrar slash commands automáticamente al iniciar.
       Usamos el guild si está definido (instantáneo), sino global (puede tardar hasta 1 hora). */
    const guildId = process.env.GUILD_ID;
    try {
      if (guildId) {
        await readyClient.application.commands.set(commands, guildId);
        console.log(`[cord2] ${commands.length} comando(s) registrado(s) en el guild ${guildId}.`);
      } else {
        await readyClient.application.commands.set(commands);
        console.log(`[cord2] ${commands.length} comando(s) registrado(s) globalmente.`);
      }
    } catch (err) {
      /* Imprime detalles completos del error para depuración rápida. */
      const e = err as { status?: number; message?: string; body?: unknown; code?: number };
      console.error('╔═══════════════════════════════════════════════════════════════════╗');
      console.error('║ [cord2] ERROR registrando slash commands                          ║');
      console.error('╠═══════════════════════════════════════════════════════════════════╣');
      console.error(`║ status: ${e.status ?? 'desconocido'}                                 ║`);
      console.error(`║ message: ${e.message ?? 'sin mensaje'}                               ║`);
      console.error(`║ code: ${e.code ?? '—'}                                                ║`);
      console.error(`║ body: ${JSON.stringify(e.body ?? '')}                                 ║`);
      console.error('╚═══════════════════════════════════════════════════════════════════╝');

      /* Fallback: si falló el registro en guild, intenta global como último recurso. */
      if (guildId) {
        try {
          await readyClient.application.commands.set(commands);
          console.log(
            `[cord2] Fallback OK: ${commands.length} comando(s) registrado(s) globalmente después de fallar en el guild ${guildId}.`
          );
          console.log(
            '[cord2] Nota: los comandos globales pueden tardar hasta 1 hora en aparecer en todos los servidores.'
          );
        } catch (fallbackErr) {
          const fe = fallbackErr as { status?: number; message?: string };
          console.error(
            `[cord2] Fallback también falló: ${fe.status ?? 'desconocido'} ${fe.message ?? ''}`
          );
        }
      }
    }
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isChatInputCommand()) return;

    const cmd = interaction.commandName;
    const discordId = interaction.user.id;
    logTrace('discord', 'command', { cmd, userId: discordId });

    try {
      await handleCommand(interaction, cmd, discordId, {
        microsoft,
        defaultMarket,
        defaultSku,
        wlidToken,
      });
    } catch (err) {
      console.error(`[cord2] Error en comando ${cmd}:`, summarizeError(err));
      await finishHidden(interaction, '❌ Ocurrió un error procesando el comando. Revisa la consola.');
    }
  });

  return client;
}

async function handleCommand(
  interaction: ChatInputCommandInteraction,
  cmd: string,
  discordId: string,
  deps: BotDeps
): Promise<void> {
  switch (cmd) {
    case 'ping':
      await cmdPing(interaction);
      break;
    case 'cuenta':
      await cmdCuenta(interaction, deps, discordId);
      break;
    case 'pago':
      await cmdPago(interaction, deps, discordId);
      break;
    case 'carrito':
      await cmdCarrito(interaction, deps, discordId);
      break;
    case 'pagar':
      await cmdPagar(interaction, deps, discordId);
      break;
    case 'cve':
      await cmdCve(interaction, deps, discordId);
      break;
    case 'cancelar':
      await cmdCancelar(interaction, discordId);
      break;
    case 'login':
      await cmdLogin(interaction, deps);
      break;
    case 'ayuda':
      await cmdAyuda(interaction);
      break;
    default:
      await finishHidden(interaction, '❓ Comando no reconocido.');
  }
}

/* ---------- Respuestas ---------- */

function summarizeError(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as {
      message?: string;
      response?: { status?: number; data?: unknown };
      code?: number | string;
    };
    const detail = responseDetail(e.response?.data);
    const status = e.response?.status;
    if (typeof e.message === 'string') {
      const text = [status ? `HTTP ${status}` : '', e.message, detail].filter(Boolean).join(' ');
      return text;
    }
  }
  return 'error desconocido';
}

const FAIL_LABEL: Record<string, string> = {
  region: 'Región incorrecta',
  akamai_423: 'Bloqueo Akamai (HTTP 423)',
  ui_error: 'Error en la UI BuyNow',
  cvv: 'CVV incorrecto',
  payment_declined: 'Tarjeta rechazada',
  auth: 'WLID / sesión inválida',
  no_cta: 'Sin botón de pago',
  timeout: 'Timeout',
  unknown: 'Error desconocido',
};

/** Mensaje Discord con motivo concreto (CVV vs región vs Akamai, etc.). */
function formatCheckoutFail(
  step: 'prepareCheckout' | 'purchase',
  result: CheckoutResult,
  card?: PaymentInstrument
): string {
  const reason = result.reason || 'unknown';
  const label = FAIL_LABEL[reason] || FAIL_LABEL.unknown;
  const cardLine = card
    ? `Tarjeta: ${card.brand || card.type} ****${card.lastFour || '????'}`
    : undefined;
  const lines = [
    `❌ ${step} falló — **${label}**`,
    result.hint || result.error || 'Sin detalle.',
    cardLine,
    result.error && result.error !== label ? `Detalle: ${result.error}` : undefined,
  ].filter(Boolean);
  return lines.join('\n');
}

/* Acepta el token pelado o con prefijos que a veces copia el usuario:
   "WLID1.0=t=...", "WLID1.0=...", "t=..." o solo el ticket. */
function normalizeWlid(raw: string): string {
  let token = raw.trim().replace(/^["']|["']$/g, '').trim();
  /* Quita WLID1.0[=][t=] si viene completo; si no, solo t=. */
  token = token.replace(/^WLID1\.0\s*=?\s*(?:t\s*=\s*)?/i, '');
  token = token.replace(/^t\s*=\s*/i, '');
  if (
    (token.startsWith('"') && token.endsWith('"')) ||
    (token.startsWith("'") && token.endsWith("'"))
  ) {
    token = token.slice(1, -1).trim();
  }
  return token.trim();
}

function tokenFor(discordId: string, deps: BotDeps): string | undefined {
  return getSession(discordId)?.wlidToken ?? deps.wlidToken;
}

/* Responde sin tumbar el proceso si Discord ya invalidó la interacción. */
async function finishHidden(interaction: ChatInputCommandInteraction, content: string): Promise<void> {
  try {
    if (interaction.deferred && !interaction.replied) {
      await interaction.editReply({ content });
      return;
    }
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp({ content, flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.reply({ content, flags: MessageFlags.Ephemeral });
  } catch (err) {
    console.error('[cord2] No se pudo responder la interacción:', summarizeError(err));
  }
}

async function ack(interaction: ChatInputCommandInteraction): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
}

/* ---------- Comandos ---------- */

async function cmdPing(interaction: ChatInputCommandInteraction): Promise<void> {
  await finishHidden(interaction, '🏓 Pong! El bot responde.');
}

async function cmdAyuda(interaction: ChatInputCommandInteraction): Promise<void> {
  const texto = [
    '**cord2 — Comandos disponibles**',
    '',
    '`/ping` — Prueba que el bot responde.',
    '`/login` — Abre Chrome para iniciar sesión Xbox/Microsoft.',
    '`/cuenta <wlid>` — Guarda tu WLID y muestra país/región y perfil.',
    '`/pago` — Instrumentos de pago de la cuenta guardada.',
    '`/carrito <meses>` — Elige la duración de Fortnite Crew y crea el carrito.',
    '`/pagar <cartid>` — Inicia prepareCheckout + purchase.',
    '`/cve <codigo>` — Código de verificación pendiente.',
    '`/cancelar` — Cancela la operación de pago.',
    '`/ayuda` — Muestra esta ayuda.',
    '',
    'Flujo: `/login` → `/cuenta` → `/carrito` → `/pagar cartid:… cvv:123`.',
    'Carrito/pago: Chrome harvest + XHR real (sin BuyNow UI; curl solo fallback).',
    'Anti región: eligibilityCheck + limpia PUR en updateCart BuyNow.',
    '`/pagar` cobra con clic real «Suscribirse» en BuyNow (XHR Akamai no sirve sin _abck).',
  ].join('\n');
  await finishHidden(interaction, texto);
}

async function cmdLogin(
  interaction: ChatInputCommandInteraction,
  deps: BotDeps
): Promise<void> {
  try {
    await ack(interaction);
    const result = await deps.microsoft.openLogin();
    const status = await deps.microsoft.browserStatus();
    const lines = [
      '**🌐 Chrome del bot**',
      result.loggedIn || status.loggedIn
        ? '• Sesión Microsoft detectada (cookies MSA).'
        : '• Iniciá sesión Microsoft en la ventana Chrome del bot (store cart).',
      `• URL: ${result.url}`,
      '',
      'Cuando termines el login, ejecutá `/cuenta` (si aún no) y luego `/carrito`.',
    ];
    await finishHidden(interaction, lines.join('\n'));
  } catch (err) {
    console.error('[cord2] login falló:', summarizeError(err));
    await finishHidden(
      interaction,
      `❌ No se pudo abrir Chrome (${summarizeError(err)}). ¿Está instalado Google Chrome?`
    );
  }
}

async function cmdCuenta(
  interaction: ChatInputCommandInteraction,
  deps: BotDeps,
  discordId: string
): Promise<void> {
  const wlid = normalizeWlid(interaction.options.getString('wlid', true));
  if (!wlid) {
    await finishHidden(interaction, '❌ El WLID está vacío.');
    return;
  }

  try {
    /* Hay que acusar recibo antes de los 3 s. La consulta a Microsoft puede tardar más. */
    await ack(interaction);
    const info = await deps.microsoft.getAccountInfo(wlid);
    setSession(discordId, {
      discordId,
      wlidToken: wlid,
      lastActivity: Date.now(),
    });
    const lines = ['**📋 Cuenta Microsoft**'];
    if (info.name) lines.push(`• Nombre: ${info.name}`);
    lines.push('', '**Direcciones de facturación**');
    const addresses = info.addresses ?? [];
    if (addresses.length === 0) {
      lines.push(`• ${info.country || '—'} · ${info.region || '—'}`);
    } else {
      for (const address of addresses) {
        lines.push(`• ${address.country}${address.region ? ` · ${address.region}` : ''}`);
      }
    }
    lines.push('', '✅ WLID guardado en memoria para tus próximos comandos. No se escribe en disco.');
    const countries = new Set(addresses.map((address) => address.country));
    if (!countries.has('AR')) {
      lines.push('⚠️ Ninguna dirección está en Argentina. El carrito AR puede ser rechazado (ActiveMarketMismatch).');
    }
    await finishHidden(interaction, lines.join('\n'));
  } catch (err) {
    console.error('[cord2] cuenta falló:', summarizeError(err));
    await finishHidden(
      interaction,
      `❌ No se pudo consultar la cuenta (${summarizeError(err)}). El token no se guardó.`
    );
  }
}

async function cmdPago(
  interaction: ChatInputCommandInteraction,
  deps: BotDeps,
  discordId: string
): Promise<void> {
  const token = tokenFor(discordId, deps);
  if (!token) {
    await finishHidden(interaction, '❌ Primero ejecuta `/cuenta` con tu WLID.');
    return;
  }

  try {
    await ack(interaction);
    const instruments = await deps.microsoft.getPaymentInstruments(token);
    if (!instruments || instruments.length === 0) {
      await finishHidden(interaction, '💳 No hay métodos de pago asociados o el token no tiene acceso.');
      return;
    }

    const lines = ['**💳 Métodos de pago**'];
    for (const inst of instruments) {
      const last = inst.lastFour ? ` · ${inst.lastFour}` : '';
      const expiry =
        inst.expirationMonth && inst.expirationYear
          ? ` · expira ${inst.expirationMonth}/${inst.expirationYear}`
          : '';
      lines.push(`• ${inst.brand ?? '—'} · ${inst.status ?? '—'}${last}${expiry}`);
    }
    await finishHidden(interaction, lines.join('\n'));
  } catch (err) {
    console.error('[cord2] pago falló:', summarizeError(err));
    await finishHidden(interaction, '❌ No se pudo consultar los métodos de pago.');
  }
}

async function cmdCarrito(
  interaction: ChatInputCommandInteraction,
  deps: BotDeps,
  discordId: string
): Promise<void> {
  const meses = interaction.options.getInteger('meses', true);
  const token = tokenFor(discordId, deps);
  if (!token) {
    await finishHidden(interaction, '❌ Primero ejecuta `/cuenta` con tu WLID.');
    return;
  }

  try {
    await ack(interaction);
    try {
      await deps.microsoft.alignMarketFromProfile(token);
    } catch {
      /* aviso ya logueado; seguimos en AR */
    }
    const offers = await deps.microsoft.listOffers(deps.defaultSku, deps.defaultMarket);
    const offer = offers.find((item) => item.months === meses && item.purchasable);
    if (!offer) {
      await finishHidden(interaction, formatOfferMenu(meses, deps.defaultMarket, offers));
      return;
    }

    const price = offer.price != null ? `${offer.price} ${offer.currency ?? ''}`.trim() : '—';
    const lines = [
      '**🎮 Pase elegido**',
      `• ${offer.title}`,
      `• ${monthLabel(offer.months)}${offer.recurring ? ' · se renueva cada mes' : ' · pago único'}`,
      `• Precio de lista: ${price}`,
      `• SKU: ${offer.skuId}`,
    ];

    try {
      const cart = await deps.microsoft.createCart(token, offer);
      lines[0] = '**🛒 Carrito creado**';
      lines.push(`• Carro: \`${cart.cartId}\``, `• Mercado: ${cart.market || deps.defaultMarket}`);
      if (cart.total || cart.currency) lines.push(`• Total: ${cart.total} ${cart.currency}`.trim());
      if (cart.eligibilityError) {
        lines.push(`• Nota: ${cart.eligibilityError}`);
      }
      if (cart.ms_cv) lines.push(`• ms-cv: ${cart.ms_cv}`);
      lines.push('', 'Siguiente: `/pagar ' + cart.cartId + '`');
      if (cart.eligibilityError && /loadExistingCart/i.test(cart.eligibilityError)) {
        lines.push(
          '',
          '_Nota: el XHR a Dynamics suele fallar (Akamai). `/pagar` usa el clic «Suscribirse» en BuyNow._'
        );
      }
    } catch (err) {
      console.error('[cord2] carrito falló:', summarizeError(err));
      lines.push('', `❌ El pase es válido, pero no se pudo armar el carrito (${summarizeError(err)}).`);
    }

    await finishHidden(interaction, lines.join('\n'));
  } catch (err) {
    console.error('[cord2] carrito falló:', summarizeError(err));
    await finishHidden(interaction, '❌ No se pudo crear el carrito.');
  }
}

function responseDetail(data: unknown): string {
  if (!data || typeof data === 'string') {
    return typeof data === 'string' && data.length < 120 && !data.includes('<') ? data : '';
  }
  if (typeof data !== 'object') return '';
  const body = data as { code?: string; message?: string; innererror?: { code?: string } };
  return [body.code, body.innererror?.code, body.message].filter(Boolean).join(' ');
}

function monthLabel(meses: number): string {
  return meses === 1 ? '1 mes' : `${meses} meses`;
}

function formatOfferMenu(meses: number, market: string, offers: { months: number; title: string; purchasable: boolean; recurring: boolean; price?: number; currency?: string }[]): string {
  const lines = [
    `No hay un pase de **${monthLabel(meses)}** a la venta en \`${market}\`.`,
    '',
  ];
  const onSale = offers.filter((offer) => offer.purchasable);
  const redeemOnly = offers.filter((offer) => !offer.purchasable);
  lines.push(onSale.length ? '**A la venta**' : '**A la venta**\n• Nada en este mercado.');
  for (const offer of onSale) {
    const price = offer.price != null ? ` · ${offer.price} ${offer.currency ?? ''}`.trim() : '';
    lines.push(`• ${monthLabel(offer.months)} — ${offer.title}${offer.recurring ? ' · se renueva' : ''}${price}`);
  }
  if (redeemOnly.length) {
    lines.push('', '**Solo canje de código**');
    for (const offer of redeemOnly) {
      lines.push(`• ${monthLabel(offer.months)} — ${offer.title}`);
    }
  }
  return lines.join('\n');
}

async function cmdPagar(
  interaction: ChatInputCommandInteraction,
  deps: BotDeps,
  discordId: string
): Promise<void> {
  const cartId = interaction.options.getString('cartid')?.trim();
  const cvv = interaction.options.getString('cvv')?.trim() || '';
  if (!cartId) {
    await finishHidden(interaction, '❌ Especifica el cartId: `/pagar cartid:… cvv:…`');
    return;
  }
  if (!/^\d{3,4}$/.test(cvv)) {
    await finishHidden(interaction, '❌ El CVV debe tener 3 o 4 dígitos.');
    return;
  }

  const token = tokenFor(discordId, deps);
  if (!token) {
    await finishHidden(interaction, '❌ Primero ejecuta `/cuenta` con tu WLID.');
    return;
  }

  try {
    await ack(interaction);

    const instruments = await deps.microsoft.getPaymentInstruments(token);
    const card =
      instruments.find((i) => /card|credit|debit|visa|master|amex/i.test(`${i.type} ${i.brand}`)) ||
      instruments[0];
    if (!card?.id) {
      await finishHidden(
        interaction,
        '❌ No hay instrumento de pago en la cuenta. Agregá una tarjeta en account.microsoft.com y reintentá.'
      );
      return;
    }

    /* Best-effort: describe PI del carrito. Si falla, seguimos con prepare BuyNow. */
    try {
      const desc = await deps.microsoft.getCartPaymentMethodDescriptions(cartId, token, {
        chargeThreshold: 683,
      });
      console.log(
        `[cord2] paymentMethodDescriptions OK session=${desc.sessionId} allowed=${desc.allowedPaymentMethods.join(',')}`
      );
    } catch (err) {
      console.warn('[cord2] paymentMethodDescriptions (opcional) falló:', summarizeError(err));
    }

    const payOpts = {
      cvv,
      cve: cvv,
      paymentInstrumentId: card.id,
      paymentInstrumentType: card.type || '',
    };

    console.log(
      `[cord2] Autopago cart=${cartId} tarjeta=****${card.lastFour || '????'} (${card.brand || card.type})`
    );

    const prep = await deps.microsoft.prepareCheckout(cartId, token, payOpts);

    if (prep.requiresCVE) {
      logTrace('discord', 'prepareCheckout-requires-cve', { cartId, ms_cv: prep.ms_cv });
      setPendingCVE(discordId, {
        userId: discordId,
        cartId,
        action: 'prepareCheckout',
        timestamp: Date.now(),
      });
      await finishHidden(
        interaction,
        '🔐 Microsoft pide otro código (2FA/CVE).\n' +
          `Usá \`/cve codigo:…\` para reintentar.\nTarjeta: ${card.brand || card.type} ****${card.lastFour || ''}`
      );
      return;
    }

    if (!prep.ok) {
      logTrace('discord', 'prepareCheckout-failed', prep);
      console.error(`[cord2] prepareCheckout falló: reason=${prep.reason} error=${prep.error} detail=${String(prep.detail || '').slice(0, 200)}`);
      await finishHidden(interaction, formatCheckoutFail('prepareCheckout', prep, card));
      return;
    }

    const purchase = await deps.microsoft.purchase(cartId, token, payOpts);
    if (purchase.requiresCVE) {
      logTrace('discord', 'purchase-requires-cve', { cartId, ms_cv: purchase.ms_cv });
      setPendingCVE(discordId, {
        userId: discordId,
        cartId,
        action: 'purchase',
        timestamp: Date.now(),
      });
      await finishHidden(
        interaction,
        '🔐 La compra pide verificación extra.\nUsá `/cve codigo:…` para reintentar.'
      );
      return;
    }

    if (purchase.ok) {
      logTrace('discord', 'purchase-ok', { cartId, ms_cv: purchase.ms_cv });
      await finishHidden(
        interaction,
        `✅ Compra lanzada con ${card.brand || card.type} ****${card.lastFour || ''}.\n` +
          `ms-cv: ${purchase.ms_cv ?? '—'}`
      );
    } else {
      logTrace('discord', 'purchase-failed', purchase);
      console.error(`[cord2] purchase falló: reason=${purchase.reason} error=${purchase.error} detail=${String(purchase.detail || '').slice(0, 200)}`);
      await finishHidden(interaction, formatCheckoutFail('purchase', purchase, card));
    }
  } catch (err) {
    console.error('[cord2] pagar falló:', summarizeError(err));
    await finishHidden(interaction, `❌ Error al pagar: ${summarizeError(err)}`);
  }
}

async function cmdCve(
  interaction: ChatInputCommandInteraction,
  deps: BotDeps,
  discordId: string
): Promise<void> {
  const code = interaction.options.getString('codigo')?.trim();
  if (!code) {
    await finishHidden(interaction, '❌ Especifica el código: `/cve codigo:…`');
    return;
  }

  const pending = getPendingCVE(discordId);
  if (!pending) {
    await finishHidden(interaction, 'ℹ️ No tienes ninguna operación pendiente esperando CVE.');
    return;
  }

  const token = tokenFor(discordId, deps);
  if (!token) {
    await finishHidden(interaction, '❌ Primero ejecuta `/cuenta` con tu WLID.');
    return;
  }

  removePendingCVE(discordId);
  await ack(interaction);

  try {
    const instruments = await deps.microsoft.getPaymentInstruments(token);
    const card = instruments[0];
    const payOpts = {
      cvv: code,
      cve: code,
      paymentInstrumentId: card?.id || '',
      paymentInstrumentType: card?.type || '',
    };

    const result =
      pending.action === 'purchase'
        ? await deps.microsoft.purchase(pending.cartId, token, payOpts)
        : await deps.microsoft.prepareCheckout(pending.cartId, token, payOpts);

    if (result.ok) {
      if (pending.action === 'prepareCheckout') {
        const purchase = await deps.microsoft.purchase(pending.cartId, token, payOpts);
        if (purchase.ok) {
          await finishHidden(interaction, `✅ Pago completado tras CVE.\nms-cv: ${purchase.ms_cv ?? '—'}`);
        } else {
          await finishHidden(interaction, formatCheckoutFail('purchase', purchase, card));
        }
      } else {
        await finishHidden(interaction, `✅ Pago completado tras CVE.\nms-cv: ${result.ms_cv ?? '—'}`);
      }
    } else {
      await finishHidden(
        interaction,
        formatCheckoutFail(
          pending.action === 'purchase' ? 'purchase' : 'prepareCheckout',
          result,
          card
        )
      );
    }
  } catch (err) {
    await finishHidden(interaction, `❌ Error con CVE: ${summarizeError(err)}`);
  }
}

async function cmdCancelar(interaction: ChatInputCommandInteraction, discordId: string): Promise<void> {
  const had = getPendingCVE(discordId) !== undefined;
  removePendingCVE(discordId);
  if (had) {
    await finishHidden(interaction, '✅ Operación de pago cancelada.');
  } else {
    await finishHidden(interaction, 'ℹ️ No había ninguna operación pendiente.');
  }
}
