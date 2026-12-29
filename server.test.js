const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { createServer } = require('../server');

let server;
let baseUrl;
let cookie;
const upstreamPayloads = {};

before(async () => {
  server = createServer({
    env: { APP_PASSWORD: 'test-private-password', OPENAI_API_KEY: 'test-openai-key', ANTHROPIC_API_KEY: 'test-anthropic-key' },
    fetchImpl: async (url, options) => {
      if (url.includes('openai.com')) {
        assert.equal(options.headers.Authorization, 'Bearer test-openai-key');
        upstreamPayloads.openai = JSON.parse(options.body);
        return Response.json({ output_text: 'Ответ GPT' });
      }
      assert.equal(options.headers['x-api-key'], 'test-anthropic-key');
      upstreamPayloads.anthropic = JSON.parse(options.body);
      return Response.json({ content: [{ type: 'text', text: 'Ответ Claude' }] });
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const loginResponse = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'test-private-password' })
  });
  assert.equal(loginResponse.status, 200);
  cookie = loginResponse.headers.get('set-cookie').split(';')[0];
});

after(async () => {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
});

test('serves the studio as HTML', async () => {
  const manifestResponse = await fetch(`${baseUrl}/manifest.webmanifest`);
  assert.equal(manifestResponse.status, 200);
  assert.match(manifestResponse.headers.get('content-type'), /application\/manifest\+json/);

  const loginPage = await fetch(baseUrl);
  assert.match(await loginPage.text(), /Закрытая студия/);
  const privatePdfWithoutSession = await fetch(`${baseUrl}/storyboard.pdf`);
  assert.match(privatePdfWithoutSession.headers.get('content-type'), /text\/html/);
  assert.match(await privatePdfWithoutSession.text(), /Закрытая студия/);

  const response = await fetch(baseUrl, { headers: { Cookie: cookie } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/html/);
  const html = await response.text();
  assert.match(html, /AI-помощник мультфильма/);
  assert.match(html, /apple-mobile-web-app-capable/);
  assert.match(html, /chatFiles/);
  assert.match(html, /recordChat/);
  assert.match(html, /voiceReplies/);
  assert.match(html, /toggleLocation/);
  assert.match(html, /shareLocation/);
  assert.match(html, /visibilitychange/);

  for (const [asset, contentType] of [
    ['/anime.html', /text\/html/],
    ['/storyboard.pdf', /application\/pdf/],
    ['/vendor/three.module.js', /text\/javascript/],
    ['/vendor/three.core.js', /text\/javascript/]
  ]) {
    const assetResponse = await fetch(`${baseUrl}${asset}`, { headers: { Cookie: cookie } });
    assert.equal(assetResponse.status, 200);
    assert.match(assetResponse.headers.get('content-type'), contentType);
    assert.equal(assetResponse.headers.get('cache-control'), 'private, no-store');
    const bytes = Buffer.from(await assetResponse.arrayBuffer());
    assert.ok(bytes.length > 0);
    if (asset.endsWith('.pdf')) assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
  }
});

test('browser script has valid JavaScript syntax', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(script, 'expected an inline browser script');
  assert.match(html, /data-v="chat"/);
  assert.match(html, /id="chatForm"/);
  assert.doesNotThrow(() => new Function(script[1]));
  const animatic = fs.readFileSync(path.join(__dirname, '..', 'anime.html'), 'utf8');
  const animaticScripts = [...animatic.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)];
  assert.ok(animaticScripts.length, 'expected animatic controls');
  for (const [, animaticScript] of animaticScripts) {
    const result = spawnSync(process.execPath, ['--input-type=module', '--check'], { input: animaticScript, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  assert.match(animatic, /Искра-хранительница/);
  assert.match(animatic, /WebGLRenderer/);
  assert.match(animatic, /new THREE\.PerspectiveCamera/);
  assert.match(animatic, /new THREE\.MeshStandardMaterial/);
  assert.match(animatic, /new THREE\.Points\(rainGeometry,rainMaterial\)/);
  assert.match(animatic, /new THREE\.PointsMaterial/);
  assert.match(animatic, /new URL\('\.\/vendor\/three\.module\.js', import\.meta\.url\)/);
  assert.match(animatic, /prefers-reduced-motion/);
  assert.match(animatic, /function scheduleRender/);
});

test('bundles the Three.js license and module graph for static hosting', () => {
  const vendorDir = path.join(__dirname, '..', 'vendor');
  for (const file of ['THREE-LICENSE.txt', 'three.module.js', 'three.core.js']) {
    assert.ok(fs.statSync(path.join(vendorDir, file)).size > 0, `${file} should be bundled`);
  }
  const moduleSource = fs.readFileSync(path.join(vendorDir, 'three.module.js'), 'utf8');
  assert.match(moduleSource, /from '\.\/three\.core\.js'/);
});

test('generates text with the selected OpenAI or Claude provider', async t => {
  for (const [provider, expected] of [['openai', 'Ответ GPT'], ['anthropic', 'Ответ Claude']]) {
    await t.test(provider, async () => {
      const response = await fetch(`${baseUrl}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ provider, prompt: 'Сделай мультфильм' })
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { text: expected });
    });
  }
});

test('sends valid image attachments to the selected vision model', async t => {
  const pngData = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
  for (const provider of ['openai', 'anthropic']) {
    await t.test(provider, async () => {
      const response = await fetch(`${baseUrl}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({
          provider,
          prompt: 'Что изображено?',
          attachments: [{ mimeType: 'image/png', data: pngData }]
        })
      });
      assert.equal(response.status, 200);
    });
  }
  assert.match(upstreamPayloads.openai.input[0].content[1].image_url, /^data:image\/png;base64,/);
  assert.deepEqual(upstreamPayloads.anthropic.messages[0].content[1], {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: pngData }
  });
});

test('rejects unsupported or invalid image attachments', async () => {
  for (const attachment of [
    { mimeType: 'image/heic', data: 'aGVsbG8=' },
    { mimeType: 'image/png', data: Buffer.from('not a PNG').toString('base64') }
  ]) {
    const response = await fetch(`${baseUrl}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ provider: 'openai', prompt: 'Опиши', attachments: [attachment] })
    });
    assert.equal(response.status, 400);
  }
});

test('rejects invalid providers and missing prompts', async () => {
  for (const body of [
    { provider: 'unknown', prompt: 'Hello' },
    { provider: 'openai', prompt: '  ' }
  ]) {
    const response = await fetch(`${baseUrl}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(body)
    });
    assert.equal(response.status, 400);
  }
});

test('requires a long private password and rejects wrong login', async () => {
  assert.throws(
    () => createServer({ env: { APP_PASSWORD: 'short' } }),
    /APP_PASSWORD/
  );
  const response = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'wrong-private-password' })
  });
  assert.equal(response.status, 401);
});

test('rejects malformed login bodies and cookies without crashing', async () => {
  for (const body of ['null', '[]']) {
    const response = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body
    });
    assert.equal(response.status, 400);
  }

  const response = await fetch(`${baseUrl}/api/auth/status`, {
    headers: { Cookie: 'mca_session=%ZZ' }
  });
  assert.equal(response.status, 401);
});

test('requires secure cookies for non-loopback listeners', async () => {
  assert.throws(
    () => createServer({ env: { APP_PASSWORD: 'test-private-password', HOST: '0.0.0.0' } }),
    /COOKIE_SECURE/
  );
  const secureServer = createServer({
    env: { APP_PASSWORD: 'test-private-password', HOST: '0.0.0.0', COOKIE_SECURE: 'true' }
  });
  await new Promise(resolve => secureServer.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${secureServer.address().port}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'test-private-password' })
    });
    assert.match(response.headers.get('set-cookie'), /; Secure(?:;|$)/);
  } finally {
    await new Promise((resolve, reject) => {
      secureServer.close(error => error ? reject(error) : resolve());
    });
  }
});

test('reports an unconfigured provider without making an upstream request', async t => {
  const unconfiguredServer = createServer({
    env: { APP_PASSWORD: 'test-private-password' },
    fetchImpl: async () => {
      throw new Error('Upstream should not be called');
    }
  });
  await new Promise(resolve => unconfiguredServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve, reject) => {
    unconfiguredServer.close(error => error ? reject(error) : resolve());
  }));
  const url = `http://127.0.0.1:${unconfiguredServer.address().port}`;
  const loginResponse = await fetch(`${url}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'test-private-password' })
  });
  const cookie = loginResponse.headers.get('set-cookie').split(';')[0];

  const statusResponse = await fetch(`${url}/api/status`, { headers: { Cookie: cookie } });
  assert.deepEqual(await statusResponse.json(), { openai: false, anthropic: false });

  const response = await fetch(`${url}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ provider: 'openai', prompt: 'Сделай мультфильм' })
  });
  assert.equal(response.status, 503);
});

test('a malformed request path gets 400 instead of crashing', async () => {
  const net = require('node:net');
  const reply = await new Promise((resolve, reject) => {
    let data = '';
    const socket = net.connect(server.address().port, '127.0.0.1', () => socket.end('GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
    socket.on('data', chunk => { data += chunk; }).on('end', () => resolve(data)).on('error', reject);
  });
  assert.match(reply, /^HTTP\/1\.1 400/);
});

test('animatic does not call a missing MathUtils.sin', () => {
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'anime.html'), 'utf8'), /MathUtils\.sin/);
});
