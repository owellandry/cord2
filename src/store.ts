/* Almacenamiento en memoria (RAM) de sesiones y operaciones pendientes.
   No se persiste en disco: al reiniciar el bot se pierde el estado. */

import { PendingCVE, UserSession } from './types';

const sessions = new Map<string, UserSession>();
const pendingCVEs = new Map<string, PendingCVE>(); // clave: discordId

export function getSession(discordId: string): UserSession | undefined {
  return sessions.get(discordId);
}

export function setSession(discordId: string, session: UserSession): void {
  sessions.set(discordId, {
    ...session,
    lastActivity: Date.now(),
  });
}

export function removeSession(discordId: string): void {
  sessions.delete(discordId);
}

export function getPendingCVE(discordId: string): PendingCVE | undefined {
  return pendingCVEs.get(discordId);
}

export function setPendingCVE(discordId: string, pending: PendingCVE): void {
  pendingCVEs.set(discordId, pending);
}

export function removePendingCVE(discordId: string): void {
  pendingCVEs.delete(discordId);
}

export function listSessions(): string[] {
  return Array.from(sessions.keys());
}
