# cord2 — Bot de Discord para Microsoft Store

Bot de Discord en TypeScript que actúa como panel de control para consultar
datos de la cuenta Microsoft, métodos de pago, crear carritos y avanzar en el
flujo de pago de Fortnite Crew (o cualquier producto de la tienda).

## Comandos (todos son slash commands `/`)

| Comando | Parámetros | Descripción |
|---|---|---|
| `/ping` | — | Prueba que el bot responde. |
| `/cuenta` | `wlid` (requerido) | Guarda el WLID en memoria y muestra país/región y perfil. |
| `/pago` | — | Instrumentos de pago asociados. |
| `/carrito` | `meses` (requerido, 1–12) | Elige la duración de Fortnite Crew. En es-AR solo se vende 1 mes. |
| `/pagar` | `cartid` (requerido) | Inicia prepareCheckout + purchase. |
| `/cve` | `codigo` (requerido) | Código de verificación pendiente. |
| `/cancelar` | — | Cancela la operación de pago pendiente. |
| `/ayuda` | — | Muestra esta ayuda. |

## ¿Qué hace y qué NO hace

**Hace:**
- Consulta país/región de las direcciones de facturación y los medios de pago.
- Consulta instrumentos de pago asociados.
- Crea y consulta carritos de Microsoft Store.
- Llama a `eligibilityCheck`, `prepareCheckout` y `purchase`.
- Gestiona el flujo de CVE cuando el servidor lo requiere.

**NO hace:**
- No saltea la validación `PURActiveMarketMismatch` del servidor. Si el mercado
  activo de tu cuenta no es Argentina, `prepareCheckout` / `purchase` seguirán
  rechazando.
- Pide el WLID en `/cuenta` (parámetro requerido). Lo guarda en memoria, asociado
  al usuario de Discord, y no lo escribe en disco, en logs ni en la respuesta.
  `MICROSOFT_WLID` en `.env` sigue siendo un respaldo opcional si ese usuario
  todavía no ejecutó `/cuenta`.

## Instalación

```bash
cd C:\Users\owell\Music\clientes\cord2
npm install
```

Copia `.env.example` a `.env` y completa al menos `DISCORD_TOKEN` y `DISCORD_APP_ID`:

```bash
copy .env.example .env
```

### Configurar el bot en Discord Developer Portal

1. Ve a https://discord.com/developers/applications
2. Selecciona tu aplicación (o crea una nueva).
3. En **Bot** → **Privileged Gateway Intents**, activa:
   - ✅ **MESSAGE CONTENT INTENT**
4. Copia el **Token** y el **Application ID** al `.env`.
5. Invita el bot a tu servidor con el scope **`bot` + `applications.commands`**:

```
https://discord.com/oauth2/authorize?client_id=TU_APP_ID&scope=bot+applications.commands
```

Sin el scope `applications.commands`, los slash commands **no aparecerán** en el servidor.

## Ejecutar el bot

```bash
npm run build
npm start
```

Los slash commands se **registran automáticamente al iniciar**:

- Si definiste `GUILD_ID` en `.env`: se registran en ese servidor y aparecen **al instante**.
- Si no definiste `GUILD_ID`: se registran globalmente y pueden tardar **hasta 1 hora** en aparecer en todos los servidores.

Para obtener el `GUILD_ID`: activa el Modo Desarrollador en Discord (Configuración de Usuario → Avanzado → Modo Desarrollador), clic derecho sobre el servidor → "Copiar ID del servidor".

## Script de despliegue manual (opcional)

Si necesitas registrar comandos sin reiniciar el bot:

```bash
npm run deploy          # registra en el guild definido por GUILD_ID (instantáneo)
npm run deploy:global   # registra globalmente (puede tardar hasta 1 hora)
```

## Seguridad

- Nunca subas `.env` a un repositorio público.
- El `WLID` y el `refresh token` dan acceso a tu cuenta Microsoft. Trátalos como contraseñas.
- El bot guarda en memoria (RAM) el WLID, el `cartId` y el estado de CVE pendiente por usuario de Discord. No persiste en disco. Al reiniciar el bot hay que volver a ejecutar `/cuenta`.
