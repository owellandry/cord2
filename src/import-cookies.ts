/* Importa cookies al Chrome del bot (perfil ~/.cord2/chrome-profile).
   Uso:
     npm run cookies:import -- .\cookies.json
     npm run cookies:export -- .\storage-state.json

   Formatos de entrada:
   - Cookie-Editor / EditThisCookie (array JSON)
   - Playwright storageState ({ cookies, origins })
*/

import 'dotenv/config';
import path from 'path';
import {
  closeChrome,
  exportStorageState,
  getStorageStatePath,
  importCookies,
} from './chromeSession';

async function main(): Promise<void> {
  const mode = process.argv[2] === 'export' ? 'export' : 'import';
  const fileArg = process.argv[3] || (mode === 'export' ? getStorageStatePath() : 'cookies.json');
  const filePath = path.resolve(fileArg);

  try {
    if (mode === 'export') {
      await exportStorageState(filePath);
    } else {
      const { count, savedTo, warning } = await importCookies(filePath);
      console.log(`[cord2] Listo: ${count} cookies aplicadas.`);
      console.log(`[cord2] Persistidas en: ${savedTo}`);
      if (warning) {
        console.log(`[cord2] AVISO: ${warning}`);
      } else {
        console.log('[cord2] Ahora podés hacer npm start.');
      }
    }
  } finally {
    /* Cierra Chrome y vuelve a guardar storage-state al salir. */
    if (process.env.KEEP_CHROME !== '1') {
      await closeChrome();
    }
  }
}

main().catch((err) => {
  console.error('[cord2] cookies falló:', err instanceof Error ? err.message : err);
  process.exit(1);
});
