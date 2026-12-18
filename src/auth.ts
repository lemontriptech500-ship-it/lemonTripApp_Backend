import bcrypt from 'bcryptjs';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { Request, RequestHandler } from 'express';
import { env } from './config.js';
import { query } from './db.js';

export type Platform = 'app' | 'website';
export type AuthUser = { id: string; email: string | null; name: string; phone: string | null; platform?: Platform; sessionId?: string };
export type Account = Pick<AuthUser, 'id' | 'email' | 'name' | 'phone'> & {
  first_name: string;
  last_name: string | null;
  email_verified: boolean;
  phone_verified: boolean;
  account_status: 'pending' | 'disabled' | 'active';
};
type SessionUser = Pick<AuthUser, 'id'>;

const refreshSecret = env.JWT_REFRESH_SECRET ?? createHmac('sha256', env.JWT_SECRET).update('lemontrip-refresh-v1').digest('hex');
const accessTokenTtlSeconds = 15 * 60;
const refreshTokenTtlMs = 30 * 24 * 60 * 60 * 1000;

declare global {
  namespace Express {
    interface Request { user?: AuthUser; account?: Account }
  }
}

export function hashPassword(password: string) {
  return bcrypt.hash(password, 12);
}

export function verifyPassword(password: string, hash: string) {
  return bcrypt.compare(password, hash);
}

export function createToken(user: AuthUser) {
  return jwt.sign({ sub: user.id }, env.JWT_SECRET, { expiresIn: '7d' });
}

export function hashOpaqueToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

export async function createSession(user: SessionUser, platform: Platform, request: Request) {
  const refreshToken = randomBytes(48).toString('base64url');
  const expiresAt = new Date(Date.now() + refreshTokenTtlMs);
  const result = await query<{ id: string }>(
    `INSERT INTO user_sessions (user_id, platform, refresh_token_hash, device_id, device_name, user_agent, ip_address, expires_at) SELECT id, $2, $3, $4, $5, $6, $7, $8 FROM users WHERE id = $1 AND account_status = 'active' RETURNING id`,
    [user.id, platform, hashOpaqueToken(refreshToken), request.get('x-device-id')?.slice(0, 200) ?? null, request.get('x-device-name')?.slice(0, 200) ?? null, request.get('user-agent')?.slice(0, 500) ?? null, request.ip || null, expiresAt],
  );
  if (!result.rows[0]) return null;
  const sessionId = result.rows[0].id;
  const accessToken = jwt.sign({ sub: user.id, sid: sessionId, platform }, env.JWT_SECRET, { expiresIn: accessTokenTtlSeconds });
  return { accessToken, refreshToken, sessionId, expiresAt };
}

export function createAccessToken(userId: string, sessionId: string, platform: Platform) {
  return jwt.sign({ sub: userId, sid: sessionId, platform }, env.JWT_SECRET, { expiresIn: accessTokenTtlSeconds });
}

export const refreshSessionTtlMs = refreshTokenTtlMs;
export const refreshTokenSecret = refreshSecret;

export function getBearerToken(request: Request) {
  const header = request.header('authorization');
  return header?.startsWith('Bearer ') ? header.slice(7) : null;
}

export function inactiveAccount(status: string) {
  return status === 'pending'
    ? { code: 'ACCOUNT_PENDING', error: 'Verify your email before signing in.' }
    : { code: 'ACCOUNT_DISABLED', error: 'This account is unavailable. Contact support.' };
}

function authenticate(mode: 'required' | 'optional' | 'logout'): RequestHandler {
  return async (request, response, next) => {
    const token = getBearerToken(request);
    const unauthorized = (error: string) => mode === 'optional' ? next() : response.status(401).json({ error });
    delete request.user;
    delete request.account;
    if (!token) return unauthorized('Authentication required');
    let payload;
    try {
      payload = jwt.verify(token, env.JWT_SECRET);
    } catch {
      return unauthorized('Invalid or expired token');
    }
    if (typeof payload !== 'object' || !payload) return unauthorized('Invalid token');
    const id = payload.sub ?? payload.id;
    const sessionId = payload.sid;
    const platform = payload.platform === 'app' || payload.platform === 'website' ? payload.platform : undefined;
    if (typeof id !== 'string' || !id ||
        (sessionId !== undefined && (!platform || typeof sessionId !== 'string' || !sessionId))) {
      return unauthorized('Invalid token');
    }
    try {
      const result = await query<Account>(
        `SELECT id, email, name, phone, first_name, last_name, email_verified, phone_verified, account_status
         FROM users WHERE id = $1
         ${sessionId ? `AND EXISTS (
           SELECT 1 FROM user_sessions s WHERE s.user_id = users.id AND s.id = $2
           AND s.revoked_at IS NULL AND s.expires_at > now()
         )` : ''}`,
        sessionId ? [id, sessionId] : [id],
      );
      const account = result.rows[0];
      if (!account) return unauthorized('Account or session unavailable');
      if (account.account_status !== 'active' && mode !== 'logout') {
        return mode === 'optional' ? next() : response.status(403).json(inactiveAccount(account.account_status));
      }
      request.account = account;
      request.user = { id, email: account.email, name: account.name, phone: account.phone, platform, sessionId };
      return next();
    } catch (error) { return next(error); }
  };
}

export const requireAuth = authenticate('required');
export const optionalAuth = authenticate('optional');
// Still validate the token and session, but allow inactive owners to revoke it.
export const requireLogoutIdentity = authenticate('logout');
