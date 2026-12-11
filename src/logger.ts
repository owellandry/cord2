import fs from 'fs';
import path from 'path';
import util from 'util';
import type { AxiosInstance } from 'axios';

const SENSITIVE_KEY_RE =
  /^(authorization|xtoken|wlid|wlidtoken|refreshtoken|cvv|cve|csv|securitycode|password|token)$/i;

const MAX_STRING_LEN = 8000;

let logFilePath: string | null = null;
let stream: fs.WriteStream | null = null;
let initialized = false;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function localTimestampForFile(d = new Date()): string {
  return [
    d.getFullYear(),
    pad2(d.getMonth() + 1),
    pad2(d.getDate()),
    '_',
    pad2(d.getHours()),
    pad2(d.getMinutes()),
    pad2(d.getSeconds()),
  ].join('');
}

function redactString(value: string): string {
  let out = value
    .replace(/(WLID1\.0\s*=\s*(?:t\s*=\s*)?["']?)[^\s"',;]+/gi, '$1***[REDACTED]***')
    .replace(/(Bearer\s+)[^\s"',;]+/gi, '$1***[REDACTED]***');

  if (out.length > MAX_STRING_LEN) {
    out = `${out.slice(0, MAX_STRING_LEN)}… [truncated len=${value.length}]`;
  }
  return out;
}

/** Redacta credenciales/CVV/WLID antes de escribir en disco. */
export function sanitizeForLog(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
      stack: value.stack ? redactString(value.stack) : undefined,
    };
  }
  if (depth >= 6) return '[MaxDepth]';
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => sanitizeForLog(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = v ? '***[REDACTED]***' : v;
      } else {
        out[k] = sanitizeForLog(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

function writeLine(line: string): void {
  if (!stream) return;
  try {
    stream.write(`${line}\n`);
  } catch {
    /* ignore disk write error */
  }
}

export function getLogFilePath(): string | null {
  return logFilePath;
}

/**
 * Crea un archivo .log por cada ejecución en `<cwd>/logs/` y duplica console.log/warn/error.
 */
export function initRunLogger(logsDir = path.join(process.cwd(), 'logs')): string {
  if (initialized && logFilePath) return logFilePath;
  initialized = true;

  fs.mkdirSync(logsDir, { recursive: true });
  logFilePath = path.join(logsDir, `cord2-${localTimestampForFile()}.log`);
  stream = fs.createWriteStream(logFilePath, { flags: 'a', encoding: 'utf8' });

  const origLog = console.log.bind(console);
  const origWarn = console.warn.bind(console);
  const origError = console.error.bind(console);

  const tee = (level: 'INFO' | 'WARN' | 'ERROR', orig: (...args: unknown[]) => void) => {
    return (...args: unknown[]) => {
      orig(...args);
      const formatted = redactString(util.format(...args));
      writeLine(`[${new Date().toISOString()}] [${level}] ${formatted}`);
    };
  };

  console.log = tee('INFO', origLog);
  console.warn = tee('WARN', origWarn);
  console.error = tee('ERROR', origError);

  process.on('exit', () => {
    try {
      stream?.end();
    } catch {
      /* ignore */
    }
  });

  writeLine(`[${new Date().toISOString()}] [INFO] === Inicio de sesión cord2 (pid=${process.pid}) ===`);
  origLog(`[cord2] Archivo de log: ${logFilePath}`);
  return logFilePath;
}

/** Escribe un evento detallado (request/response/error) en el .log sin ensuciar la terminal. */
export function logTrace(scope: string, event: string, data?: unknown): void {
  const ts = new Date().toISOString();
  if (data === undefined) {
    writeLine(`[${ts}] [TRACE:${scope}] ${event}`);
    return;
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(sanitizeForLog(data));
  } catch {
    serialized = redactString(String(data));
  }
  writeLine(`[${ts}] [TRACE:${scope}] ${event} ${serialized}`);
}

/** Interceptores Axios para registrar qué se envía y qué se recibe en cada petición HTTP. */
export function attachAxiosLogger(instance: AxiosInstance, label: string): void {
  instance.interceptors.request.use((config) => {
    logTrace(`http:${label}`, 'request', {
      method: (config.method || 'GET').toUpperCase(),
      url: config.baseURL ? `${config.baseURL}${config.url || ''}` : config.url,
      params: config.params,
      headers: config.headers,
      data: config.data,
    });
    return config;
  });

  instance.interceptors.response.use(
    (res) => {
      logTrace(`http:${label}`, 'response', {
        method: (res.config.method || 'GET').toUpperCase(),
        url: res.config.baseURL ? `${res.config.baseURL}${res.config.url || ''}` : res.config.url,
        status: res.status,
        headers: res.headers,
        data: res.data,
      });
      return res;
    },
    (err) => {
      logTrace(`http:${label}`, 'error', {
        method: (err?.config?.method || 'GET').toUpperCase(),
        url: err?.config?.baseURL
          ? `${err.config.baseURL}${err.config.url || ''}`
          : err?.config?.url,
        message: err?.message,
        code: err?.code,
        status: err?.response?.status,
        headers: err?.response?.headers,
        data: err?.response?.data,
      });
      return Promise.reject(err);
    }
  );
}
