import { createLocalJWKSet, createRemoteJWKSet, exportJWK, exportSPKI, generateKeyPair, SignJWT, UnsecuredJWT } from 'npm:jose@5.9.6';
import { publishedKeys, statusForAuthError, verifiedClaims } from './auth.ts';

const USER = 'd46d11e4-7e24-4a89-82e4-ce54e445fa83';
const SECRET = 'a-secret-of-at-least-thirty-two-characters';
const project = await generateKeyPair('ES256', { extractable: true });
const other = await generateKeyPair('ES256');
const jwk = await exportJWK(project.publicKey);
const keys = createLocalJWKSet({ keys: [{ ...jwk, alg: 'ES256', kid: 'k1' }] });

const claims = (exp = '1h') => new SignJWT({}).setSubject(USER).setExpirationTime(exp);
const es256 = (key = project.privateKey, exp?: string) => claims(exp).setProtectedHeader({ alg: 'ES256', kid: 'k1' }).sign(key);
const hs256 = (secret: string) => claims().setProtectedHeader({ alg: 'HS256' }).sign(new TextEncoder().encode(secret));

async function refused(token: string, secret = SECRET, from: Parameters<typeof verifiedClaims>[1] = keys): Promise<string> {
  try {
    await verifiedClaims(token, from, secret);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('accepted');
}

function assertEquals(actual: unknown, expected: unknown) {
  if (actual !== expected) throw new Error(`expected ${expected}, got ${actual}`);
}

Deno.test('a session signed with the project key is accepted', async () => {
  assertEquals((await verifiedClaims(await es256(), keys, '')).sub, USER);
});

Deno.test('a session signed with the project secret is accepted', async () => {
  assertEquals((await verifiedClaims(await hs256(SECRET), keys, SECRET)).sub, USER);
});

Deno.test('a token the project did not sign is refused as a 401', async () => {
  const signed = await es256();
  const [head, , signature] = signed.split('.');
  const changed = btoa(JSON.stringify({ sub: 'someone-else', exp: 9999999999 })).replace(/=+$/, '');
  const tokens = [
    new UnsecuredJWT({}).setSubject(USER).setExpirationTime('1h').encode(),
    await es256(other.privateKey),
    `${head}.${changed}.${signature}`,
    await hs256('another-secret-of-at-least-thirty-two-chars'),
    await hs256(await exportSPKI(project.publicKey)),
    'not.a.token',
    'nonsense',
  ];
  for (const token of tokens) assertEquals(statusForAuthError(await refused(token)), 401);
});

Deno.test('an HS256 token is refused when the project has no secret', async () => {
  assertEquals(statusForAuthError(await refused(await hs256(SECRET), '')), 500);
  const anonKey = await new SignJWT({ role: 'anon' }).setExpirationTime('1h').setProtectedHeader({ alg: 'HS256' })
    .sign(new TextEncoder().encode(SECRET));
  assertEquals(statusForAuthError(await refused(anonKey, '')), 401);
});

Deno.test('a token without a user, or past its expiry, is refused', async () => {
  const header = { alg: 'ES256', kid: 'k1' };
  assertEquals(await refused(await new SignJWT({}).setExpirationTime('1h').setProtectedHeader(header).sign(project.privateKey)), 'Invalid JWT');
  assertEquals(await refused(await new SignJWT({}).setSubject(USER).setProtectedHeader(header).sign(project.privateKey)), 'Invalid JWT');
  assertEquals(await refused(await es256(project.privateKey, '-1h')), 'JWT expired');
});

Deno.test('the provided keys are used first, and the fetched ones for a key they lack', async () => {
  const jwks = (kid: string) => JSON.stringify({ keys: [{ ...jwk, alg: 'ES256', kid }] });
  const unreachable = createRemoteJWKSet(new URL('http://127.0.0.1:1/jwks.json'));
  assertEquals((await verifiedClaims(await es256(), publishedKeys(jwks('k1'), unreachable), '')).sub, USER);
  assertEquals((await verifiedClaims(await es256(), publishedKeys(jwks('old'), keys), '')).sub, USER);
  assertEquals((await verifiedClaims(await es256(), publishedKeys(undefined, keys), '')).sub, USER);
  assertEquals(await refused(await es256(other.privateKey), SECRET, publishedKeys(jwks('k1'), keys)), 'Invalid JWT');
});

Deno.test('unreadable keys are a server error, never a sign-out', async () => {
  const unreachable = createRemoteJWKSet(new URL('http://127.0.0.1:1/jwks.json'));
  assertEquals(statusForAuthError(await refused(await es256(), SECRET, unreachable)), 500);
});
