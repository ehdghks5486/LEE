'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server/index');
const { MockNaverClient } = require('../server/smartstore/mock');

let server;
let baseUrl;
let mock;
function client() {
  let cookie = '';
  return async (method, path, body) => {
    const res = await fetch(baseUrl + path, {
      method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
}

test.before(async () => {
  mock = new MockNaverClient();
  server = createApp({ dbPath: ':memory:', smartstore: { client: mock } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => server.close());

test('크기가 다른 여러 장이 한 상품주문으로 오면 장마다 주문으로 나눠 등록', async () => {
  const admin = client();
  await admin('POST', '/api/auth/login', { username: 'admin', password: 'admin1234' });
  const pid = mock.addSampleOrder({ option: '최종제작 사이즈: 상담완료 / 프레임 색상: 블랙 / 원단 색상: 그레이 / 개폐 방식: 편개형', productAmount: 1140000, deliveryFee: 0, name: '김아윤' });
  await admin('POST', '/api/smartstore/sync', {});
  const row = (await admin('GET', '/api/smartstore/orders?filter=needs_review')).data.rows.find((r) => r.product_order_id === pid);
  assert.ok(row, '확인 필요에 없음');
  assert.equal(row.payment_amount, 1140000);

  const items = [
    { width_mm: 1248, height_mm: 2268, product_amount: 330600 },
    { width_mm: 713, height_mm: 728, product_amount: 148200 },
    { width_mm: 1848, height_mm: 1668, product_amount: 353400 },
    { width_mm: 1778, height_mm: 1473, product_amount: 307800 },
  ];
  // 합계가 결제 금액과 다르면 거절, 아무것도 만들지 않음
  const wrong = await admin('POST', `/api/smartstore/orders/${pid}/import`, { items: items.map((x, i) => (i ? x : { ...x, product_amount: 1 })) });
  assert.equal(wrong.status, 400);
  assert.match(wrong.data.error, /결제 금액/);
  assert.equal((await admin('GET', '/api/orders')).data.orders.filter((o) => o.source === 'smartstore').length, 0);

  const imp = await admin('POST', `/api/smartstore/orders/${pid}/import`, { items });
  assert.equal(imp.status, 201, JSON.stringify(imp.data));
  assert.equal(imp.data.order.external_ref, pid);

  const list = (await admin('GET', '/api/orders')).data.orders.filter((o) => o.source === 'smartstore').sort((a, b) => a.id - b.id);
  assert.equal(list.length, 4);
  const full = await Promise.all(list.map(async (o) => (await admin('GET', `/api/orders/${o.id}`)).data.order));
  assert.deepEqual(full.map((o) => [o.width_mm, o.height_mm, o.quantity, o.product_amount, o.product_type, o.frame_color, o.fabric_color]), [
    [1248, 2268, 1, 330600, 'single', 'black', 'gray'],
    [713, 728, 1, 148200, 'single', 'black', 'gray'],
    [1848, 1668, 1, 353400, 'single', 'black', 'gray'],
    [1778, 1473, 1, 307800, 'single', 'black', 'gray'],
  ]);
  assert.deepEqual(full.map((o) => o.external_ref), [pid, null, null, null]);
  assert.deepEqual(full.map((o) => o.factory_cost), [168000, 110000, 186000, 156000]); // 시험 DB 공장가 ㎡당 60,000: 2.8㎡ · 1㎡ 미만 고정가 · 3.1㎡ · 2.6㎡
  assert.deepEqual(full.map((o) => o.delivery_cost), [9680, 0, 0, 0]);

  // 다시 동기화해도 1번 주문의 금액·장수를 네이버 전체 금액으로 되돌리지 않는다
  await admin('POST', '/api/smartstore/sync', {});
  const again = (await admin('GET', `/api/orders/${list[0].id}`)).data.order;
  assert.equal(again.product_amount, 330600);
  assert.equal(again.quantity, 1);

  // 장부: 4줄, 차익 = 1,140,000 − 620,000 − 9,680
  const led = (await admin('GET', '/api/ledger?month=all')).data;
  const mine = led.rows.filter((e) => e.name === '김아윤');
  assert.equal(mine.length, 4);
  assert.equal(mine.reduce((a, e) => a + e.profit, 0), 510320);
});

test('장부에서 직접 넣은 줄은 지울 수 있고, 주문에서 온 줄은 못 지운다', async () => {
  const admin = client();
  await admin('POST', '/api/auth/login', { username: 'admin', password: 'admin1234' });
  const key = (await admin('POST', '/api/ledger/import-key', {})).data.key;
  const res = await fetch(`${baseUrl}/api/ledger/import?key=${key}`, {
    method: 'POST', headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ entries: [{ id: 'offline-x', date: '2026-12-05', channel: '오프라인', name: '지울줄', price: 1000, cost: 500 }] }),
  });
  assert.equal(res.status, 200);
  assert.equal((await admin('DELETE', '/api/ledger/offline-x', {})).status, 200);
  assert.equal((await admin('DELETE', '/api/ledger/offline-x', {})).status, 404);
  const orderRow = (await admin('GET', '/api/ledger?month=all')).data.rows.find((e) => e.order_id);
  assert.equal((await admin('DELETE', `/api/ledger/${orderRow.id}`, {})).status, 404);
});
