const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, waitFor, phone } = require('../helpers/app');

const DAY = 864e5;

describe('vendas informadas por sites externos (/api/public/conversions)', () => {
  const warnings = [];
  let ctx;
  let r;
  let repos;
  let links;
  before(async () => {
    ctx = await startApp({ logger: { log() {}, info() {}, warn: (m) => warnings.push(m), error: console.error } });
    repos = ctx.container.resolve('repos');
    r = (await ctx.agency.post('/api/restaurants', { name: 'Cantina Externa', requireApproval: false })).data;
    for (let i = 1; i <= 8; i += 1) await ctx.agency.post('/api/contacts', { restaurantId: r.id, name: `Cliente ${i}`, phone: phone(i) });
    const c = (await ctx.agency.post('/api/campaigns', { restaurantId: r.id, name: 'Promo', message: 'Oi {{link}}' })).data;
    await ctx.agency.post(`/api/campaigns/${c.id}/start`, {});
    await waitFor(async () => (await ctx.agency.get(`/api/campaigns/${c.id}`)).data.status === 'completed', { message: 'campanha concluída' });
    links = (await ctx.agency.get(`/api/campaigns/${c.id}/messages`)).data;
  });
  after(async () => { await ctx?.close(); });

  const click = (m) => fetch(`${ctx.baseUrl}/r/${m.code}`, { redirect: 'manual', headers: { 'User-Agent': 'Mozilla/5.0' } });
  const sell = (m, body = {}) => ctx.client().post('/api/public/conversions', { ref: m.code, value: 50, ...body });
  const clicked = async (i) => { await click(links[i]); return links[i]; };
  const salesOf = (m) => repos.orders.externalOfMessage(m.id);

  it('o /t.js só informa venda que veio de um link', async () => {
    const script = await (await fetch(`${ctx.baseUrl}/t.js`)).text();
    assert.match(script, /if\(!r\)return Promise\.resolve\(null\)/);
    assert.match(script, /JSON\.stringify\(\{ref:r,/);
  });

  it('link que ninguém abriu, ou aberto há mais de 7 dias, não registra venda', async () => {
    const m = links[0];
    const never = await sell(m, { orderId: 'N-1' });
    assert.equal(never.status, 400);
    assert.match(never.data.error, /últimos 7 dias/);
    await click(m);
    await repos.messages.update(m.id, { lastClickAt: new Date(Date.now() - 7.1 * DAY).toISOString() });
    assert.equal((await sell(m, { orderId: 'N-1' })).status, 400);
    await repos.messages.update(m.id, { lastClickAt: new Date(Date.now() - 6.9 * DAY).toISOString() });
    assert.equal((await sell(m, { orderId: 'N-1' })).status, 201);
  });

  it('no máximo 5 vendas por link, mesmo ao mesmo tempo; a repetida continua respondendo como repetida', async () => {
    const m = await clicked(1);
    const all = await Promise.all(Array.from({ length: 9 }, (_, i) => sell(m, { orderId: `L-${i}` })));
    assert.equal(all.filter((x) => x.status === 201).length, 5);
    assert.equal(all.filter((x) => x.status === 400).length, 4);
    const [saved] = await salesOf(m);
    assert.deepEqual((await sell(m, { orderId: saved.orderId })).data, { ok: true, duplicated: true });
    assert.equal((await salesOf(m)).length, 5);
  });

  it('sem o número do pedido, uma venda por link', async () => {
    const m = await clicked(2);
    assert.equal((await sell(m)).status, 201);
    assert.deepEqual((await sell(m, { value: 70 })).data, { ok: true, duplicated: true });
    assert.equal((await salesOf(m)).length, 1);
  });

  it('valor acima de R$ 5.000 é recusado e fica no log', async () => {
    const m = await clicked(3);
    assert.equal((await sell(m, { orderId: 'V-1', value: 5000.01 })).status, 400);
    assert.ok(warnings.some((w) => /Venda externa recusada: R\$ 5000\.01/.test(w)));
    assert.equal((await sell(m, { orderId: 'V-1', value: 5000 })).status, 201);
  });

  it('número já usado por outro link não bloqueia a venda; o que veio da planilha é a mesma venda', async () => {
    const [x, y] = [await clicked(4), await clicked(5)];
    assert.equal((await sell(x, { orderId: 'PED-100' })).status, 201);
    assert.equal((await sell(y, { orderId: 'PED-100' })).status, 201);
    assert.deepEqual((await sell(y, { orderId: 'PED-100' })).data, { ok: true, duplicated: true });
    assert.deepEqual((await salesOf(y)).map((o) => o.orderId), [`PED-100 (${y.code})`]);
    await repos.orders.create({ restaurantId: r.id, orderId: 'PED-200', value: 10, source: 'import', status: 'completed' });
    assert.deepEqual((await sell(y, { orderId: 'PED-200' })).data, { ok: true, duplicated: true });
  });

  it('a venda entra concluída e sem número; itens inválidos não quebram o relatório do mês', async () => {
    const m = await clicked(6);
    const res = await sell(m, { orderId: 'X-1', items: [null, 'texto', { name: { a: 1 }, qty: 'muitos', price: -5 }, { name: 'Suco', qty: 2, price: 9.9, extra: 'fora' }] });
    assert.equal(res.status, 201);
    const order = (await ctx.agency.get(`/api/orders/${res.data.id}`)).data;
    assert.deepEqual([order.status, order.source, order.number, order.trackingUrl], ['completed', 'campaign', null, null]);
    assert.deepEqual(order.items, [{ name: '[object Object]', qty: 1, price: 0 }, { name: 'Suco', qty: 2, price: 9.9 }]);
    assert.equal((await ctx.agency.get(`/api/reports/monthly?restaurantId=${r.id}`)).status, 200);
  });
});
