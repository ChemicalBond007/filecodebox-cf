import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import { parse } from 'acorn';
import worker from './src/worker.js';
import { memoryD1, TEST_TEXT_KEY } from './tests/helpers.mjs';

const html = readFileSync(new URL('./public/legacy.html', import.meta.url), 'utf8');
const script = readFileSync(new URL('./public/legacy.js', import.meta.url), 'utf8');
const MB = 1024 * 1024;
const origin = 'https://frontend.test';
const config = { name: '文件柜', subtitle: '测试兼容页', storage: 'CloudFlare-ImgBed (API)' };
const uploadResult = { id: 'uploaded-file', upload_token: 'test-upload-token' };
const shareResult = { code: 'ABCD2345', type: 'text', download_limit: 10 };

class Element {
  constructor(tag, attrs = {}) {
    this.tag = tag;
    this.attrs = attrs;
    this.value = '';
    this.className = attrs.class || '';
    this.disabled = Object.hasOwn(attrs, 'disabled');
    this.children = [];
  }
  get firstChild() { return this.children[0] || null; }
  appendChild(child) { this.children.push(child); return child; }
  removeChild(child) { this.children.splice(this.children.indexOf(child), 1); }
  setAttribute(name, value) { this.attrs[name] = value; }
  focus() { this.focused = true; }
  select() { this.selected = true; }
  scrollIntoView() { this.scrolled = true; }
  get content() { return this.children.map(child => child.tag === '#text' ? child.value : child.content).join(''); }
  set innerHTML(value) { throw new Error('Legacy UI must not render untrusted HTML: ' + value); }
}

function app({ files = false, storage = config.storage, hash = '', configure = true, transport,
  clipboard, modernEvents = false, secureRandom = false, supported = true } = {}) {
  const ids = new Map();
  for (const [, tag, attrsText] of html.matchAll(/<([a-z][a-z0-9]*)\b([^>]*)>/gi)) {
    const attrs = Object.fromEntries([...attrsText.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, key, value]) => [key, value]));
    if (attrs.id) ids.set(attrs.id, new Element(tag, attrs));
  }
  const el = id => {
    assert.ok(ids.has(id), 'HTML element exists: ' + id);
    return ids.get(id);
  };
  el('sendType').value = 'text';
  el('expireSel').value = '86400000';
  el('dlSel').value = '10';
  if (files) el('fileInput').files = [];
  const requests = [], all = [], jobs = [], events = {};
  let clock = Date.now();
  class FakeDate extends Date {
    constructor(value) { super(value === undefined ? clock : value); }
  }
  FakeDate.now = undefined;
  class XHR {
    constructor() {
      this.headers = {};
      this.readyState = 0;
      this.status = 0;
      this.responseText = '';
      if (files) this.upload = {};
      for (const name of ['onerror', 'onabort', 'ontimeout']) {
        if (modernEvents) this[name] = null;
        else Object.defineProperty(this, name, { get: () => undefined, set() { throw new Error('Unsupported IE8 event: ' + name); } });
      }
    }
    open(method, url, async) {
      assert.equal(async, true);
      this.method = method;
      this.url = new URL(url, origin);
      this.path = this.url.pathname;
    }
    setRequestHeader(name, value) { this.headers[name] = value; }
    send(body) {
      this.body = body;
      all.push(this);
      if (transport) jobs.push(Promise.resolve().then(() => transport(this)).then(async response => {
        this.respondRaw(response.status, await response.text());
      }));
      else requests.push(this);
    }
    respond(data, status = 200) { this.respondRaw(status, JSON.stringify(data)); }
    respondRaw(status, body) {
      this.status = status;
      this.responseText = body;
      this.readyState = 4;
      this.onreadystatechange();
    }
    fail() {
      this.respondRaw(0, '');
      if (this.onerror) this.onerror();
    }
    progress(fraction) { this.upload.onprogress({ lengthComputable: true, loaded: fraction * 100, total: 100 }); }
  }
  const window = { JSON: supported ? JSON : undefined, XMLHttpRequest: XHR };
  if (files) window.FormData = FormData;
  if (clipboard) window.clipboardData = clipboard;
  if (secureRandom) { window.msCrypto = crypto; window.Uint32Array = Uint32Array; }
  if (modernEvents) window.addEventListener = (name, handler) => { events[name] = handler; };
  else window.attachEvent = (name, handler) => { events[name.replace(/^on/, '')] = handler; };
  const location = { protocol: 'https:', host: 'frontend.test', hash };
  const document = {
    getElementById: el,
    createElement: tag => new Element(tag),
    createTextNode: value => ({ tag: '#text', value }),
  };
  // 主动移除 ES5+ 帮助方法，模拟旧 IE；不提供 fetch、Promise、TextEncoder、classList 等。
  const prelude = 'Array.prototype.forEach = Array.prototype.map = Array.prototype.filter = undefined;' +
    'Array.from = Object.assign = Object.entries = String.prototype.trim = undefined;';
  runInNewContext(prelude + script, { window, document, location, XMLHttpRequest: XHR, Date: FakeDate });
  function take(path) {
    const index = requests.findIndex(request => request.path === path);
    assert.notEqual(index, -1, 'Expected request: ' + path);
    return requests.splice(index, 1)[0];
  }
  if (configure && !transport && supported) take('/api/config').respond({ ...config, storage });
  return {
    el, take, all, requests, events, location, document,
    send() { assert.equal(el('sendForm').onsubmit(), false); },
    receive(code = 'abcd-2345') {
      el('codeInput').value = code;
      assert.equal(el('receiveForm').onsubmit(), false);
    },
    choose(file) {
      el('sendType').value = 'file';
      el('sendType').onchange();
      if (files) el('fileInput').files = file ? [file] : [];
    },
    advance(ms) { clock += ms; },
    async drain() { while (jobs.length) await Promise.all(jobs.splice(0)); },
  };
}

function assertUnlocked(a) {
  for (const id of ['sendBtn', 'sendType', 'textInput', 'fileInput', 'expireSel', 'dlSel', 'pwdInput']) {
    assert.equal(a.el(id).disabled, false, id + ' unlocked');
  }
}
function startClaim(a, meta = {}) {
  a.receive();
  a.take('/api/share/ABCD2345').respond(meta);
  return a.take('/api/share/ABCD2345/claim');
}

test('legacy resources parse as ES3 and do not depend on modern layout or scripts', () => {
  parse(script, { ecmaVersion: 3, allowReserved: false });
  assert.doesNotMatch(script, /\b(fetch|Promise|TextEncoder|randomUUID|classList|querySelector|localStorage)\b/);
  assert.match(html, /<!DOCTYPE html>/i);
  assert.match(html, /http-equiv="X-UA-Compatible" content="IE=edge"/);
  assert.match(html, /src="\/legacy.js"/);
  assert.doesNotMatch(html, /src="\/app.js"|<script[^>]*>[^<\s]|https?:\/\//);
  const css = readFileSync(new URL('./public/legacy.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /var\(--|display:\s*(flex|grid)|@import/);
  assert.match(readFileSync(new URL('./public/index.html', import.meta.url), 'utf8'), /href="\/legacy"/);
});

test('IE8-style DOM, XHR and hash events initialize without modern browser APIs', () => {
  const a = app();
  assert.equal(a.el('appName').content, config.name);
  assert.equal(a.document.title, config.name + ' · 兼容版');
  assert.equal(a.el('fileOption').disabled, true);
  assert.match(a.el('fileHint').content, /IE10/);
  assert.equal(a.el('sendBtn').disabled, false);
  assert.equal(a.el('receiveBtn').disabled, false);
  assert.equal(typeof a.events.hashchange, 'function');
  assert.ok(a.all[0].url.searchParams.get('_'));
  const unsupported = app({ supported: false });
  assert.equal(unsupported.el('sendBtn').disabled, true);
  assert.match(unsupported.el('sendStatus').content, /模式不受支持/);
});

test('text creation preserves options and produces a legacy share link without location.origin', () => {
  const a = app();
  a.el('textInput').value = '中文 😀\r\n<script>not HTML</script>';
  a.el('pwdInput').value = ' secret ';
  a.send();
  assert.equal(a.el('sendBtn').disabled, true);
  a.send();
  const request = a.take('/api/share');
  assert.equal(a.requests.length, 0, 'Duplicate submits do not create shares');
  assert.deepEqual(JSON.parse(request.body), {
    type: 'text', text: a.el('textInput').value, password: 'secret',
    expire_ms: '86400000', download_limit: '10',
  });
  assert.match(request.headers['Content-Type'], /application\/json/);
  request.respond(shareResult);
  assert.equal(a.el('resultCode').value, 'ABCD-2345');
  assert.equal(a.el('resultLink').value, origin + '/legacy#r/ABCD2345');
  assert.equal(a.el('sendResult').className, '');
  assertUnlocked(a);
  a.el('copyLink').onclick();
  assert.equal(a.el('resultLink').selected, true);
  assert.match(a.el('sendStatus').content, /Ctrl\+C/);
});

test('UTF-8 validation counts multibyte characters, surrogate pairs and unpaired surrogates', () => {
  const a = app({ configure: false });
  a.take('/api/config').respond({ ...config, maxTextBytes: 7 });
  a.el('textInput').value = '   \r\n';
  a.send();
  assert.match(a.el('sendStatus').content, /不能为空/);
  for (const value of ['中😀a', '😀😀', '\ud800中ab']) {
    a.el('textInput').value = value;
    a.send();
    assert.match(a.el('sendStatus').content, /文本过长/);
    assert.equal(a.requests.length, 0);
  }
  for (const value of ['中😀', '\ud800中a', '1234567']) {
    a.el('textInput').value = value;
    a.send();
    a.take('/api/share').respond(shareResult);
  }
});

test('file upload degrades explicitly; config failure does not prevent text sharing', () => {
  const old = app();
  old.choose();
  old.send();
  assert.match(old.el('sendStatus').content, /IE10/);
  assert.equal(old.requests.length, 0);
  const a = app({ files: true, configure: false });
  a.choose(new File(['test'], 'test.bin'));
  a.send();
  assert.match(a.el('sendStatus').content, /存储配置未加载/);
  a.take('/api/config').fail();
  assert.match(a.el('fileHint').content, /配置加载失败/);
  a.el('sendType').value = 'text';
  a.el('textInput').value = 'still works';
  a.send();
  a.take('/api/share').respond({ error: '<img onerror=alert(1)>' }, 503);
  assert.equal(a.el('sendStatus').content, '<img onerror=alert(1)>');
  assertUnlocked(a);
});

test('claim uses an idempotency header and retains it after lost responses and server failures', () => {
  for (const failure of ['network', 'server', 'invalid-json']) {
    const a = app({ modernEvents: true });
    const first = startClaim(a);
    const key = first.headers['Idempotency-Key'];
    assert.match(key, /^[A-Za-z0-9_-]{16,128}$/);
    a.receive();
    assert.equal(a.requests.length, 0, 'Concurrent receive is blocked');
    if (failure === 'network') first.fail();
    else if (failure === 'server') first.respond({ error: 'retry' }, 503);
    else first.respondRaw(200, '<invalid>');
    a.el('codeInput').onkeyup(); // 移动光标等未修改取件码的操作不能丢弃重试 key。
    a.receive();
    const retry = a.take('/api/share/ABCD2345/claim');
    assert.equal(retry.headers['Idempotency-Key'], key);
    assert.equal(a.requests.length, 0, 'Retry skips depleted metadata');
    retry.respond({ type: 'text', text: '<script>untrusted</script>' });
    const area = a.el('receiveOut').children[1];
    assert.equal(area.tag, 'textarea');
    assert.equal(area.value, '<script>untrusted</script>');
    assert.equal(area.readOnly, true);
    assert.equal(a.el('receiveStatus').content, '取件成功');
    const next = startClaim(a);
    assert.notEqual(next.headers['Idempotency-Key'], key);
  }
});

test('password prompt, wrong password, rate limit and expiry preserve server enforcement', () => {
  const a = app({ secureRandom: true });
  a.receive();
  a.take('/api/share/ABCD2345').respond({ has_password: true });
  assert.equal(a.requests.length, 0, 'No consumption before password entry');
  assert.equal(a.el('receivePwd').focused, true);
  a.el('receivePwd').value = 'wrong';
  const first = startClaim(a, { has_password: true });
  assert.deepEqual(JSON.parse(first.body), { password: 'wrong' });
  assert.match(first.headers['Idempotency-Key'], /^[a-f0-9]{32}$/);
  first.respond({ error: '密码错误' }, 401);
  a.el('receivePwd').value = 'correct';
  const second = startClaim(a, { has_password: true });
  assert.notEqual(second.headers['Idempotency-Key'], first.headers['Idempotency-Key']);
  second.respond({ error: '密码尝试过于频繁' }, 429);
  a.receive();
  a.take('/api/share/ABCD2345').respond({ error: '该分享已过期' }, 410);
  assert.match(a.el('receiveStatus').content, /已过期/);
  assert.equal(a.el('receiveBtn').disabled, false);
});

test('retry key expires, changes with the code, and preserves the original password on an uncertain retry', () => {
  const a = app();
  a.el('receivePwd').value = 'first-password';
  const first = startClaim(a);
  first.fail();
  a.el('receivePwd').value = 'edited-without-event';
  a.receive();
  const retry = a.take('/api/share/ABCD2345/claim');
  assert.deepEqual(JSON.parse(retry.body), { password: 'first-password' });
  retry.fail();
  a.advance(10 * 60 * 1000);
  const afterExpiry = startClaim(a);
  assert.notEqual(afterExpiry.headers['Idempotency-Key'], first.headers['Idempotency-Key']);
  afterExpiry.fail();
  a.receive('EFGH-6789');
  a.take('/api/share/EFGH6789').respond({});
  assert.notEqual(a.take('/api/share/EFGH6789/claim').headers['Idempotency-Key'], afterExpiry.headers['Idempotency-Key']);
});

test('hash links work on initial load and attachEvent; file names and errors are never HTML', () => {
  const a = app({ hash: '#r/abcd-2345' });
  assert.equal(a.el('receiveCard').scrolled, true);
  a.take('/api/share/ABCD2345').respond({});
  a.take('/api/share/ABCD2345/claim').respond({
    type: 'file', file_name: '<svg onload=alert(1)>', file_size: 1024,
    url: '/file/test-key?c=ABCD2345&t=test-token',
  });
  const [name, link] = a.el('receiveOut').children.slice(1);
  assert.match(name.content, /<svg onload=alert\(1\)>/);
  assert.equal(link.href, '/file/test-key?c=ABCD2345&t=test-token');
  a.location.hash = '#r/EFGH-6789';
  a.events.hashchange();
  assert.ok(a.take('/api/share/EFGH6789'));
  for (const url of ['javascript:alert(1)', '//evil.test/file/key', 'https://evil.test/file/key']) {
    const b = app();
    startClaim(b).respond({ type: 'file', url });
    assert.equal(b.el('receiveOut').children.length, 1, 'Only the empty text node remains');
    assert.match(b.el('receiveStatus').content, /响应无效/);
  }
});

test('IE clipboard support is optional and permission denial falls back to manual selection', () => {
  for (const allowed of [true, false]) {
    const copied = [];
    const a = app({ clipboard: { setData(format, value) { copied.push({ format, value }); return allowed; } } });
    startClaim(a).respond({ type: 'text', text: 'copy me' });
    const [area, button] = a.el('receiveOut').children.slice(1);
    assert.equal(area.tag, 'textarea');
    button.onclick();
    assert.deepEqual(copied, [{ format: 'Text', value: 'copy me' }]);
    assert.equal(area.selected, true);
    assert.match(a.el('receiveStatus').content, allowed ? /已复制/ : /Ctrl\+C/);
  }
});

test('IE10 FormData.append upload reports progress, locks controls and requires signed file credentials', () => {
  for (const storage of [config.storage, 'Telegram (Bot API)']) {
    const a = app({ files: true, storage });
    const file = new File(['test data'], '测试.bin', { type: 'application/octet-stream' });
    a.choose(file);
    assert.equal(a.el('filePane').className, '');
    a.send();
    const upload = a.take('/api/imgbed/upload');
    assert.equal(upload.headers['Content-Type'], undefined, 'Browser must set multipart boundary');
    assert.equal(upload.body.get('file').name, file.name);
    upload.progress(0.5);
    assert.match(a.el('sendStatus').content, /50%/);
    upload.upload.onload();
    assert.match(a.el('sendStatus').content, /等待存储确认/);
    assert.equal(a.el('sendType').disabled, true);
    upload.respond(uploadResult);
    const share = a.take('/api/share');
    const body = JSON.parse(share.body);
    assert.equal(body.file_key, uploadResult.id);
    assert.equal(body.upload_token, uploadResult.upload_token);
    assert.equal(body.file_name, file.name);
    assert.equal(body.file_size, file.size);
    share.respond({ ...shareResult, type: 'file' });
    assertUnlocked(a);
  }
  for (const failure of ['network', 'missing-token', 'malformed-json', 'server']) {
    const a = app({ files: true });
    a.choose(new File(['test'], 'test.bin'));
    a.send();
    const upload = a.take('/api/imgbed/upload');
    if (failure === 'network') upload.fail();
    else if (failure === 'missing-token') upload.respond({ id: 'unsigned-file' });
    else if (failure === 'malformed-json') upload.respondRaw(200, '<html>');
    else upload.respond({ error: 'storage failed' }, 502);
    assert.equal(a.requests.length, 0);
    assertUnlocked(a);
    assert.equal(a.el('sendStatus').className, 'error');
  }
});

test('Telegram large files upload sequential signed chunks then merge before share creation', () => {
  const a = app({ files: true, storage: 'Telegram (Bot API)' });
  const file = new File([new Uint8Array(21 * MB)], 'large.bin');
  a.choose(file);
  a.send();
  a.take('/api/chunk/init').respond({ chunkSize: 10 * MB });
  for (let index = 0; index < 3; index++) {
    const part = a.take('/api/chunk/upload');
    assert.equal(part.body.get('index'), String(index));
    assert.equal(part.body.get('fileName'), 'large.bin.part00' + index);
    assert.equal(part.body.get('file').size, index < 2 ? 10 * MB : MB);
    assert.equal(a.requests.length, 0, 'Only one in-flight chunk');
    part.progress(0.5);
    assert.match(a.el('sendStatus').content, new RegExp('分片 ' + (index + 1) + '/3'));
    part.respond({ success: true, fileId: 'part-' + index, size: part.body.get('file').size,
      fileName: part.body.get('fileName'), chunkToken: 'signed-' + index });
  }
  const merge = a.take('/api/chunk/merge');
  const body = JSON.parse(merge.body);
  assert.equal(body.totalChunks, 3);
  assert.deepEqual(body.chunks.map(chunk => chunk.chunkToken), ['signed-0', 'signed-1', 'signed-2']);
  assert.equal(a.el('sendBtn').disabled, true);
  merge.respond(uploadResult);
  a.take('/api/share').respond({ ...shareResult, type: 'file' });
  assertUnlocked(a);
});

test('invalid chunk configuration, unavailable slicing and unsigned chunks fail without share creation', () => {
  for (const chunkSize of [0, -1, 1.5, '20', null]) {
    const a = app({ files: true, storage: 'Telegram (Bot API)' });
    a.choose({ name: 'large.bin', size: 21 * MB, slice() {} });
    a.send();
    a.take('/api/chunk/init').respond({ chunkSize });
    assertUnlocked(a);
    assert.match(a.el('sendStatus').content, /分片大小/);
    assert.equal(a.requests.length, 0);
  }
  const a = app({ files: true, storage: 'Telegram (Bot API)' });
  a.choose({ name: 'large.bin', size: 21 * MB });
  a.send();
  assert.match(a.el('sendStatus').content, /不支持大文件分片/);
  assertUnlocked(a);
  a.choose({ name: 'large.bin', size: 21 * MB, msSlice() { return new Blob(['part']); } });
  a.send();
  a.take('/api/chunk/init').respond({ chunkSize: 20 * MB });
  a.take('/api/chunk/upload').respond({ success: true, fileId: 'unsigned' });
  assert.match(a.el('sendStatus').content, /响应无效/);
  assert.equal(a.requests.length, 0);
  assertUnlocked(a);
});

test('legacy frontend interoperates with real encrypted shares, passwords, limits and lost-response retries', async () => {
  const database = memoryD1();
  const env = { fcb_db: database, TEXT_ENCRYPTION_KEY: TEST_TEXT_KEY, FILE_SECRET: 'legacy-test-secret' };
  let dropClaim = true;
  const a = app({ transport: async xhr => {
    const response = await worker.fetch(new Request(xhr.url, {
      method: xhr.method, headers: xhr.headers, body: xhr.body,
    }), env, { waitUntil() {} });
    if (dropClaim && xhr.path.endsWith('/claim') && response.status === 200) {
      dropClaim = false;
      await response.text();
      return new Response('lost response', { status: 502 });
    }
    return response;
  } });
  try {
    await a.drain();
    a.el('textInput').value = '真实加密正文 😀';
    a.el('pwdInput').value = 'test-password';
    a.el('dlSel').value = '1';
    a.send();
    await a.drain();
    const code = a.el('resultCode').value.replace('-', '');
    assert.match(code, /^[A-Z0-9]{8}$/);
    a.el('receivePwd').value = 'test-password';
    a.receive(code);
    await a.drain();
    assert.equal(a.el('receiveStatus').className, 'error');
    const firstClaim = a.all.find(xhr => xhr.path.endsWith('/claim'));
    a.receive(code);
    await a.drain();
    assert.equal(a.el('receiveStatus').content, '取件成功');
    assert.equal(a.el('receiveOut').children[1].value, '真实加密正文 😀');
    const claims = a.all.filter(xhr => xhr.path.endsWith('/claim'));
    assert.equal(claims.length, 2);
    assert.equal(claims[1].headers['Idempotency-Key'], firstClaim.headers['Idempotency-Key']);
    a.receive(code);
    await a.drain();
    assert.match(a.el('receiveStatus').content, /取件上限/);
    const row = database.prepare('SELECT downloads, text_content FROM shares WHERE code = ?').bind(code).first();
    assert.equal(row.downloads, 1);
    assert.doesNotMatch(row.text_content, /真实加密正文/);
  } finally { database.close(); }
});

test('Pages build explicitly includes legacy assets without changing pickup output', async () => {
  await import('./scripts/build-pages.mjs');
  const output = new URL('./.wrangler/pages-dist/', import.meta.url);
  assert.deepEqual(readdirSync(output).sort(), [
    '_headers', '_routes.json', '_worker.js', 'app.js', 'index.html', 'legacy.css', 'legacy.html', 'legacy.js', 'styles.css',
  ]);
  for (const name of ['legacy.html', 'legacy.css', 'legacy.js']) {
    assert.equal(readFileSync(new URL(name, output), 'utf8'), readFileSync(new URL('./public/' + name, import.meta.url), 'utf8'));
  }
  assert.doesNotMatch(readFileSync(new URL('./scripts/build-pickup.mjs', import.meta.url), 'utf8'), /legacy/);
});
