/* Llamadas a Dynamics / Store vía curl.exe.
   Chrome solo aporta cookies/MUID; no abrimos BuyNow (IncorrectRegion). */

import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Cookie } from 'playwright';

export interface CurlResult {
  status: number;
  text: string;
  headers: string;
}

function curlBin(): string {
  return process.env.CURL_PATH || 'curl.exe';
}

/** Netscape cookie jar para curl -b (incluye cookies Akamai del perfil). */
export function writeNetscapeCookieJar(
  cookies: Cookie[],
  filePath: string
): void {
  const lines = ['# Netscape HTTP Cookie File', '# cord2 harvest'];
  for (const c of cookies) {
    const domain = c.domain.startsWith('.') ? c.domain : `.${c.domain.replace(/^\./, '')}`;
    const includeSub = domain.startsWith('.') ? 'TRUE' : 'FALSE';
    const cookiePath = c.path || '/';
    const secure = c.secure ? 'TRUE' : 'FALSE';
    const expires =
      typeof c.expires === 'number' && c.expires > 0
        ? Math.floor(c.expires)
        : 0;
    /* tab-separated Netscape format */
    lines.push(
      [domain, includeSub, cookiePath, secure, String(expires), c.name, c.value].join('\t')
    );
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
}

export async function curlRequest(opts: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  cookieJar?: string;
  timeoutSec?: number;
}): Promise<CurlResult> {
  const method = (opts.method || 'GET').toUpperCase();
  const tmpDir = path.join(os.tmpdir(), 'cord2-curl');
  fs.mkdirSync(tmpDir, { recursive: true });
  const bodyFile = opts.body
    ? path.join(tmpDir, `body-${Date.now()}-${Math.random().toString(16).slice(2)}.json`)
    : undefined;
  const hdrFile = path.join(tmpDir, `hdr-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);

  if (bodyFile && opts.body) fs.writeFileSync(bodyFile, opts.body, 'utf8');

  const args: string[] = [
    '-sS',
    '-X',
    method,
    opts.url,
    '--max-time',
    String(opts.timeoutSec ?? 30),
    '-D',
    hdrFile,
    '-o',
    '-',
  ];

  if (opts.cookieJar && fs.existsSync(opts.cookieJar)) {
    args.push('-b', opts.cookieJar, '-c', opts.cookieJar);
  }

  for (const [k, v] of Object.entries(opts.headers || {})) {
    if (v == null || v === '') continue;
    args.push('-H', `${k}: ${v}`);
  }

  if (bodyFile) {
    args.push('--data-binary', `@${bodyFile}`);
  }

  const text = await new Promise<string>((resolve, reject) => {
    const child = spawn(curlBin(), args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => {
      out += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      err += d.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0 && !out) {
        reject(new Error(`curl exit ${code}: ${err.slice(0, 400)}`));
        return;
      }
      resolve(out);
    });
  });

  let headers = '';
  try {
    headers = fs.readFileSync(hdrFile, 'utf8');
  } catch {
    /* ignore */
  }

  try {
    if (bodyFile) fs.unlinkSync(bodyFile);
    fs.unlinkSync(hdrFile);
  } catch {
    /* ignore */
  }

  const statusMatch = headers.match(/HTTP\/[\d.]+ (\d{3})/g);
  const lastStatus = statusMatch
    ? Number(statusMatch[statusMatch.length - 1].split(' ').pop())
    : 0;

  return { status: lastStatus || 0, text, headers };
}
