const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createTencentMarketClient } = require('./tencent-market.cjs');

const endpoints = ['https://primary.test/app/', 'https://secondary.test/app/'];
const path = 'fqkline/get?param=sh588080,day,2025-01-01,2026-12-31,640,qfq';
const payload = { code: 0, data: { sh588080: { qfqday: [['2026-10-23', '1.32', '1.33', '1.34', '1.31', '10000']] } } };
const success = () => Response.json(payload);

test('default endpoints keep HTTPS first and fall back to the public HTTP endpoint after both return 501', async () => {
  const calls = [];
  const client = createTencentMarketClient({ fetchImpl: async url => {
    calls.push(url);
    return url.startsWith('https:') ? new Response('WAF block', { status: 501 }) : success();
  } });
  assert.deepEqual(await client(path), payload);
  assert.deepEqual(await client(path), payload);
  assert.deepEqual(calls, [
    'https://proxy.finance.qq.com/ifzqgtimg/appstock/app/' + path,
    'https://web.ifzq.gtimg.cn/appstock/app/' + path,
    'http://proxy.finance.qq.com/ifzqgtimg/appstock/app/' + path,
    'http://proxy.finance.qq.com/ifzqgtimg/appstock/app/' + path,
  ]);
});

test('HTTPS is retried after cooldown and takes priority again after recovery', async () => {
  const calls = [];
  let time = 1;
  let recovered = false;
  const client = createTencentMarketClient({ now: () => time, fetchImpl: async url => {
    calls.push(url);
    return !recovered && url.startsWith('https:') ? new Response('WAF block', { status: 501 }) : success();
  } });
  assert.deepEqual(await client(path), payload);
  recovered = true;
  time += 60_001;
  assert.deepEqual(await client(path), payload);
  assert.deepEqual(await client(path), payload);
  assert.equal(calls.length, 5);
  assert.equal(calls[3], 'https://proxy.finance.qq.com/ifzqgtimg/appstock/app/' + path);
  assert.equal(calls[4], calls[3]);
});

test('failure messages distinguish HTTPS and HTTP on the same host', async () => {
  const client = createTencentMarketClient({ fetchImpl: async () => new Response('blocked', { status: 501 }) });
  await assert.rejects(client(path), error => {
    assert.match(error.message, /https:\/\/proxy\.finance\.qq\.com: HTTP 501/);
    assert.match(error.message, /https:\/\/web\.ifzq\.gtimg\.cn: HTTP 501/);
    assert.match(error.message, /http:\/\/proxy\.finance\.qq\.com: HTTP 501/);
    return true;
  });
});

test('HTTP 501 switches endpoints, preserves parameters, and cools down the failing endpoint', async () => {
  const calls = [];
  let time = 1;
  const client = createTencentMarketClient({ endpoints, now: () => time, fetchImpl: async url => {
    calls.push(url);
    return url.startsWith(endpoints[0]) ? new Response('WAF block', { status: 501 }) : success();
  } });
  assert.deepEqual(await client(path), payload);
  assert.deepEqual(await client(path), payload);
  assert.deepEqual(calls, [endpoints[0] + path, endpoints[1] + path, endpoints[1] + path]);
  time += 60_001;
  await client(path);
  assert.equal(calls[3], endpoints[0] + path);
});

for (const failure of ['network', 'timeout', 'html', 'business-error', 'missing-data']) {
  test(`${failure} also switches to a valid endpoint`, async () => {
    let calls = 0;
    const client = createTencentMarketClient({ endpoints, fetchImpl: async () => {
      if (++calls > 1) return success();
      if (failure === 'network') throw new Error('connection reset');
      if (failure === 'timeout') throw new DOMException('timed out', 'TimeoutError');
      if (failure === 'html') return new Response('<html>blocked</html>');
      if (failure === 'business-error') return Response.json({ code: -1, data: {} });
      return Response.json({ code: 0 });
    } });
    assert.deepEqual(await client(path), payload);
    assert.equal(calls, 2);
  });
}

test('both failing endpoints report the failure and can recover on the next request', async () => {
  let recovering = false;
  const client = createTencentMarketClient({ endpoints, fetchImpl: async () => recovering ? success() : new Response('blocked', { status: 501 }) });
  await assert.rejects(client(path), error => /primary\.test: HTTP 501/.test(error.message) && /secondary\.test: HTTP 501/.test(error.message));
  recovering = true;
  assert.deepEqual(await client(path), payload);
});

test('each request has a timeout and minute requests retain their exact path', async () => {
  const minutePath = 'minute/query?code=sh588080';
  const client = createTencentMarketClient({ endpoints, fetchImpl: async (url, init) => {
    assert.equal(url, endpoints[0] + minutePath);
    assert.ok(init.signal instanceof AbortSignal);
    return success();
  } });
  await client(minutePath);
});
