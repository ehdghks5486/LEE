'use strict';
// 보안: 알림 주소 제한, 비밀번호 변경 뒤 다른 기기 끊기, 다른 사이트에서 온 요청 거절
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server/index');
const { isPushEndpoint } = require('../server/push');
const { MockNaverClient } = require('../server/smartstore/mock');

let server;
let baseUrl;
let sent = [];
const EP = (name) => `https://fcm.googleapis.com/fcm/send/${name}`;
const sub = (name) => ({ endpoint: EP(name), keys: { p256dh: 'p', auth: 'a' } });

function client() {
  let cookie = '';
  return async (method, path, body, headers = {}) => {
    const res = await fetch(baseUrl + path, {
      method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
}
async function login(username, password) {
  const c = client();
  assert.equal((await c('POST', '/api/auth/login', { username, password })).status, 200);
  return c;
}

test.before(async () => {
  server = createApp({
    dbPath: ':memory:', smartstore: { client: new MockNaverClient() }, trackingDelayMs: 0,
    pushSend: async (s) => { sent.push(s.endpoint); }, trackingSearch: async () => [],
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

test('알림 주소는 브라우저 회사 푸시 서버만', async () => {
  for (const ok of [EP('x'), 'https://web.push.apple.com/abc', 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://wns2-sg2p.notify.windows.com/w/?token=x'])
    assert.equal(isPushEndpoint(ok), true, ok);
  for (const bad of ['http://fcm.googleapis.com/x', 'https://127.0.0.1/x', 'https://169.254.169.254/latest', 'https://evil.example/x', 'https://fcm.googleapis.com.evil.example/x',
    'https://evilpush.apple.com/x', 'https://fcm.googleapis.com:8443/x', 'https://a@fcm.googleapis.com/x', 'https://evil.example/?https://fcm.googleapis.com/', ''])
    assert.equal(isPushEndpoint(bad), false, bad);
  const vendor = await login('vendor', 'vendor1234');
  const r = await vendor('POST', '/api/push/subscribe', { subscription: { endpoint: 'https://127.0.0.1/x', keys: { p256dh: 'p', auth: 'a' } } });
  assert.equal(r.status, 400);
});

test('내 비밀번호를 바꾸면 이 기기만 남고 다른 기기의 로그인·알림이 끊긴다', async () => {
  const here = await login('factory', 'factory1234');
  const other = await login('factory', 'factory1234');
  await here('POST', '/api/push/subscribe', { subscription: sub('here') });
  await other('POST', '/api/push/subscribe', { subscription: sub('other') });
  assert.equal((await here('POST', '/api/auth/password', { current_password: '틀림', new_password: 'newpass5678' })).status, 400);
  assert.equal((await other('GET', '/api/auth/me')).status, 200, '틀린 비밀번호로는 아무것도 끊기지 않는다');

  assert.equal((await here('POST', '/api/auth/password', { current_password: 'factory1234', new_password: 'newpass5678', push_endpoint: EP('here') })).status, 200);
  assert.equal((await here('GET', '/api/auth/me')).status, 200);
  assert.equal((await other('GET', '/api/auth/me')).status, 401);
  sent = [];
  await here('POST', '/api/push/test', {});
  assert.deepEqual(sent, [EP('here')]);
});

test('관리자가 비밀번호를 다시 정하거나 계정을 끄면 그 계정 알림이 끊긴다', async () => {
  const admin = await login('admin', 'admin1234');
  const vendor = await login('vendor', 'vendor1234');
  const id = (await admin('GET', '/api/users')).data.users.find((u) => u.username === 'vendor').id;
  await admin('POST', '/api/push/subscribe', { subscription: sub('admin') });
  await vendor('POST', '/api/push/subscribe', { subscription: sub('vendor') });
  assert.equal((await admin('PATCH', `/api/users/${id}`, { password: 'vendor9999' })).status, 200);
  assert.equal((await vendor('GET', '/api/auth/me')).status, 401);
  const again = await login('vendor', 'vendor9999');
  assert.equal((await again('GET', '/api/push/key')).data.devices, 0);
  await again('POST', '/api/push/subscribe', { subscription: sub('vendor') });
  await admin('PATCH', `/api/users/${id}`, { active: false });
  await admin('PATCH', `/api/users/${id}`, { active: true });
  assert.equal((await (await login('vendor', 'vendor9999'))('GET', '/api/push/key')).data.devices, 0);
  assert.equal((await admin('GET', '/api/push/key')).data.devices, 1, '다른 사람 알림은 그대로');
});

test('다른 사이트에서 보낸 상태 변경 요청은 거절', async () => {
  const admin = await login('admin', 'admin1234');
  const body = { username: 'hacker', password: 'hacker1234', role: 'admin', name: 'x' };
  for (const origin of ['https://1-2-3-4.sslip.io', 'null', 'http://127.0.0.1:1'])
    assert.equal((await admin('POST', '/api/users', body, { Origin: origin })).status, 403, origin);
  assert.equal((await admin('POST', '/api/users', body, { 'Content-Type': 'text/plain; x=application/json' })).status, 415);
  assert.equal((await admin('GET', '/api/users')).data.users.some((u) => u.username === 'hacker'), false);
  // 이 앱 화면에서 보낸 것은 그대로 된다
  assert.equal((await admin('POST', '/api/push/test', {}, { Origin: baseUrl, 'Content-Type': 'application/json; charset=utf-8' })).status, 200);
});
