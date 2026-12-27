// 兼容 IE8+：ES3 语法、XHR 回调、普通 DOM；不依赖外部脚本或现代版 app.js。
(function () {
  'use strict';
  var sending = false;
  var receiving = false;
  var storage = '';
  var configReady = false;
  var maxTextBytes = 222 * 1024;
  var claimAttempt = null;
  var sequence = 0;
  var canUpload = !!window.FormData && typeof document.getElementById('fileInput').files !== 'undefined';

  function $(id) { return document.getElementById(id); }
  function now() { return new Date().getTime(); }
  function text(element, value) {
    while (element.firstChild) element.removeChild(element.firstChild);
    element.appendChild(document.createTextNode(String(value)));
  }
  function show(id, visible) { $(id).className = visible ? '' : 'hidden'; }
  function status(id, message, error) {
    $(id).className = error ? 'error' : '';
    text($(id), message);
  }
  function trim(value) { return value.replace(/^\s+|\s+$/g, ''); }
  function normalizeCode(value) { return value.toUpperCase().replace(/[^A-Z0-9]/g, ''); }
  function safeInteger(value) { return typeof value === 'number' && isFinite(value) && value > 0 && value <= 9007199254740991 && Math.floor(value) === value; }
  function fmtSize(value) {
    return value < 1024 ? value + ' B' : value < 1048576 ? (value / 1024).toFixed(1) + ' KB' : (value / 1048576).toFixed(2) + ' MB';
  }
  function utf8Length(value) {
    var size = 0, i, code, next;
    for (i = 0; i < value.length; i++) {
      code = value.charCodeAt(i);
      if (code < 128) size++;
      else if (code < 2048) size += 2;
      else if (code >= 0xD800 && code <= 0xDBFF && i + 1 < value.length) {
        next = value.charCodeAt(i + 1);
        if (next >= 0xDC00 && next <= 0xDFFF) { size += 4; i++; }
        else size += 3;
      } else size += 3;
    }
    return size;
  }

  function request(method, path, body, key, callback, progress) {
    var xhr = new XMLHttpRequest();
    var done = false;
    function finish(error, data) {
      if (done) return;
      done = true;
      callback(error, data);
    }
    try {
      // 避免旧版 IE 缓存 GET 元信息，导致取件状态过时。
      xhr.open(method, path + (method === 'GET' ? '?_=' + now() + '-' + (++sequence) : ''), true);
      if (!progress) xhr.setRequestHeader('Content-Type', 'application/json; charset=utf-8');
      if (key) xhr.setRequestHeader('Idempotency-Key', key);
      xhr.onreadystatechange = function () {
        if (xhr.readyState !== 4 || done) return;
        var data = null, code = 0;
        try { code = xhr.status; data = JSON.parse(xhr.responseText); } catch (ignore) { /* 交给统一错误处理 */ }
        if (code >= 200 && code < 300 && data && typeof data === 'object') finish(null, data);
        else finish({ status: code, message: (data && data.error) || (code ? '请求失败 (' + code + ')' : '网络异常，请重试') });
      };
      if (typeof xhr.onerror !== 'undefined') xhr.onerror = function () { finish({ status: 0, message: '网络异常，请重试' }); };
      if (typeof xhr.onabort !== 'undefined') xhr.onabort = function () { finish({ status: 0, message: '请求已取消，请重试' }); };
      if (typeof xhr.ontimeout !== 'undefined') xhr.ontimeout = function () { finish({ status: 0, message: '请求超时，请重试' }); };
      if (progress && xhr.upload) {
        xhr.upload.onprogress = function (event) {
          if (event.lengthComputable && event.total > 0) progress(Math.min(1, event.loaded / event.total));
        };
        xhr.upload.onload = function () { progress(1); };
      }
      xhr.send(progress ? body : body === null ? null : JSON.stringify(body));
    } catch (error) { finish({ status: 0, message: '无法发送请求，请检查浏览器和网络设置' }); }
  }
  function post(path, body, callback) { request('POST', path, body, '', callback); }

  function setSending(value) {
    sending = value;
    var ids = ['sendBtn', 'sendType', 'textInput', 'fileInput', 'expireSel', 'dlSel', 'pwdInput'], i;
    for (i = 0; i < ids.length; i++) $(ids[i]).disabled = value;
    text($('sendBtn'), value ? '处理中…' : '生成取件码');
  }
  function upload(file, callback) {
    if (storage !== 'Telegram (Bot API)' || file.size <= 20 * 1024 * 1024) {
      var form = new window.FormData();
      form.append('file', file);
      request('POST', '/api/imgbed/upload', form, '', callback, function (fraction) {
        status('sendStatus', fraction < 1 ? '正在上传：' + Math.floor(fraction * 100) + '%' : '数据已发送，等待存储确认…');
      });
      return;
    }
    var slice = file.slice || file.msSlice || file.webkitSlice;
    if (!slice) { callback({ message: '此浏览器不支持大文件分片，请使用现代浏览器上传' }); return; }
    post('/api/chunk/init', {}, function (error, config) {
      if (error) { callback(error); return; }
      if (!safeInteger(config.chunkSize)) { callback({ message: '无效的上传分片大小' }); return; }
      var index = 0;
      var chunks = [];
      var total = Math.ceil(file.size / config.chunkSize);
      function next() {
        if (index === total) {
          status('sendStatus', '正在合并分片…');
          post('/api/chunk/merge', { fileName: file.name, fileType: file.type || 'application/octet-stream', totalChunks: total, chunks: chunks }, callback);
          return;
        }
        var partName = file.name + '.part' + ('000' + index).slice(-3);
        var form = new window.FormData();
        form.append('file', slice.call(file, index * config.chunkSize, Math.min((index + 1) * config.chunkSize, file.size)));
        form.append('index', String(index));
        form.append('fileName', partName);
        request('POST', '/api/chunk/upload', form, '', function (error, data) {
          if (error) { callback(error); return; }
          if (!data.success || !data.chunkToken) { callback({ message: '分片上传响应无效，请重试' }); return; }
          chunks.push({ index: index, fileId: data.fileId, size: data.size, fileName: data.fileName, chunkToken: data.chunkToken });
          index++;
          next();
        }, function (fraction) {
          status('sendStatus', '分片 ' + (index + 1) + '/' + total + '：' + Math.floor(fraction * 100) + '%' + (fraction === 1 ? '，等待存储确认…' : ''));
        });
      }
      next();
    });
  }
  function send() {
    if (sending) return false;
    var type = $('sendType').value;
    var body = { type: type, expire_ms: $('expireSel').value, download_limit: $('dlSel').value, password: trim($('pwdInput').value) };
    var file;
    show('sendResult', false);
    if (type === 'text') {
      body.text = $('textInput').value;
      if (!trim(body.text)) { status('sendStatus', '文本内容不能为空', true); return false; }
      if (utf8Length(body.text) > maxTextBytes) { status('sendStatus', '文本过长（UTF-8 上限 ' + maxTextBytes + ' 字节）', true); return false; }
    } else {
      if (!canUpload) { status('sendStatus', '文件上传需要 IE10 或更新的浏览器', true); return false; }
      if (!configReady) { status('sendStatus', '存储配置未加载，请刷新页面后重试', true); return false; }
      file = $('fileInput').files[0];
      if (!file) { status('sendStatus', '请先选择文件', true); return false; }
    }
    setSending(true);
    status('sendStatus', '正在处理…');
    function finish(error, data) {
      setSending(false);
      if (error) { status('sendStatus', error.message, true); return; }
      $('resultCode').value = String(data.code).replace(/(.{4})(?=.)/g, '$1-');
      $('resultLink').value = location.protocol + '//' + location.host + '/legacy#r/' + data.code;
      text($('resultTip'), (data.expire_at ? '过期：' + new Date(data.expire_at).toLocaleString() : '永久有效') +
        ' · ' + (data.download_limit > 0 ? '可取 ' + data.download_limit + ' 次' : '取件次数不限'));
      show('sendResult', true);
      status('sendStatus', '已生成取件码');
    }
    function create() { post('/api/share', body, finish); }
    if (type === 'text') create();
    else upload(file, function (error, data) {
      if (error) { finish(error); return; }
      if (!data.id || !data.upload_token) { finish({ message: '存储后端未返回文件凭证' }); return; }
      body.file_key = data.id;
      body.upload_token = data.upload_token;
      body.file_name = file.name;
      body.file_type = file.type || 'application/octet-stream';
      body.file_size = file.size;
      status('sendStatus', '文件上传完成，正在生成取件码…');
      create();
    });
    return false;
  }

  // 幂等 key 仅用于区分取件尝试，不作为密码或访问凭证。老 IE 无加密随机 API 时用唯一性回退。
  function attemptKey() {
    var random = window.crypto || window.msCrypto;
    if (random && random.getRandomValues && window.Uint32Array) {
      var values = new window.Uint32Array(4), parts = [], i;
      random.getRandomValues(values);
      for (i = 0; i < values.length; i++) parts.push(('00000000' + values[i].toString(16)).slice(-8));
      return parts.join('');
    }
    return 'legacy-' + now().toString(36) + '-' + (++sequence) + '-' + Math.random().toString(36).slice(2) + '-' + Math.random().toString(36).slice(2);
  }
  function setReceiving(value) {
    receiving = value;
    $('codeInput').disabled = $('receivePwd').disabled = $('receiveBtn').disabled = value;
    text($('receiveBtn'), value ? '取件中…' : '取件');
  }
  function receive() {
    if (receiving) return false;
    var code = normalizeCode($('codeInput').value);
    if (!code) { status('receiveStatus', '请输入取件码', true); return false; }
    var retry = claimAttempt && claimAttempt.code === code && now() - claimAttempt.started < 10 * 60 * 1000;
    if (!retry) claimAttempt = null;
    setReceiving(true);
    text($('receiveOut'), '');
    status('receiveStatus', '取件中…');
    function finish(error, data) {
      setReceiving(false);
      if (error) {
        if (/^(400|401|403|404|410|413|415|429)$/.test(String(error.status))) claimAttempt = null;
        status('receiveStatus', error.message, true);
        return;
      }
      if (data.type === 'text') {
        var area = document.createElement('textarea');
        area.rows = 8;
        area.readOnly = true;
        area.value = data.text;
        area.setAttribute('aria-label', '取件文本');
        $('receiveOut').appendChild(area);
        var button = document.createElement('button');
        button.type = 'button';
        text(button, '复制文本');
        button.onclick = function () { copy(area, 'receiveStatus'); };
        $('receiveOut').appendChild(button);
      } else if (data.type === 'file' && /^\/file\/[^?#]+\?/.test(data.url || '')) {
        var name = document.createElement('p');
        text(name, (data.file_name || 'file') + ' · ' + fmtSize(data.file_size || 0));
        $('receiveOut').appendChild(name);
        var link = document.createElement('a');
        link.href = data.url;
        link.className = 'download';
        text(link, '下载文件');
        $('receiveOut').appendChild(link);
      } else { status('receiveStatus', '取件响应无效，请重试', true); return; }
      claimAttempt = null;
      $('receivePwd').value = '';
      status('receiveStatus', '取件成功');
    }
    function claim() {
      if (!claimAttempt) claimAttempt = { code: code, key: attemptKey(), started: now(), password: $('receivePwd').value };
      request('POST', '/api/share/' + code + '/claim', { password: claimAttempt.password }, claimAttempt.key, finish);
    }
    // 网络错误或 5xx 后保留 key；不再查询已耗尽的元信息，避免重试重复扣减。
    if (retry) claim();
    else request('GET', '/api/share/' + code, null, '', function (error, meta) {
      if (error) { finish(error); return; }
      if (meta.has_password && !$('receivePwd').value) {
        setReceiving(false);
        status('receiveStatus', '请输入分享的访问密码', true);
        $('receivePwd').focus();
        return;
      }
      claim();
    });
    return false;
  }
  function copy(input, statusId) {
    input.focus();
    input.select();
    try {
      if (window.clipboardData && window.clipboardData.setData('Text', input.value)) {
        status(statusId, '已复制');
        return;
      }
      if (document.execCommand && document.execCommand('copy')) { status(statusId, '已复制'); return; }
    } catch (ignore) { /* 继续使用手动复制 */ }
    status(statusId, '内容已选中，请按 Ctrl+C 复制');
  }
  function handleHash() {
    var match = location.hash.match(/^#r\/(.+)$/);
    if (match && !receiving) {
      $('codeInput').value = match[1];
      claimAttempt = null;
      receive();
      $('receiveCard').scrollIntoView();
    }
  }

  if (!window.JSON || !window.XMLHttpRequest) {
    status('sendStatus', '此浏览器模式不受支持，请使用 IE8 及以上标准模式或现代浏览器', true);
    return;
  }
  $('sendForm').onsubmit = send;
  $('receiveForm').onsubmit = receive;
  $('sendType').onchange = function () {
    show('textPane', this.value === 'text');
    show('filePane', this.value === 'file');
    show('sendResult', false);
  };
  $('codeInput').onkeyup = $('codeInput').onchange = function () {
    if (claimAttempt && normalizeCode(this.value) !== claimAttempt.code) claimAttempt = null;
  };
  $('receivePwd').onchange = function () { claimAttempt = null; };
  $('copyCode').onclick = function () { copy($('resultCode'), 'sendStatus'); };
  $('copyLink').onclick = function () { copy($('resultLink'), 'sendStatus'); };
  $('sendBtn').disabled = $('receiveBtn').disabled = false;
  $('fileOption').disabled = !canUpload;
  if (!canUpload) text($('fileHint'), '当前浏览器支持文本寄件和文本 / 文件取件；上传文件需要 IE10+。');
  request('GET', '/api/config', null, '', function (error, config) {
    if (error) {
      if (canUpload) text($('fileHint'), '存储配置加载失败，文件上传不可用，请刷新重试。文本寄件和取件仍可使用。');
      return;
    }
    storage = config.storage || '';
    configReady = !!storage;
    if (config.name) { text($('appName'), config.name); document.title = config.name + ' · 兼容版'; }
    if (config.subtitle) text($('appSubtitle'), config.subtitle);
    if (safeInteger(config.maxTextBytes)) maxTextBytes = config.maxTextBytes;
    if (canUpload) text($('fileHint'), configReady ? '存储：' + storage + '。上传期间请勿关闭页面；Telegram 大文件自动分片。' : '未获取存储配置，请刷新页面后上传文件。');
  });
  if (window.addEventListener) window.addEventListener('hashchange', handleHash, false);
  else if (window.attachEvent) window.attachEvent('onhashchange', handleHash);
  handleHash();
}());
