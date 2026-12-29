const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, timingSafeEqual } = require('node:crypto');

const INDEX_PATH = path.join(__dirname, 'index.html');
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_PROMPT_CHARS = 12000;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 3 * 1024 * 1024;
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const LOGIN_LIMIT = 5;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const PUBLIC_ASSETS = new Map([
  ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json; charset=utf-8']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']]
]);
const PRIVATE_ASSETS = new Map([
  ['/anime.html', ['anime.html', 'text/html; charset=utf-8']],
  ['/storyboard.pdf', ['storyboard.pdf', 'application/pdf']],
  ['/vendor/three.module.js', ['vendor/three.module.js', 'text/javascript; charset=utf-8']],
  ['/vendor/three.core.js', ['vendor/three.core.js', 'text/javascript; charset=utf-8']]
]);

const LOGIN_HTML = `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Приватный вход</title>
  <style>
    *{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#11131b;color:#f5f4fb;font:16px system-ui}form{width:min(360px,calc(100vw - 32px));background:#1b2030;border:1px solid #343b52;border-radius:16px;padding:24px}h1{font-size:22px;margin-top:0}label{display:block;margin:12px 0 6px}input{width:100%;background:#101522;color:white;border:1px solid #3a425b;border-radius:9px;padding:12px;font:inherit}button{width:100%;margin-top:14px;background:#7655d9;color:white;border:0;border-radius:10px;padding:12px;font-weight:700;cursor:pointer}#error{min-height:20px;color:#ff9eae}
  </style>
</head>
<body>
  <form id="login">
    <h1>Закрытая студия</h1>
    <label for="password">Пароль</label>
    <input id="password" type="password" autocomplete="current-password" minlength="12" required autofocus>
    <p id="error" aria-live="polite"></p>
    <button type="submit">Войти</button>
  </form>
  <script>
    document.getElementById('login').addEventListener('submit',async event=>{
      event.preventDefault();
      const password=document.getElementById('password').value;
      const error=document.getElementById('error');
      error.textContent='';
      const response=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password})});
      if(response.ok){location.replace('/');return}
      const data=await response.json().catch(()=>({error:'Не удалось войти'}));
      error.textContent=data.error||'Не удалось войти';
    });
  </script>
</body>
</html>`;

function sendJson(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  response.end(JSON.stringify(body));
}

async function readJson(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) {
      const error = new Error('Request body is too large');
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    const error = new Error('Request body must be valid JSON');
    error.statusCode = 400;
    throw error;
  }
}

function validateImageAttachments(attachments) {
  if (attachments === undefined) return [];
  if (!Array.isArray(attachments) || attachments.length > 3) {
    const error = new Error('Можно прикрепить не более трёх изображений');
    error.statusCode = 400;
    throw error;
  }

  let totalBytes = 0;
  return attachments.map(attachment => {
    const allowedTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);
    if (!attachment || !allowedTypes.has(attachment.mimeType) || typeof attachment.data !== 'string') {
      const error = new Error('Поддерживаются только изображения JPEG, PNG и WebP');
      error.statusCode = 400;
      throw error;
    }

    const { data, mimeType } = attachment;
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) {
      const error = new Error('Формат изображения не распознан');
      error.statusCode = 400;
      throw error;
    }
    const bytes = Buffer.from(data, 'base64');
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES || bytes.toString('base64') !== data) {
      const error = new Error('Изображение пустое или превышает лимит 2 МБ');
      error.statusCode = 400;
      throw error;
    }

    const validSignature = mimeType === 'image/png'
      ? bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
      : mimeType === 'image/jpeg'
        ? bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
        : bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP';
    if (!validSignature) {
      const error = new Error('Содержимое файла не соответствует формату изображения');
      error.statusCode = 400;
      throw error;
    }

    totalBytes += bytes.length;
    if (totalBytes > MAX_TOTAL_IMAGE_BYTES) {
      const error = new Error('Общий размер изображений не должен превышать 3 МБ');
      error.statusCode = 400;
      throw error;
    }
    return { mimeType, data };
  });
}

function extractText(provider, data) {
  if (provider === 'openai') {
    if (typeof data.output_text === 'string') return data.output_text;
    return (data.output || [])
      .flatMap(item => item.content || [])
      .filter(item => item.type === 'output_text')
      .map(item => item.text)
      .join('\n');
  }
  return (data.content || [])
    .filter(item => item.type === 'text')
    .map(item => item.text)
    .join('\n');
}

function createServer({ env = process.env, fetchImpl = fetch } = {}) {
  const password = env.APP_PASSWORD;
  if (typeof password !== 'string' || password.length < 12) {
    throw new Error('APP_PASSWORD must contain at least 12 characters');
  }
  const host = env.HOST || '127.0.0.1';
  const cookieSecure = env.COOKIE_SECURE === 'true';
  const loopbackHosts = new Set(['127.0.0.1', '::1', 'localhost']);
  if (!loopbackHosts.has(host) && !cookieSecure) {
    throw new Error('COOKIE_SECURE=true is required when HOST is not a loopback address');
  }
  const secureCookieAttribute = cookieSecure ? '; Secure' : '';

  const sessions = new Map();
  const loginAttempts = new Map();

  function parseCookies(header) {
    const cookies = {};
    for (const pair of (header || '').split(';')) {
      const separator = pair.indexOf('=');
      if (separator < 0) continue;
      const name = pair.slice(0, separator).trim();
      const value = pair.slice(separator + 1).trim();
      cookies[name] = value;
    }
    return cookies;
  }

  function authenticated(request) {
    const sessionId = parseCookies(request.headers.cookie).mca_session;
    const expiresAt = sessions.get(sessionId);
    if (!sessionId || !expiresAt) return false;
    if (expiresAt <= Date.now()) {
      sessions.delete(sessionId);
      return false;
    }
    return true;
  }

  function passwordsEqual(provided) {
    const providedBuffer = Buffer.from(provided);
    const passwordBuffer = Buffer.from(password);
    if (providedBuffer.length !== passwordBuffer.length) return false;
    return timingSafeEqual(providedBuffer, passwordBuffer);
  }

  function clientAddress(request) {
    return request.socket.remoteAddress || 'unknown';
  }

  return http.createServer(async (request, response) => {
    let url;
    try {
      url = new URL(request.url, 'http://localhost');
    } catch {
      sendJson(response, 400, { error: 'Неверный адрес запроса' });
      return;
    }

    const publicAsset = PUBLIC_ASSETS.get(url.pathname);
    if (request.method === 'GET' && publicAsset) {
      response.writeHead(200, {
        'Content-Type': publicAsset[1],
        'Cache-Control': 'public, max-age=3600',
        'X-Content-Type-Options': 'nosniff'
      });
      response.end(fs.readFileSync(path.join(__dirname, publicAsset[0])));
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/login') {
      let body;
      try {
        body = await readJson(request);
      } catch (error) {
        sendJson(response, error.statusCode || 400, { error: error.message });
        return;
      }

      const address = clientAddress(request);
      let attempts = loginAttempts.get(address);
      if (attempts && attempts.lockedUntil && attempts.lockedUntil <= Date.now()) {
        loginAttempts.delete(address);
        attempts = undefined;
      }
      if (attempts && attempts.lockedUntil > Date.now()) {
        sendJson(response, 429, { error: 'Слишком много попыток. Повтори вход позже.' });
        return;
      }

      if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.password !== 'string') {
        sendJson(response, 400, { error: 'Укажи пароль в JSON-запросе' });
        return;
      }

      if (!passwordsEqual(body.password)) {
        const next = attempts || { count: 0, lockedUntil: 0 };
        next.count += 1;
        if (next.count >= LOGIN_LIMIT) next.lockedUntil = Date.now() + LOGIN_LOCK_MS;
        loginAttempts.set(address, next);
        sendJson(response, 401, { error: 'Неверный пароль' });
        return;
      }

      loginAttempts.delete(address);
      const sessionId = randomBytes(32).toString('base64url');
      sessions.set(sessionId, Date.now() + SESSION_TTL_MS);
      response.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Set-Cookie': `mca_session=${sessionId}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL_MS / 1000}${secureCookieAttribute}`
      });
      response.end(JSON.stringify({ ok: true }));
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/logout') {
      const sessionId = parseCookies(request.headers.cookie).mca_session;
      sessions.delete(sessionId);
      response.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Set-Cookie': `mca_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureCookieAttribute}`
      });
      response.end(JSON.stringify({ ok: true }));
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/auth/status') {
      sendJson(response, authenticated(request) ? 200 : 401, { authenticated: authenticated(request) });
      return;
    }

    if (!authenticated(request)) {
      if (url.pathname.startsWith('/api/') && request.method !== 'GET') {
        sendJson(response, 401, { error: 'Требуется вход' });
        return;
      }
      if (url.pathname.startsWith('/api/') || request.method !== 'GET') {
        sendJson(response, 401, { error: 'Требуется вход' });
        return;
      }
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'"
      });
      response.end(LOGIN_HTML);
      return;
    }

    const privateAsset = PRIVATE_ASSETS.get(url.pathname);
    if (request.method === 'GET' && privateAsset) {
      response.writeHead(200, {
        'Content-Type': privateAsset[1],
        'Content-Disposition': url.pathname === '/storyboard.pdf'
          ? 'attachment; filename="iskra-storyboard.pdf"'
          : 'inline',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        ...(url.pathname.endsWith('.html') ? {
          'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'"
        } : {})
      });
      response.end(fs.readFileSync(path.join(__dirname, privateAsset[0])));
      return;
    }

    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'"
      });
      response.end(fs.readFileSync(INDEX_PATH));
      return;
    }

    if (request.method === 'GET' && url.pathname === '/api/status') {
      sendJson(response, 200, {
        openai: Boolean(env.OPENAI_API_KEY),
        anthropic: Boolean(env.ANTHROPIC_API_KEY)
      });
      return;
    }

    if (request.method !== 'POST' || url.pathname !== '/api/generate') {
      sendJson(response, 404, { error: 'Маршрут не найден' });
      return;
    }

    let body;
    try {
      body = await readJson(request);
    } catch (error) {
      sendJson(response, error.statusCode || 400, { error: error.message });
      return;
    }

    const { provider, prompt } = body || {};
    if (!['openai', 'anthropic'].includes(provider)) {
      sendJson(response, 400, { error: 'Выбери OpenAI или Claude' });
      return;
    }
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_PROMPT_CHARS) {
      sendJson(response, 400, { error: 'Запрос должен содержать текст до 12 000 символов' });
      return;
    }
    let attachments;
    try {
      attachments = validateImageAttachments(body.attachments);
    } catch (error) {
      sendJson(response, error.statusCode || 400, { error: error.message });
      return;
    }

    const apiKey = provider === 'openai' ? env.OPENAI_API_KEY : env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      sendJson(response, 503, { error: 'Для выбранной модели не настроен API-ключ на сервере' });
      return;
    }

    const isOpenAI = provider === 'openai';
    const endpoint = isOpenAI
      ? 'https://api.openai.com/v1/responses'
      : 'https://api.anthropic.com/v1/messages';
    const payload = isOpenAI
      ? {
          model: env.OPENAI_MODEL || 'gpt-4.1-mini',
          instructions: 'Ты — полезный соавтор мультфильма. Создавай оригинальный, ясный и пригодный к работе материал.',
          input: attachments.length
            ? [{
                role: 'user',
                content: [
                  { type: 'input_text', text: prompt },
                  ...attachments.map(image => ({
                    type: 'input_image',
                    image_url: `data:${image.mimeType};base64,${image.data}`
                  }))
                ]
              }]
            : prompt,
          max_output_tokens: 2000,
          store: false
        }
      : {
          model: env.ANTHROPIC_MODEL || 'claude-haiku-4-5-20251001',
          max_tokens: 2000,
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              ...attachments.map(image => ({
                type: 'image',
                source: { type: 'base64', media_type: image.mimeType, data: image.data }
              }))
            ]
          }]
        };
    const headers = isOpenAI
      ? { Authorization: `Bearer ${apiKey}` }
      : { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };

    try {
      const upstream = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(60000)
      });
      if (!upstream.ok) {
        sendJson(response, 502, {
          error: `AI-сервис вернул ошибку (${upstream.status}). Проверь API-ключ, баланс и настройки модели.`
        });
        return;
      }
      const data = await upstream.json();
      const text = extractText(provider, data);
      if (!text) {
        sendJson(response, 502, { error: 'AI-сервис не вернул текстовый ответ' });
        return;
      }
      sendJson(response, 200, { text });
    } catch (error) {
      const message = error.name === 'TimeoutError'
        ? 'AI-сервис не ответил за 60 секунд. Попробуй ещё раз.'
        : 'Не удалось связаться с AI-сервисом. Проверь подключение и повтори попытку.';
      sendJson(response, 502, { error: message });
    }
  });
}

if (require.main === module) {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (!match || process.env[match[1]] !== undefined) continue;
      let value = match[2].trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      process.env[match[1]] = value;
    }
  }
  if (!process.env.APP_PASSWORD || process.env.APP_PASSWORD.length < 12) {
    console.error('Запуск заблокирован: задайте APP_PASSWORD длиной не менее 12 символов.');
    process.exit(1);
  }
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || '127.0.0.1';
  createServer().listen(port, host, () => {
    console.log(`My Cartoon AI запущен: http://${host}:${port}`);
  });
}

module.exports = { createServer };
