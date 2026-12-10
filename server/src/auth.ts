import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { one } from './db.js';
import { REPO_ROOT } from './paths.js';

const DATA_DIR = process.env.DATA_DIR || path.join(REPO_ROOT, 'data');

function loadSecret(): string {
  if (process.env.APP_SECRET) return process.env.APP_SECRET;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const p = path.join(DATA_DIR, 'app-secret');
  if (!fs.existsSync(p)) {
    fs.writeFileSync(p, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  }
  return fs.readFileSync(p, 'utf8').trim();
}

const SECRET = loadSecret();
const TOKEN_TTL_MS = 1000 * 60 * 60 * 24 * 7;

function hmac(s: string): string {
  return crypto.createHmac('sha256', SECRET).update(s).digest('base64url');
}

export interface SessionUser {
  id: string;
  username: string;
  role: 'actor' | 'judge';
  displayName: string;
}

export function issueToken(userId: string): string {
  const payload = Buffer.from(
    JSON.stringify({ uid: userId, exp: Date.now() + TOKEN_TTL_MS }),
  ).toString('base64url');
  return `${payload}.${hmac(payload)}`;
}

export function verifyToken(token: string | undefined): string | null {
  if (!token) return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(hmac(payload)))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof data.exp !== 'number' || data.exp < Date.now()) return null;
    return data.uid;
  } catch {
    return null;
  }
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 32).toString('hex');
  return `scrypt:${salt}:${hash}`;
}

export function checkPassword(password: string, stored: string): boolean {
  const [scheme, salt, hash] = stored.split(':');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const actual = crypto.scryptSync(password, salt, 32);
  const expect = Buffer.from(hash, 'hex');
  return actual.length === expect.length && crypto.timingSafeEqual(actual, expect);
}

export async function getSessionUser(
  cookieHeader: string | undefined,
): Promise<SessionUser | null> {
  if (!cookieHeader) return null;
  const m = /(?:^|;\s*)arp_token=([^;]+)/.exec(cookieHeader);
  const uid = verifyToken(m ? decodeURIComponent(m[1]) : undefined);
  if (!uid) return null;
  return one<SessionUser>(
    `SELECT id, username, role, display_name AS "displayName" FROM users WHERE id = $1`,
    [uid],
  );
}
