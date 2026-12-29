// Run with node --test tests/bridge.test.cjs. No account, network or real timers.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../bridge.js'), 'utf8');
const usage = '/backend-api/codex/usage';
const fallback = '/backend-api/wham/usage';
const data = (used) => ({ rate_limit: { primary_window: { used_percent: used, limit_window_seconds: 18000 } } });
const ok = (used) => Response.json(data(used));
const fail = () => new Response(null, { status: 503 });
const settle = () => new Promise((resolve) => setImmediate(resolve));

function setup(fetcher) {
  let now = 1700000000000;
  let serial = 0;
  const tasks = new Map();
  const calls = [], messages = [];
  const document = { hidden: false, addEventListener() {} };
  const window = {
    postMessage: (m) => messages.push(m),
    addEventListener(type, fn) { if (type === 'message') this.receive = fn; },
    async fetch(url, init) {
      calls.push({ url, init });
      return fetcher(url, init);
    }
  };
  class Xhr extends EventTarget { open() {} send() {} setRequestHeader() {} }
  vm.runInNewContext(source, {
    window, document, location: new URL('https://chatgpt.com/'), XMLHttpRequest: Xhr,
    Date: { now: () => now }, URL, Headers, Request, AbortController,
    setTimeout(fn, delay) { tasks.set(++serial, { fn, at: now + delay }); return serial; },
    clearTimeout(id) { tasks.delete(id); }
  });
  async function advance(ms) {
    const end = now + ms;
    await settle();
    for (;;) {
      const [id, task] = [...tasks].sort((a, b) => a[1].at - b[1].at)[0] || [];
      if (!task || task.at > end) break;
      now = task.at;
      tasks.delete(id);
      task.fn();
      await settle();
    }
    now = end;
  }
  function request(force = false) {
    window.receive({ source: window, data: { source: 'yy-codex-usage-widget', type: 'YY_CODEX_USAGE_REQUEST', force } });
  }
  const last = () => messages.at(-1);
  const percent = () => last().payload.rate_limit.primary_window.used_percent;
  return { window, document, Xhr, calls, messages, advance, request, last, percent };
}

test('one startup request, cache preserves timestamp, forced refresh never replays stale data', async () => {
  let used = 10;
  const h = setup(() => ok(used));
  h.request();
  h.request(true);
  await h.advance(2000);
  assert.equal(h.calls.length, 1);
  const stamp = h.last().fetchedAt;
  h.request();
  assert.equal(h.messages.length, 2);
  assert.equal(h.last().fetchedAt, stamp);
  used = 20;
  h.request(true);
  assert.equal(h.messages.length, 2);
  await h.advance(0);
  assert.equal(h.percent(), 20);
  assert.equal(h.last().fetchedAt, stamp + 2000);
});

test('failed poll retries once after 4s and then waits a minute', async () => {
  let offline = false;
  const h = setup(() => offline ? fail() : ok(55));
  h.request();
  await h.advance(0);
  offline = true;
  await h.advance(60000);
  assert.equal(h.last().type, 'YY_CODEX_USAGE_ERROR');
  assert.equal(h.last().message, 'HTTP 503');
  await h.advance(4000);
  assert.equal(h.calls.length, 5);
  await h.advance(59999);
  assert.equal(h.calls.length, 5);
  offline = false;
  await h.advance(1);
  assert.equal(h.percent(), 55);
});

test('malformed primary response falls back and only quota fields cross the bridge', async () => {
  const h = setup((url) => url === usage ? Response.json({ rate_limit: {} }) : Response.json({
    email: 'private', plan_type: 'plus', rate_limit: { primary_window: { used_percent: '0', secret: 'private' } }
  }));
  h.request();
  await h.advance(0);
  assert.deepEqual(h.calls.map((c) => c.url), [usage, fallback]);
  assert.equal(h.percent(), 0);
  assert.equal(h.last().payload.plan_type, 'plus');
  assert.ok(!JSON.stringify(h.messages).includes('private'));
});

test('a hanging request times out, then fallback succeeds', async () => {
  const h = setup((url, { signal }) => url === fallback ? ok(42) :
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))));
  h.request();
  await h.advance(12000);
  assert.equal(h.percent(), 42);
  assert.equal(h.calls.length, 2);
});

test('hidden tabs stop polling and a visible widget can catch up immediately', async () => {
  const h = setup(() => ok(12));
  h.request();
  await h.advance(0);
  h.document.hidden = true;
  await h.advance(130000);
  assert.equal(h.calls.length, 1);
  h.document.hidden = false;
  h.request();
  await h.advance(60000);
  assert.equal(h.calls.length, 3);
});

test('workspace changes discard late responses and new logins do not inherit old workspace headers', async () => {
  let finish;
  const h = setup((url, init) => {
    if (url !== usage) return Response.json({});
    if (init.headers.get('chatgpt-account-id') === 'one') return new Promise((resolve) => { finish = resolve; });
    return ok(33);
  });
  const change = (headers) => h.window.fetch('/backend-api/me', { headers });
  await change({ authorization: 'login-a', 'chatgpt-account-id': 'one' });
  await h.advance(0);
  await change({ authorization: 'login-a', 'chatgpt-account-id': 'two' });
  assert.equal(h.last().type, 'YY_CODEX_USAGE_RESET');
  await h.advance(0);
  assert.equal(h.percent(), 33);
  finish(ok(99));
  await h.advance(0);
  assert.equal(h.percent(), 33);
  await change({ authorization: 'login-b' });
  await h.advance(0);
  const headers = h.calls.at(-1).init.headers;
  assert.equal(headers.get('authorization'), 'login-b');
  assert.equal(headers.has('chatgpt-account-id'), false);
  assert.ok(!JSON.stringify(h.messages).includes('login-'));
});

test('a later page response wins over an older poll, without consuming the page body', async () => {
  let finish;
  const h = setup((url, init) => init?.signal ? new Promise((resolve) => { finish = resolve; }) : ok(67));
  h.request();
  const response = await h.window.fetch(usage);
  assert.deepEqual(await response.json(), data(67));
  await h.advance(0);
  assert.equal(h.percent(), 67);
  finish(ok(1));
  await h.advance(0);
  assert.equal(h.percent(), 67);
});

test('native XHR JSON response is supported and only same-origin usage is observed', async () => {
  const h = setup(() => ok(88));
  await h.window.fetch('https://example.org' + usage);
  await h.advance(0);
  assert.equal(h.messages.length, 0);
  const xhr = new h.Xhr();
  xhr.open('GET', fallback);
  xhr.send();
  Object.assign(xhr, { responseType: 'json', status: 200, response: data(22) });
  xhr.dispatchEvent(new Event('load'));
  assert.equal(h.percent(), 22);
});
