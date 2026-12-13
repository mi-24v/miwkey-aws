const assert = require('node:assert/strict');
const { createHmac, randomUUID } = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const { checkServerIdentity } = require('node:tls');
const { setTimeout: wait } = require('node:timers/promises');

const secret = process.env.NOTIFICATION_EXTENSION_SECRET;
const origin = new URL(process.env.NOTIFICATION_EXTENSION_URL);
const health = new URL('/healthz', origin);
const collection = new URL('/api/v1/notifications', origin);
const id = `extension-smoke-${randomUUID()}`;
const userId = `extension-smoke-${randomUUID()}`;
const item = new URL(`${collection.pathname}/${id}`, origin);
const list = new URL(collection);
list.searchParams.set('userId', userId);

function bearer() {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const iat = Math.floor(Date.now() / 1000);
  const claims = { iss: 'misskey', sub: 'notification-extension', iat, exp: iat + 60 };
  const unsigned = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(claims)}`;
  const signature = createHmac('sha256', secret).update(unsigned).digest('base64url');
  return `Bearer ${unsigned}.${signature}`;
}

function request(url, options = {}) {
  const { method = 'GET', authenticate = false, body, serverIdentity = checkServerIdentity } = options;
  const tls = url.protocol === 'https:';
  const client = tls ? https : http;
  const headers = {};
  const data = body === undefined ? undefined : JSON.stringify(body);
  if (authenticate) headers.Authorization = bearer();
  if (data !== undefined) {
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(data);
  }

  return new Promise((resolve, reject) => {
    const req = client.request(url, {
      method,
      headers,
      agent: tls ? new https.Agent({ rejectUnauthorized: true }) : new http.Agent(),
      checkServerIdentity: serverIdentity,
      signal: AbortSignal.timeout(5000),
    }, (res) => {
      res.setEncoding('utf8');
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(data);
  });
}

function expectStatus(result, expected, label) {
  assert.equal(result.status, expected, `${label}: HTTP ${result.status}, expected ${expected}`);
}

async function poll(label, check) {
  for (let attempt = 0; attempt < 10; attempt++) {
    if (await check()) return;
    await wait(500);
  }
  throw new Error(`${label}: expected state was not observed`);
}

async function main() {
  assert(secret && origin.protocol === 'https:', 'Missing extension secret or HTTPS URL');
  expectStatus(await request(health), 204, 'HTTPS health');
  console.log('PASS: HTTPS health (204)');

  const plain = new URL(health);
  plain.protocol = 'http:';
  plain.port = health.port || '443';
  try {
    const rejected = await request(plain);
    expectStatus(rejected, 400, 'Plain HTTP');
    assert(rejected.text.includes('Client sent an HTTP request to an HTTPS server'), 'Plain HTTP: expected a TLS listener rejection');
  } catch (error) {
    if (error.code !== 'ECONNRESET') throw error;
    expectStatus(await request(health), 204, 'HTTPS after plain HTTP reset');
  }
  console.log('PASS: plain HTTP rejected');

  await assert.rejects(request(health, {
    serverIdentity: (_name, cert) => checkServerIdentity('extension-smoke.invalid', cert),
  }), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }, 'Expected SAN mismatch');
  console.log('PASS: certificate name mismatch rejected');

  const auth = { authenticate: true };
  try {
    expectStatus(await request(collection, {
      ...auth, method: 'POST', body: { id, notifieeId: userId, type: 'test', createdAt: new Date().toISOString(), isRead: false },
    }), 201, 'Create');
    await poll('List', async () => {
      const result = await request(list, auth);
      expectStatus(result, 200, 'List');
      return (JSON.parse(result.text) ?? []).some((row) => row.id === id && row.notifieeId === userId);
    });
    await poll('Get by ID', async () => {
      const result = await request(item, auth);
      if (result.status === 404) return false;
      expectStatus(result, 200, 'Get by ID');
      return JSON.parse(result.text).id === id;
    });
    expectStatus(await request(item, { ...auth, method: 'PUT', body: { isRead: true } }), 200, 'Update');
    await poll('Updated value', async () => {
      const result = await request(item, auth);
      expectStatus(result, 200, 'Get updated value');
      return JSON.parse(result.text).isRead === true;
    });
    console.log('PASS: create, list, get by ID and update');
  } finally {
    try {
      await poll('Delete', async () => {
        const result = await request(item, { ...auth, method: 'DELETE' });
        return result.status === 204;
      });
      await poll('Get after delete', async () => (await request(item, auth)).status === 404);
      console.log('PASS: delete and subsequent GET (404)');
    } catch {
      throw new Error(`Cleanup unconfirmed for test notification ${id}`);
    }
  }
}

main().catch((error) => {
  const detail = error instanceof SyntaxError ? 'Invalid JSON response' : error.code ?? error.message;
  console.error(error.code === 'ERR_ASSERTION' ? error.message : detail);
  process.exitCode = 1;
});
