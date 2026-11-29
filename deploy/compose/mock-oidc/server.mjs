// LOCAL / TEST ONLY mock OpenID Provider for Google + Apple sign-in (ENG-T3 Gate 3 / Gate 9). Zero dependencies.
// Per provider (`google`, `apple`) it publishes an issuer `${ISSUER_BASE}/<provider>` with discovery + JWKS, and a
// test-only minting endpoint that signs arbitrary ID-token claims with the provider's RS256 key:
//   GET  /<provider>/.well-known/openid-configuration
//   GET  /<provider>/jwks
//   POST /<provider>/mint   { claims: {...}, sign_with?: 'issuer' | 'rogue' }   -> { id_token }
// `iss`, `iat` and `exp` default to the issuer / now / now + 10 min when absent; tests override them to prove
// that wrong issuers, audiences, expiries and foreign signing keys are rejected. Keys live in memory only.
import { createServer } from 'node:http';
import { createPrivateKey, generateKeyPairSync, randomUUID, sign } from 'node:crypto';

const PORT = Number(process.env.PORT ?? '8090');
const ISSUER_BASE = (process.env.ISSUER_BASE ?? `http://localhost:${PORT}`).replace(/\/$/, '');
const PROVIDERS = ['google', 'apple'];

function keypair() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = randomUUID();
  return { privateKey, kid, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } };
}

const keys = Object.fromEntries(PROVIDERS.map((p) => [p, { issuer: keypair(), rogue: keypair() }]));

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function mint(provider, claims, signWith) {
  const key = keys[provider][signWith === 'rogue' ? 'rogue' : 'issuer'];
  const now = Math.floor(Date.now() / 1000);
  const payload = { iss: `${ISSUER_BASE}/${provider}`, iat: now, exp: now + 600, ...claims };
  const header = { alg: 'RS256', typ: 'JWT', kid: key.kid };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signature = sign(
    'RSA-SHA256',
    Buffer.from(input),
    createPrivateKey(key.privateKey.export({ format: 'pem', type: 'pkcs8' })),
  );
  return `${input}.${b64url(signature)}`;
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://mock');
  if (url.pathname === '/healthz') return send(res, 200, { status: 'ok' });
  const [, provider, ...rest] = url.pathname.split('/');
  if (!PROVIDERS.includes(provider)) return send(res, 404, { error: 'unknown provider' });
  const route = rest.join('/');
  const issuer = `${ISSUER_BASE}/${provider}`;
  if (req.method === 'GET' && route === '.well-known/openid-configuration') {
    return send(res, 200, {
      issuer,
      jwks_uri: `${issuer}/jwks`,
      id_token_signing_alg_values_supported: ['RS256'],
    });
  }
  if (req.method === 'GET' && route === 'jwks') return send(res, 200, { keys: [keys[provider].issuer.jwk] });
  if (req.method === 'POST' && route === 'mint') {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 64 * 1024) req.destroy();
    });
    req.on('end', () => {
      try {
        const body = JSON.parse(raw || '{}');
        send(res, 200, { id_token: mint(provider, body.claims ?? {}, body.sign_with) });
      } catch {
        send(res, 400, { error: 'invalid JSON' });
      }
    });
    return undefined;
  }
  return send(res, 404, { error: 'not found' });
}).listen(PORT, () => console.log(`mock-oidc listening on :${PORT} (issuers ${ISSUER_BASE}/{google,apple})`));
