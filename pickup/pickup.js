(() => {
  'use strict';

  const $ = s => document.querySelector(s);
  let receiving = false;
  let passwordCode = '';
  let claimAttempt = null;

  function toast(message) {
    const el = $('#toast');
    el.textContent = message;
    el.classList.remove('hidden');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => el.classList.add('hidden'), 1800);
  }

  async function api(path, options = {}) {
    const response = await fetch(path, { ...options, credentials: 'omit' });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw Object.assign(new Error(data?.error || `请求失败 (${response.status})`), {
      status: response.status,
    });
    if (!data) throw new Error('服务响应无效，请重试');
    return data;
  }

  function normalizeCode(value) {
    return value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  }

  function fmtSize(bytes) {
    if (bytes == null) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / 1024 / 1024).toFixed(2) + ' MB';
  }

  function element(tag, className, text) {
    const el = document.createElement(tag);
    el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function showResult(claim, autoDownload = false) {
    const out = $('#receiveOut');
    if (claim.type === 'text') {
      const copy = element('button', 'mini-btn', '复制文本');
      copy.type = 'button';
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(claim.text);
          toast('已复制');
        } catch {
          toast('复制失败，请手动复制');
        }
      });
      out.replaceChildren(element('div', 'text-result', claim.text), copy);
    } else if (claim.type === 'file') {
      const url = new URL(claim.url, location.origin);
      if (url.origin !== location.origin || !/^\/file\/[^/]+$/.test(url.pathname)) {
        throw new Error('下载地址无效，请重新取件');
      }
      const name = claim.file_name || 'file';
      const link = element('a', 'primary-btn', '下载文件');
      link.href = url.pathname + url.search;
      link.download = name;
      link.style.display = 'inline-block';
      const result = element('div', 'file-result');
      result.append(element('div', 'fr-name', name), element('div', 'fr-size', fmtSize(claim.file_size)), link);
      out.replaceChildren(result);
      if (autoDownload) link.click();
    } else {
      throw new Error('服务响应无效，请重试');
    }
  }

  function setBusy(busy) {
    receiving = busy;
    for (const id of ['codeInput', 'receiveBtn', 'receivePwd', 'pwdSubmit']) {
      $('#' + id).disabled = busy;
    }
    $('#receiveOut').setAttribute('aria-busy', String(busy));
  }

  async function doReceive(withPassword, expectedFile = '') {
    if (receiving) return;
    const code = normalizeCode($('#codeInput').value);
    if (!code) { toast('请输入取件码'); return; }
    const retry = claimAttempt?.code === code && Date.now() - claimAttempt.started < 10 * 60 * 1000;
    if (!retry) claimAttempt = null;
    if (code !== passwordCode) {
      $('#receivePwd').value = '';
      $('#pwdRow').classList.add('hidden');
      withPassword = false;
    }
    setBusy(true);
    const out = $('#receiveOut');
    out.replaceChildren(element('div', 'spinner', '取件中…'));
    try {
      if (!retry) {
        const meta = await api('/api/share/' + code);
        if (expectedFile && (meta.type !== 'file' || meta.file_name !== expectedFile)) {
          throw new Error('文件名不匹配或该分享不是文件');
        }
        if (meta.has_password) {
          passwordCode = code;
          $('#pwdRow').classList.remove('hidden');
          if (!withPassword) {
            out.replaceChildren();
            return;
          }
        }
      }
      claimAttempt ||= { code, key: crypto.randomUUID(), started: Date.now(),
        password: withPassword ? $('#receivePwd').value : '' };
      const body = new FormData();
      if (claimAttempt.password) body.set('password', claimAttempt.password);
      const claim = await api('/api/share/' + code + '/claim', {
        method: 'POST', body, headers: { 'Idempotency-Key': claimAttempt.key },
      });
      showResult(claim, !withPassword && Boolean(expectedFile)
        && claim.type === 'file' && claim.file_name === expectedFile);
      claimAttempt = null;
      $('#pwdRow').classList.add('hidden');
      $('#receivePwd').value = '';
    } catch (error) {
      if ([400, 401, 403, 404, 410, 413, 415, 429].includes(error.status)) claimAttempt = null;
      out.replaceChildren(element('div', 'msg err', error.message));
    } finally {
      setBusy(false);
      if (!$('#pwdRow').classList.contains('hidden')) $('#receivePwd').focus();
    }
  }

  $('#receiveForm').addEventListener('submit', event => {
    event.preventDefault();
    return doReceive(false);
  });
  $('#pwdRow').addEventListener('submit', event => {
    event.preventDefault();
    return doReceive(true);
  });
  $('#codeInput').addEventListener('input', () => {
    claimAttempt = null;
    passwordCode = '';
    $('#receivePwd').value = '';
    $('#pwdRow').classList.add('hidden');
    $('#receiveOut').replaceChildren();
  });

  function handleHash() {
    const match = location.hash.match(/^#r\/([^/]+?)(?:\/(.*?))?\/?$/);
    if (!match || receiving) return;
    let expectedFile = '';
    if (match[2]) {
      try {
        expectedFile = decodeURIComponent(match[2]);
      } catch {
        expectedFile = match[2];
      }
    }
    $('#codeInput').value = match[1];
    return doReceive(false, expectedFile);
  }
  window.addEventListener('hashchange', handleHash);

  async function loadConfig() {
    try {
      const config = await api('/api/config');
      if (config.name) {
        $('#appName').textContent = config.name;
        document.title = `${config.name} · 取件`;
      }
      if (typeof config.subtitle === 'string') $('#appSubtitle').textContent = config.subtitle;
    } catch { /* 使用默认标题 */ }
  }

  loadConfig();
  handleHash();
})();
