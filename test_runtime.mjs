// 在真实 Workers 本地运行时验证静态资源路由、响应头与 D1 行为。
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { bindTestAdmin, TEST_TEXT_KEY } from './tests/helpers.mjs';

const testStorage = fileURLToPath(new URL(`./.wrangler/runtime-test-${crypto.randomUUID()}/`, import.meta.url));
mkdirSync(testStorage, { recursive: true });
// Windows 上 workerd 可能无法写入系统临时目录，统一使用项目内被忽略的目录。
if (process.platform === 'win32') {
  process.env.TEMP = testStorage;
  process.env.TMP = testStorage;
}
const { unstable_dev } = await import('wrangler');
const devOptions = {
  config: fileURLToPath(new URL('./wrangler.toml', import.meta.url)),
  ip: '127.0.0.1',
  port: 0,
  local: true,
  persist: true,
  persistTo: testStorage,
  logLevel: 'error',
  vars: {
    ADMIN_API_TOKEN: 'runtime-test-admin',
    ADMIN_ORIGIN: 'https://admin.runtime.test',
    FILE_SECRET: 'runtime-test-signing-secret',
    TEXT_ENCRYPTION_KEY: TEST_TEXT_KEY,
    TG_BOT_TOKEN: '',
    TG_CHAT_ID: '',
  },
  experimental: {
    disableExperimentalWarning: true,
    disableDevRegistry: true,
    watch: false,
    d1Databases: [{ binding: 'fcb_db', database_name: 'runtime-test', database_id: 'runtime-test' }],
  },
};
const worker = await unstable_dev(fileURLToPath(new URL('./src/worker.js', import.meta.url)), devOptions);

try {
  const home = await worker.fetch('/');
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-type'), /text\/html/);
  assert.ok(home.headers.get('content-security-policy'), '首页必须经过 Worker 添加安全响应头');
  await home.text();

  const navigation = { 'Sec-Fetch-Mode': 'navigate', Accept: 'text/html' };
  // 显式跟随静态页规范化跳转，避免 unstable_dev 自动重定向复用原始 URL 头。
  for (const path of ['/legacy', '/legacy/']) {
    let response = await worker.fetch(path, { headers: navigation, redirect: 'manual' });
    if (response.status >= 300 && response.status < 400) {
      const target = new URL(response.headers.get('location'), 'https://runtime.test' + path);
      assert.equal(target.pathname, '/legacy', path + ' 应跳转到规范兼容入口');
      await response.text();
      response = await worker.fetch(target.pathname, { headers: navigation, redirect: 'manual' });
    }
    assert.equal(response.status, 200, path + ': ' + response.headers.get('location'));
    assert.match(response.headers.get('content-type'), /text\/html/);
    assert.ok(response.headers.get('content-security-policy'));
    assert.match(await response.text(), /src="\/legacy\.js"/, '兼容入口不能回退到现代版 SPA');
  }
  for (const path of ['/legacy.css', '/legacy.js']) {
    const response = await worker.fetch(path);
    assert.equal(response.status, 200);
    assert.doesNotMatch(response.headers.get('content-type'), /text\/html/);
    await response.text();
  }
  const health = await worker.fetch('/api/health', { headers: navigation });
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true, 'API 导航请求不得被 SPA 回退覆盖');
  const missing = await worker.fetch('/api/not-found', { headers: navigation });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error, 'Not Found');
  const denied = await worker.fetch('/file/missing', { headers: navigation });
  assert.equal(denied.status, 403, '浏览器下载导航必须经过文件鉴权');
  await denied.text();

  const create = await worker.fetch('/api/share', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'text', text: 'Workers runtime test', password: 'test-password', download_limit: 1,
    }),
  });
  assert.equal(create.status, 200);
  const { code } = await create.json();
  assert.match(code, /^[A-Z0-9]{8}$/);
  const legacy = await worker.fetch(`/api/share/${code}/claim`, { method: 'POST' });
  assert.equal(legacy.status, 400, '旧客户端缺少幂等头时必须拒绝');
  await legacy.text();
  const noPassword = await worker.fetch(`/api/share/${code}/claim`, {
    method: 'POST', headers: { 'Idempotency-Key': crypto.randomUUID() },
  });
  assert.equal(noPassword.status, 401);
  await noPassword.text();
  const id = crypto.randomUUID();
  const claims = await Promise.all([1, 2].map(() => worker.fetch(`/api/share/${code}/claim`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': id },
    body: JSON.stringify({ password: 'test-password' }),
  })));
  assert.deepEqual(claims.map(r => r.status).sort(), [200, 200], '相同 key 并发取件必须复用回执');
  for (const response of claims) {
    const body = await response.json();
    if (response.ok) assert.equal(body.text, 'Workers runtime test');
  }
  const other = await worker.fetch(`/api/share/${code}/claim`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
    body: JSON.stringify({ password: 'test-password' }),
  });
  assert.equal(other.status, 410, '不同 key 不得绕过次数限制');
  await other.text();
  const replay = await worker.fetch(`/api/share/${code}/claim`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': id },
    body: JSON.stringify({ password: 'test-password' }),
  });
  assert.equal(replay.status, 200, '次数用尽后，同一请求仍可重试');
  assert.equal((await replay.json()).text, 'Workers runtime test');
  const badType = await worker.fetch('/api/share', {
    method: 'POST', headers: { 'Content-Type': 'invalid' }, body: 'bad',
  });
  assert.equal(badType.status, 415);
  await badType.text();
  const large = await worker.fetch('/api/share', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'a'.repeat(222 * 1024 + 1) }),
  });
  assert.equal(large.status, 413);
  await large.text();
  for (const method of ['GET', 'OPTIONS']) {
    const publicResponse = await worker.fetch('/api/health', {
      method, headers: { Origin: 'https://cross-origin.test' },
    });
    assert.equal(publicResponse.headers.get('Access-Control-Allow-Origin'), null);
    await publicResponse.text();
  }
  const newShare = await worker.fetch('/api/share', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'distinct-key race', download_limit: 1 }),
  });
  const newCode = (await newShare.json()).code;
  const distinct = await Promise.all([1, 2].map(() => worker.fetch(`/api/share/${newCode}/claim`, {
    method: 'POST', headers: { 'Idempotency-Key': crypto.randomUUID() },
  })));
  assert.deepEqual(distinct.map(r => r.status).sort(), [200, 410]);
  for (const response of distinct) await response.text();
  const form = new FormData();
  form.set('text', '真实表单中文 🔐');
  form.set('password', 'form-password');
  // Node 与 Wrangler 的 FormData 实现不同，传入实际 multipart 字节及匹配的媒体类型。
  const sendForm = async (path, body, headers = {}) => {
    const encoded = new Request('https://runtime.test' + path, { method: 'POST', body });
    return worker.fetch(path, { method: 'POST', body: await encoded.arrayBuffer(),
      headers: { 'Content-Type': encoded.headers.get('Content-Type'), ...headers } });
  };
  const formCreate = await sendForm('/api/share', form);
  assert.equal(formCreate.status, 200, await formCreate.clone().text());
  const formCode = (await formCreate.json()).code;
  const passwordForm = new FormData();
  passwordForm.set('password', 'form-password');
  const formClaim = await sendForm(`/api/share/${formCode}/claim`, passwordForm, {
    'Idempotency-Key': crypto.randomUUID(),
  });
  assert.equal(formClaim.status, 200, await formClaim.clone().text());
  assert.equal((await formClaim.json()).text, '真实表单中文 🔐');

  const adminCall = (method, path, body, headers = {}) => worker.fetch(path, {
    method, headers: { Origin: 'https://admin.runtime.test', 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const admin = await bindTestAdmin(adminCall, 'runtime-test-admin', 'https://admin.runtime.test');
  const locked = await adminCall('POST', '/api/admin/login', { code: 'runtime-test-admin' });
  assert.equal(locked.status, 401);
  await locked.text();
  const logout = await adminCall('POST', '/api/admin/logout', {}, { Cookie: admin.cookie });
  assert.equal(logout.status, 200);
  await logout.text();
  const loggedOut = await adminCall('GET', '/api/admin/stats', undefined, { Cookie: admin.cookie });
  assert.equal(loggedOut.status, 401);
  await loggedOut.text();
  const options = await adminCall('POST', '/api/admin/passkey/login/options', {});
  assert.equal(options.status, 200);
  const challengeCookie = options.headers.get('set-cookie').split(';')[0];
  const loginStart = await options.json();
  const loginBody = {
    challengeId: loginStart.challengeId,
    response: admin.key.authenticate(loginStart.options, 'https://admin.runtime.test'),
  };
  const logins = await Promise.all([1, 2].map(() => adminCall('POST', '/api/admin/passkey/login/verify',
    loginBody, { Cookie: challengeCookie })));
  assert.deepEqual(logins.map(r => r.status).sort(), [200, 400], '真实 D1 挑战只能消费一次');
  let sessionCookie;
  for (const response of logins) {
    if (response.ok) sessionCookie = response.headers.get('set-cookie').split(';')[0];
    await response.text();
  }
  const stats = await adminCall('GET', '/api/admin/stats', undefined, { Cookie: sessionCookie });
  assert.equal(stats.status, 200);
  await stats.text();
  const recoveries = await Promise.all([1, 2].map(() =>
    adminCall('POST', '/api/admin/login', { code: admin.backupCode })));
  assert.deepEqual(recoveries.map(r => r.status).sort(), [200, 401], '真实 D1 备用码只能恢复一次');
  for (const response of recoveries) await response.text();
  const revoked = await adminCall('GET', '/api/admin/stats', undefined, { Cookie: sessionCookie });
  assert.equal(revoked.status, 401);
  await revoked.text();
  console.log('Workers runtime: routing, atomic claims, real WebAuthn signatures, API key lockout, concurrent challenge/recovery and session revocation passed.');
} finally {
  await worker.stop();
}

const downloads = await unstable_dev(
  fileURLToPath(new URL('./tests/telegram-runtime-worker.mjs', import.meta.url)), devOptions);
try {
  for (const mode of ['single', 'chunked']) {
    for (const [range, expected, contentRange] of [
      ['bytes=2-6', 'cdefg', 'bytes 2-6/10'],
      ['bytes=7-', 'hij', 'bytes 7-9/10'],
      ['bytes=-3', 'hij', 'bytes 7-9/10'],
    ]) {
      const response = await downloads.fetch(`/api/${mode}`, { headers: { Range: range } });
      assert.equal(response.status, 206);
      assert.equal(response.headers.get('Content-Range'), contentRange);
      assert.equal(response.headers.get('Content-Length'), String(expected.length),
        '真实 Workers 响应必须保留部分内容的准确长度');
      assert.equal(response.headers.get('Accept-Ranges'), 'bytes');
      assert.equal(response.headers.get('Content-Type'), 'application/octet-stream');
      assert.match(response.headers.get('Content-Disposition'), /^attachment;/);
      assert.equal(await response.text(), expected);
    }
    const invalid = await downloads.fetch(`/api/${mode}`, { headers: { Range: 'bytes=10-' } });
    assert.equal(invalid.status, 416);
    assert.equal(invalid.headers.get('Content-Range'), 'bytes */10');
    assert.equal(await invalid.text(), '');
    const head = await downloads.fetch(`/api/${mode}`, {
      method: 'HEAD', headers: { Range: 'bytes=999-' },
    });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('Content-Length'), '10');
    assert.equal(head.headers.get('Content-Range'), null);
    assert.equal(await head.text(), '');
    const full = await downloads.fetch(`/api/${mode}`);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('Content-Length'), '10');
    assert.equal(await full.text(), 'abcdefghij');
  }
  const empty = await downloads.fetch('/api/empty', { headers: { Range: 'bytes=0-' } });
  assert.equal(empty.status, 416);
  assert.equal(empty.headers.get('Content-Range'), 'bytes */0');
  assert.equal(await empty.text(), '');
  console.log('Workers runtime: Telegram single/chunked Range, Content-Length, 416, HEAD and pickup forwarding passed.');
} finally {
  await downloads.stop();
}

const maintenance = await unstable_dev(
  fileURLToPath(new URL('./tests/maintenance-runtime-worker.mjs', import.meta.url)), {
    ...devOptions,
    experimental: { ...devOptions.experimental,
      d1Databases: [{ binding: 'fcb_db', database_name: 'cleanup-test', database_id: 'cleanup-test' }],
    },
  });
try {
  const now = 1800000001000;
  const day = 24 * 60 * 60 * 1000;
  const reserve = async time => {
    const response = await maintenance.fetch(`/api/reserve?now=${time}`);
    assert.equal(response.status, 200);
    return response.json();
  };
  const raced = await Promise.all(Array.from({ length: 6 }, () => reserve(now)));
  assert.equal(raced.filter(r => r.acquired).length, 1);
  assert.ok(raced.every(r => r.nextRun === now + day));
  assert.equal((await reserve(now + day - 1)).acquired, false);
  assert.equal((await reserve(now + day)).acquired, true);
  console.log('Workers runtime: D1 globally reserves only one automatic cleanup per rolling 24 hours.');
} finally {
  await maintenance.stop();
}
