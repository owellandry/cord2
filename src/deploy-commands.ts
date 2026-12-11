/* Script de despliegue de slash commands (uso manual/avanzado).
   Normalmente no es necesario: los comandos se registran automáticamente al
   iniciar el bot con `npm start`. Usa este script solo si quieres registrar
   comandos sin reiniciar el bot, o si los comandos no aparecen. */

import 'dotenv/config';
import { REST, Routes } from 'discord.js';
import { commands } from './bot';

const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const APP_ID = process.env.DISCORD_APP_ID;
const GUILD_ID = process.env.GUILD_ID ?? '';

const isGlobal = process.argv.includes('--global');

if (!DISCORD_TOKEN) {
  console.error('[deploy-commands] Falta DISCORD_TOKEN en .env');
  process.exit(1);
}

if (!APP_ID) {
  console.error('[deploy-commands] Falta DISCORD_APP_ID en .env');
  process.exit(1);
}

if (!isGlobal && !GUILD_ID) {
  console.error(
    '[deploy-commands] Falta GUILD_ID en .env. Usa --global para registrar globalmente, o agrega GUILD_ID para registrar en un servidor específico.'
  );
  process.exit(1);
}

const rest = new REST().setToken(DISCORD_TOKEN);

(async () => {
  try {
    const route = isGlobal
      ? Routes.applicationCommands(APP_ID)
      : Routes.applicationGuildCommands(APP_ID, GUILD_ID);

    const data = (await rest.put(route, { body: commands })) as { length: number };

    console.log(
      `[deploy-commands] Registrados ${data.length} comando(s) ${
        isGlobal ? 'globalmente' : `en el guild ${GUILD_ID}`
      }.`
    );
    console.log(
      `Si no aparecen, reinvita al bot con el scope \`applications.commands\`: https://discord.com/oauth2/authorize?client_id=${APP_ID}&scope=bot+applications.commands`
    );
  } catch (error) {
    console.error('[deploy-commands] Error:', error);
    process.exit(1);
  }
})();
