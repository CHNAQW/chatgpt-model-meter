(() => {
  'use strict';

  if (window.__YY_CODEX_USAGE_BRIDGE__) return;
  window.__YY_CODEX_USAGE_BRIDGE__ = true;

  const ENDPOINTS = [
    '/backend-api/codex/usage',
    '/backend-api/wham/usage'
  ];
  const POLL_MS = 60_000;
  const TIMEOUT_MS = 12_000;
  const MESSAGE_DATA = 'YY_CODEX_USAGE_DATA';
  const MESSAGE_ERROR = 'YY_CODEX_USAGE_ERROR';
  const MESSAGE_REQUEST = 'YY_CODEX_USAGE_REQUEST';
  const MESSAGE_RESET = 'YY_CODEX_USAGE_RESET';

  const nativeFetch = window.fetch.bind(window);
  let authHeader = null;
  let accountId = null;
  let cached = null;
  let lastFailed = false;
  let generation = 0;
  let sequence = 0;
  let inFlight = null;
  let timer = null;

  function post(type, payload = {}) {
    window.postMessage({ source: 'yy-codex-usage-meter', type, ...payload }, location.origin);
  }

  function isBackendUrl(url) {
    try {
      const parsed = new URL(url, location.href);
      return parsed.origin === location.origin && parsed.pathname.includes('/backend-api/');
    } catch {
      return false;
    }
  }

  function isUsageUrl(url) {
    try {
      const parsed = new URL(url, location.href);
      return parsed.origin === location.origin && ENDPOINTS.some((p) => parsed.pathname === p);
    } catch {
      return false;
    }
  }

  function mergeHeaders(input, init) {
    const headers = new Headers();
    try {
      if (input instanceof Request) {
        input.headers.forEach((value, key) => headers.set(key, value));
      }
    } catch {}
    try {
      if (init?.headers) {
        new Headers(init.headers).forEach((value, key) => headers.set(key, value));
      }
    } catch {}
    return headers;
  }

  function captureAuth(headers, url) {
    if (!isBackendUrl(url)) return;

    const nextAuth = headers.get('authorization');
    const nextAccount = headers.get('chatgpt-account-id');
    const authChanged = nextAuth && nextAuth !== authHeader;
    if (!authChanged && !(nextAccount && nextAccount !== accountId)) return;

    if (authChanged) authHeader = nextAuth;
    // Never pair a new login with the previous login's workspace.
    if (authChanged || nextAccount) accountId = nextAccount;
    generation++;
    inFlight?.abort();
    inFlight = null;
    cached = null;
    lastFailed = false;
    post(MESSAGE_RESET);
    schedule(isUsageUrl(url) ? 1_500 : 0);
  }

  function usageWindow(value) {
    if (!value || typeof value !== 'object') return null;
    const result = {};
    for (const key of ['used_percent', 'limit_window_seconds', 'reset_at', 'reset_after_seconds']) {
      const raw = value[key];
      if (typeof raw !== 'number' && !(typeof raw === 'string' && raw.trim())) continue;
      if (Number.isFinite(Number(raw))) result[key] = Number(raw);
    }
    return result;
  }

  // Page requests and extension polls can finish out of order. Only deliver the fields the UI uses.
  function acceptUsage(data, request) {
    if (request.generation !== generation || (cached && request.id < cached.id)) return;
    const primary_window = usageWindow(data?.rate_limit?.primary_window);
    const secondary_window = usageWindow(data?.rate_limit?.secondary_window);
    if (primary_window?.used_percent == null && secondary_window?.used_percent == null) {
      throw new Error('Missing usage windows');
    }
    const payload = {
      plan_type: typeof data.plan_type === 'string' ? data.plan_type : '',
      rate_limit: { primary_window, secondary_window }
    };
    cached = { payload, fetchedAt: Date.now(), id: request.id };
    lastFailed = false;
    post(MESSAGE_DATA, cached);
    schedule(POLL_MS);
  }

  async function inspectUsageResponse(response, request) {
    try {
      if (!response.ok) return;
      acceptUsage(await response.clone().json(), request);
    } catch {}
  }

  window.fetch = function patchedFetch(input, init) {
    let url = '';
    try {
      url = typeof input === 'string' || input instanceof URL ? String(input) : input?.url || '';
      captureAuth(mergeHeaders(input, init), url);
    } catch {}

    const request = isUsageUrl(url) ? { generation, id: ++sequence } : null;
    const promise = nativeFetch(input, init);
    if (request) promise.then((response) => inspectUsageResponse(response, request)).catch(() => {});
    return promise;
  };

  // 保持常见的函数检查尽量接近原生表现。
  try {
    Object.defineProperty(window.fetch, 'name', { value: 'fetch' });
    window.fetch.toString = nativeFetch.toString.bind(nativeFetch);
  } catch {}

  // XHR 兼容：如果网页以后把认证或 usage 请求改走 XHR，也可以继续工作。
  const xhrMeta = new WeakMap();
  const nativeOpen = XMLHttpRequest.prototype.open;
  const nativeSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;
  const nativeSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function(method, url, ...rest) {
    xhrMeta.set(this, { url: String(url), headers: new Headers() });
    return nativeOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.setRequestHeader = function(name, value) {
    const meta = xhrMeta.get(this);
    if (meta) {
      try { meta.headers.set(name, value); } catch {}
    }
    return nativeSetRequestHeader.call(this, name, value);
  };

  XMLHttpRequest.prototype.send = function(...args) {
    const meta = xhrMeta.get(this);
    if (meta) {
      captureAuth(meta.headers, meta.url);
      if (isUsageUrl(meta.url)) {
        const request = { generation, id: ++sequence };
        this.addEventListener('load', () => {
          try {
            if (xhrMeta.get(this) === meta && this.status >= 200 && this.status < 300) {
              acceptUsage(this.responseType === 'json' ? this.response : JSON.parse(this.responseText), request);
            }
          } catch {}
        }, { once: true });
      }
    }
    return nativeSend.apply(this, args);
  };

  function requestHeaders() {
    const headers = new Headers({ Accept: 'application/json' });
    if (authHeader) headers.set('Authorization', authHeader);
    if (accountId) headers.set('ChatGPT-Account-Id', accountId);
    return headers;
  }

  async function fetchEndpoint(path, signal) {
    const response = await nativeFetch(path, {
      method: 'GET',
      headers: requestHeaders(),
      credentials: 'include',
      cache: 'no-store',
      signal
    });

    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    return response.json();
  }

  function schedule(delay, retry = true) {
    clearTimeout(timer);
    timer = setTimeout(() => refresh(true, retry), delay);
  }

  async function refresh(force = false, retry = true) {
    if (document.hidden || inFlight) return;
    if (!force && !lastFailed && cached && Date.now() - cached.fetchedAt < POLL_MS) {
      post(MESSAGE_DATA, cached);
      return;
    }
    clearTimeout(timer);
    const request = { generation, id: ++sequence };
    let message;
    for (const endpoint of ENDPOINTS) {
      const controller = new AbortController();
      inFlight = controller;
      const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
      try {
        acceptUsage(await fetchEndpoint(endpoint, controller.signal), request);
        return;
      } catch (error) {
        if (request.generation !== generation || (cached && request.id < cached.id)) return;
        message = controller.signal.aborted ? 'Timeout' : error.message;
      } finally {
        clearTimeout(timeout);
        if (inFlight === controller) inFlight = null;
      }
    }
    lastFailed = true;
    post(MESSAGE_ERROR, { message: message || 'Unable to read Codex usage' });
    schedule(retry ? 4_000 : POLL_MS, !retry);
  }

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (event.source !== window || data?.source !== 'yy-codex-usage-widget') return;
    if (data.type === MESSAGE_REQUEST) refresh(Boolean(data.force));
  });

  // widget.js sends a non-forced request at startup and on return to the tab.
  schedule(1_500);
})();
