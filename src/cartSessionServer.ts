/* cartSessionServer.ts — Servidor HTTP local que recibe la sesión del carrito
   desde la extensión ms_store_region_ext. El bot lo usa para hacer peticiones
   al carrito con las cookies reales del navegador (sin 423 de Akamai). */

import http from 'http';

export interface CartSession {
  cartId: string;
  riskId?: string;
  alternativeMuid?: string;
  vectorId?: string;
  cvServerStart?: string;
  cookies: Record<string, string>;
  userAgent: string;
  receivedAt: number;
}

let sessionStore: CartSession | null = null;
let listeners: Array<(s: CartSession) => void> = [];

export function startCartSessionServer(port = 8765): void {
  const server = http.createServer((req, res) => {
    const { url, method } = req;

    if (url === '/cart/session' && method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        try {
          const data = JSON.parse(body) as CartSession;
          sessionStore = { ...data, receivedAt: Date.now() };
          listeners.forEach((cb) => cb(sessionStore!));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'invalid json' }));
        }
      });
    } else if (url === '/cart/session' && method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, session: sessionStore }));
    } else if (url === '/cart/session' && method === 'DELETE') {
      sessionStore = null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(`[cord2] Cart session server escuchando en http://127.0.0.1:${port}`);
  });

  server.on('error', (e) => {
    console.error('[cord2] Error en cart session server:', e);
  });
}

export function getCartSession(): CartSession | null {
  return sessionStore;
}

export function clearCartSession(): void {
  sessionStore = null;
}

export function onCartSession(cb: (s: CartSession) => void): void {
  listeners.push(cb);
}

/** Espera hasta `ms` a que la extensión envíe una sesión (o usa la ya guardada). */
export function waitForCartSession(ms = 2500): Promise<CartSession | null> {
  const existing = sessionStore;
  if (existing) return Promise.resolve(existing);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (session: CartSession | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const idx = listeners.indexOf(onSession);
      if (idx >= 0) listeners.splice(idx, 1);
      resolve(session);
    };
    const onSession = (session: CartSession) => finish(session);
    listeners.push(onSession);
    const timer = setTimeout(() => finish(sessionStore), ms);
  });
}
