/**
 * auth.ts: who is calling an Edge Function, and the client it queries with.
 *
 * `authFromRequest` verifies the caller's session token itself, whatever the
 * gateway's `verify_jwt` setting is, so a function works the same either way:
 *   - ES256 and RS256, which Supabase Auth signs sessions with, against the
 *     project's published keys (see publishedKeys).
 *   - HS256, the project's older format, against JWT_SECRET.
 * Any other algorithm, and an HS256 token when no secret is set, is refused.
 *
 * `adminClient` bypasses RLS, so queries filter by the returned user id.
 * `userClient` doesn't: it sees what the caller may see.
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1';
import { createLocalJWKSet, createRemoteJWKSet, decodeJwt, decodeProtectedHeader, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'npm:jose@5.9.6';

export interface AuthResult {
  userId: string;
  token: string;
}

/**
 * The project's published keys: the copy Supabase gives every function, so most
 * requests need no fetch, then the Auth server for a key that copy lacks.
 */
export function publishedKeys(
  provided = Deno.env.get('SUPABASE_JWKS'),
  fetched: JWTVerifyGetKey = createRemoteJWKSet(new URL(`${Deno.env.get('SUPABASE_URL')}/auth/v1/.well-known/jwks.json`)),
): JWTVerifyGetKey {
  let local: JWTVerifyGetKey;
  try {
    local = createLocalJWKSet(JSON.parse(provided!));
  } catch {
    return fetched;
  }
  return async (header, token) => {
    try {
      return await local(header, token);
    } catch (err) {
      if (err instanceof errors.JWKSNoMatchingKey) return fetched(header, token);
      throw err;
    }
  };
}

// Our fault, not the caller's, so statusForAuthError must not make this a 401
const UNCHECKED = 'Could not check your session. Please try again.';
// What jose reports when the published keys can't be read, rather than the token
const KEYS_UNAVAILABLE = ['ERR_JOSE_GENERIC', 'ERR_JWKS_TIMEOUT', 'ERR_JWKS_INVALID'];

/** The token's claims once its signature and expiry check out; throws otherwise. */
export async function verifiedClaims(
  token: string,
  keys: JWTVerifyGetKey = publishedKeys(),
  secret: string = Deno.env.get('JWT_SECRET') || Deno.env.get('SUPABASE_JWT_SECRET') || '',
): Promise<JWTPayload> {
  let alg: string | undefined;
  let sub: string | undefined;
  try {
    alg = decodeProtectedHeader(token).alg;
    sub = decodeJwt(token).sub;
  } catch {
    throw new Error('Malformed JWT');
  }
  // The public anon key, which the site sends when nobody is signed in
  if (!sub) throw new Error('Invalid JWT');
  if (alg === 'HS256' && !secret) {
    console.error('authFromRequest: HS256 session, but JWT_SECRET is not set');
    throw new Error(UNCHECKED);
  }
  const required = { requiredClaims: ['exp', 'sub'] };
  try {
    if (alg === 'HS256') {
      const key = new TextEncoder().encode(secret);
      return (await jwtVerify(token, key, { ...required, algorithms: ['HS256'] })).payload;
    }
    // Refuses every other algorithm, 'none' included
    return (await jwtVerify(token, keys, { ...required, algorithms: ['ES256', 'RS256'] })).payload;
  } catch (err) {
    if (err instanceof errors.JWTExpired) throw new Error('JWT expired');
    if (err instanceof errors.JOSEError && !KEYS_UNAVAILABLE.includes(err.code)) throw new Error('Invalid JWT');
    console.error('authFromRequest: could not read the published keys:', err);
    throw new Error(UNCHECKED);
  }
}

/**
 * The caller's user id (the token's `sub`) and the raw token. Throws when the
 * Authorization header is missing or its token is not a signed-in user's.
 */
export async function authFromRequest(req: Request): Promise<AuthResult> {
  const authHeader = req.headers.get('authorization');
  if (!authHeader) throw new Error('Missing Authorization header');
  const token = authHeader.replace(/^Bearer /, '');
  if (!token) throw new Error('Malformed Authorization header: missing token');

  const claims = await verifiedClaims(token);
  if (claims.is_anonymous === true) throw new Error('Anonymous tokens not accepted');
  return { userId: claims.sub!, token };
}

/**
 * Create a Supabase client using the service-role key. Bypasses RLS, so
 * every query that touches user-owned data MUST filter by user_id from
 * `authFromRequest`.
 */
export function adminClient() {
  const url = Deno.env.get('SUPABASE_URL');
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !key) {
    throw new Error('Server config missing: SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');
  }
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/**
 * Create a Supabase client that acts as the caller, so row-level security
 * decides what it sees. `token` is the one `authFromRequest` returned.
 */
export function userClient(token: string) {
  const url = Deno.env.get('SUPABASE_URL');
  const key = Deno.env.get('SUPABASE_ANON_KEY');
  if (!url || !key) {
    throw new Error('Server config missing: SUPABASE_URL or SUPABASE_ANON_KEY');
  }
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
}

/**
 * Map a thrown error from `authFromRequest` to an HTTP status code.
 * Auth-related errors are 401; everything else is 500.
 */
export function statusForAuthError(message: string): number {
  return /Authorization|JWT|token|Anonymous|signature|alg/i.test(message)
    ? 401
    : 500;
}

