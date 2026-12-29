const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('../helpers/app');
const { startFakeIfood, apiOrder } = require('../helpers/fakeIfood');
const { IfoodMerchantApi } = require('../../src/ifood/providers/IfoodMerchantApi');

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const POLL = '/events:polling';

describe('iFood de verdade no quadro (contra um servidor falso)', () => {
  let ctx;
  let fake;
  let api;
  let ifood;
  let repos;
  let shop;
  let clock = 0; // adianta só o relógio do provedor
  const problems = [];
  const find = (id) => repos.orders.findByOrderId(shop.id, `ifood-${id}`);
  const move = (order, status, extra = {}) => ctx.agency.put(`/api/orders/${order.id}/status`, { status, ...extra });
  const quietly = async (fn) => {
    const { warn } = ifood.logger;
    ifood.logger.warn = () => {};
    try { return await fn(); } finally { ifood.logger.warn = warn; }
  };
  const place = async (changes) => {
    const order = apiOrder(A, changes);
    fake.orders.set(order.id, order);
    fake.emit(A, order.id, 'PLC');
    await ifood.sync();
    return find(order.id);
  };
  const answer = async (order, code, metadata) => { fake.emit(A, order.external.id, code, metadata); await ifood.sync(); return repos.orders.get(order.id); };

  before(async () => {
    fake = await startFakeIfood({ merchants: [A] });
    api = new IfoodMerchantApi({ clientId: fake.clientId, clientSecret: fake.clientSecret, baseUrl: fake.baseUrl, now: () => Date.now() + clock });
    ctx = await startApp({ overrides: { 'ifood.api': () => api } });
    ifood = ctx.container.resolve('ifood');
    repos = ctx.container.resolve('repos');
    const events = ctx.container.resolve('events');
    const publish = events.publish.bind(events);
    events.publish = (type, data) => { if (type === 'ifood:problem') problems.push(data); publish(type, data); };
  });
  after(async () => { await ctx?.close(); await fake?.close(); });

  it('configuração: exige o id da loja, não repete loja e testa a permissão', async () => {
    const create = (name, ifoodConfig) => ctx.agency.post('/api/restaurants', { name, ifood: ifoodConfig });
    assert.match((await create('X', { enabled: true, provider: 'api' })).data.error, /id da loja/);
    assert.match((await create('X', { enabled: true, provider: 'api', merchantId: 'abc' })).data.error, /formato/);
    assert.equal((await create('X', { enabled: true, provider: 'outro' })).status, 400);
    shop = (await create('Loja Real', { enabled: true, provider: 'api', merchantId: A.toUpperCase() })).data;
    assert.equal(shop.ifood.merchantId, A);
    assert.match((await create('Cópia', { enabled: false, provider: 'api', merchantId: A })).data.error, /Outro restaurante/);
    assert.equal((await ctx.agency.get('/api/meta')).data.ifoodApi, true);
    assert.deepEqual((await ctx.agency.post(`/api/restaurants/${shop.id}/ifood/test`)).data, { name: 'Loja de Teste', state: 'CLOSED' });
    assert.match((await ctx.agency.post(`/api/restaurants/${shop.id}/ifood/simulate`)).data.error, /simulador/);
  });

  it('pedido do começo ao fim: lido uma vez, e o quadro só muda com o evento', async () => {
    const order = await place();
    assert.deepEqual([order.status, order.customerName, order.subtotal, order.discount, order.value, order.external.simulated], ['new', 'Maria API', 130, 10, 120, false]);
    assert.equal(fake.events.length, 0, 'leitura confirmada');
    const sent = (await move(order, 'preparing')).data;
    assert.deepEqual([sent.status, sent.external.pendingAction.to], ['new', 'preparing']);
    assert.equal((await answer(order, 'CFM')).status, 'preparing');
    await move(order, 'dispatched');
    assert.equal((await answer(order, 'DSP')).status, 'dispatched');
    assert.equal((await answer(order, 'CON')).status, 'completed');
    assert.equal(fake.count(`/orders/${order.external.id}`, 'GET'), 1);
    assert.equal(fake.count('/dispatch'), 1);
    assert.equal((await repos.contacts.byRestaurant(shop.id)).length, 0);
  });

  it('cancelamento e negociação passam pela API', async () => {
    const order = await place();
    assert.equal((await ctx.agency.post(`/api/orders/${order.id}/ifood/simulate-dispute`)).status, 400);
    await answer(order, 'HSD', { disputeId: 'd9', action: 'CANCELLATION', message: 'Demorou', expiresAt: new Date(Date.now() + 60e3).toISOString() });
    assert.equal((await ctx.agency.post(`/api/orders/${order.id}/dispute`, { accept: false, reason: 'Já saiu' })).status, 200);
    assert.equal(fake.count('/disputes/d9/reject'), 1);
    assert.equal((await answer(order, 'HSS', { disputeId: 'd9', status: 'REJECTED' })).external.dispute.result, 'rejected');
    assert.equal((await move(order, 'canceled', { cancellationCode: '503' })).status, 200);
    assert.equal((await answer(order, 'CAN')).status, 'canceled');
  });

  it('erro do iFood numa ação: o quadro não muda e a sessão da pessoa continua', async () => {
    const order = await place();
    fake.fail('/confirm', 401, 401, 409);
    assert.equal((await move(order, 'preparing')).status, 502);
    assert.equal((await move(order, 'preparing')).status, 409);
    assert.equal((await repos.orders.get(order.id)).external.pendingAction, null);
    assert.equal((await ctx.agency.get('/api/auth/me')).status, 200);
    const swap = await ctx.agency.put(`/api/restaurants/${shop.id}`, { ifood: { enabled: true, provider: 'simulated' } });
    assert.match(swap.data.error, /em andamento/, 'pedido aberto segura a troca de ligação');
    await answer(order, 'CAN');
  });

  it('credencial recusada no meio: o pedido espera e entra quando ela volta, sem gastar as tentativas', async () => {
    const order = apiOrder(A);
    fake.orders.set(order.id, order);
    fake.emit(A, order.id, 'PLC');
    const second = apiOrder(A);
    fake.orders.set(second.id, second);
    fake.emit(A, second.id, 'PLC');
    fake.fail(`/orders/${order.id}`, 401, 401);
    await quietly(() => ifood.sync());
    assert.equal(fake.count(`/orders/${second.id}`), 0, 'depois da recusa, não insiste com os outros pedidos');
    assert.equal(await find(order.id), null);
    const [row] = await repos.ifoodEvents.pending();
    assert.equal(row.attempts, 0);
    await ifood.process(Date.now() + 61e3);
    assert.equal((await find(order.id)).status, 'new');
  });

  it('respostas que se cruzam: o resultado do evento e a ação de outra pessoa não se perdem', async () => {
    const order = await place();
    const open = (id, extra) => answer(order, 'HSD', { disputeId: id, message: 'Demorou', ...extra });
    await open('d1', { expiresAt: new Date(Date.now() + 60e3).toISOString() });
    const { rejectDispute, confirm } = api;
    try {
      api.rejectDispute = async () => { await answer(order, 'HSS', { disputeId: 'd1', status: 'REJECTED' }); };
      const saved = await ctx.agency.post(`/api/orders/${order.id}/dispute`, { accept: false, reason: 'Já saiu' });
      assert.deepEqual([saved.data.external.dispute.result, saved.data.external.dispute.answer], ['rejected', 'rejected']);
      api.confirm = async () => { await move(order, 'canceled', { cancellationCode: '503' }); throw new Error('falhou'); };
      await move(order, 'preparing');
      assert.equal((await repos.orders.get(order.id)).external.pendingAction.to, 'canceled');
    } finally { Object.assign(api, { rejectDispute, confirm }); }
    await open('d2'); // sem prazo informado
    assert.ok((await ctx.agency.get(`/api/orders?restaurantId=${shop.id}&disputes=1`)).data.some((o) => o.id === order.id));
    assert.equal((await answer(order, 'HSS', { disputeId: 'd1', status: 'REJECTED' })).external.dispute.result, undefined, 'encerramento de outra negociação');
    await answer(order, 'CAN');
  });

  it('servidor sem as credenciais: avisa na subida quais restaurantes estão sem pedidos', async () => {
    const logs = [];
    const { warn } = ifood.logger;
    ifood.logger.warn = (m) => logs.push(m);
    try { await ifood.warnUnconfigured(); } finally { ifood.logger.warn = warn; }
    assert.match(logs.join(), /NÃO estão chegando \(Loja Real\)/);
  });

  it('iFood fora do ar: para no primeiro grupo de lojas', async () => {
    fake.merchants.add(B);
    const other = (await ctx.agency.post('/api/restaurants', { name: 'Loja C', ifood: { enabled: true, provider: 'api', merchantId: B } })).data;
    api.batchSize = 1;
    const start = fake.count(POLL);
    try {
      fake.fail(POLL, 503, 503);
      await quietly(() => ifood.sync());
      assert.equal(fake.count(POLL) - start, 1);
    } finally { api.batchSize = 100; fake.forced.length = 0; }
    ifood.polling = {};
    await repos.restaurants.remove(other.id);
    fake.merchants.delete(B);
  });

  it('404 no detalhe: poucas tentativas, um aviso, e o problema fica visível para quem abre depois', async () => {
    const before = problems.length;
    fake.emit(A, 'nao-existe', 'PLC');
    await quietly(async () => { await ifood.sync(); for (let i = 1; i < 10; i += 1) await ifood.process(Date.now() + i * 36e5); });
    assert.equal(fake.count('/orders/nao-existe'), 3);
    assert.equal(problems.length - before, 1);
    assert.match((await ctx.agency.get('/api/ifood/problems')).data.map((p) => p.message).join(), /1 pedido do iFood não pôde ser lido/);
    ifood.polling = { api: { failures: 3 } };
    assert.match((await ctx.agency.get('/api/ifood/problems')).data[0].message, /Loja Real: os pedidos do iFood não estão chegando/);
    ifood.polling = {};
    const stranger = (await ctx.agency.post('/api/restaurants', { name: 'Sem iFood' })).data;
    assert.deepEqual((await ctx.agency.get(`/api/ifood/problems?restaurantId=${stranger.id}`)).data, []);
  });

  it('detalhe que não abre: avisa na segunda falha, a tempo do aceite, e uma vez só', async () => {
    const order = apiOrder(A);
    fake.orders.set(order.id, order);
    const before = problems.length;
    const visible = async () => (await ctx.agency.get('/api/ifood/problems')).data.filter((p) => /lido/.test(p.message)).length;
    const hidden = await visible();
    fake.fail(`/orders/${order.id}`, 500, 500, 500, 500, 500, 500);
    fake.emit(A, order.id, 'PLC');
    await quietly(async () => {
      await ifood.sync();
      assert.equal(problems.length, before, 'uma falha só pode ser passageira');
      await ifood.process(Date.now() + 40e3);
      assert.equal(problems.length, before + 1);
      assert.match(problems.at(-1).message, /Loja Real.*8 minutos/);
      assert.ok((await visible()) >= Math.max(hidden, 1));
      for (const s of [120, 300, 600, 1200, 2400]) await ifood.process(Date.now() + s * 1000);
    });
    assert.equal(problems.length, before + 1, 'e não repete ao desistir');
    assert.equal(fake.count(`/orders/${order.id}`, 'GET'), 6, 'os limites de tentativa não mudam');
    // Lido depois: sai da lista
    const recovered = apiOrder(A);
    fake.orders.set(recovered.id, recovered);
    fake.fail(`/orders/${recovered.id}`, 500, 500);
    fake.emit(A, recovered.id, 'PLC');
    await quietly(async () => { await ifood.sync(); await ifood.process(Date.now() + 40e3); });
    const listed = (await repos.ifoodEvents.lostSince(new Date(Date.now() - 36e5).toISOString())).find((l) => l.restaurantId === shop.id).orders;
    await ifood.process(Date.now() + 200e3);
    assert.equal((await find(recovered.id)).status, 'new');
    assert.equal((await repos.ifoodEvents.lostSince(new Date(Date.now() - 36e5).toISOString())).find((l) => l.restaurantId === shop.id).orders, listed - 1);
  });

  it('planilha: não repete o que a integração trouxe, mesmo religada, sem hora ou de antes da ligação', async () => {
    const at = (days, h, min = 0) => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, h, min); };
    const two = (n) => String(n).padStart(2, '0');
    const date = (d, time = true) => `${two(d.getDate())}/${two(d.getMonth() + 1)}/${d.getFullYear()}${time ? ` ${two(d.getHours())}:${two(d.getMinutes())}` : ''}`;
    const r = (await ctx.agency.post('/api/restaurants', { name: 'Loja Planilha', ifood: { enabled: false, provider: 'api', merchantId: B } })).data;
    const setup = { enabled: true, provider: 'api', merchantId: B, connectedAt: at(-10, 10).toISOString(), past: [] };
    await repos.restaurants.update(r.id, { ifood: setup });
    const off = (await ctx.agency.put(`/api/restaurants/${r.id}`, { ifood: { ...setup, enabled: false } })).data;
    assert.equal(off.ifood.past.length, 1);
    await repos.restaurants.update(r.id, { ifood: { ...off.ifood, past: [{ from: at(-10, 10).toISOString(), to: at(-5, 10).toISOString() }] } });
    await repos.orders.createUnique({ restaurantId: r.id, orderId: 'ifood-antigo', source: 'ifood', status: 'completed', createdAt: new Date(at(-10, 9, 30).getTime() + 20e3).toISOString(), value: 10, items: [], external: { simulated: false } });
    const why = async (value) => {
      const { data } = await ctx.agency.post('/api/orders/import/preview', { restaurantId: r.id, channel: 'iFood', rows: [{ line: 1, orderId: 'P1', date: value, total: '10' }] });
      return data.errors[0]?.error || 'entra';
    };
    assert.match(await why(date(at(-7, 12))), /integração ligada/, 'período anterior');
    assert.match(await why(date(at(-7, 0), false)), /integração ligada/, 'dia inteiro ligado');
    assert.match(await why(date(at(-10, 0), false)), /a hora/, 'dia em que ligou');
    assert.match(await why(date(at(-10, 9, 30))), /já chegou/, 'recebido de antes da ligação');
    assert.equal(await why(date(at(-10, 8))), 'entra');
    assert.equal(await why(date(at(-3, 0), false)), 'entra', 'depois de desligar');
    // Venda que a integração perdeu: entra com a confirmação da agência; a que chegou, nunca
    await repos.orders.createUnique({ restaurantId: r.id, orderId: 'ifood-novo', source: 'ifood', status: 'completed', createdAt: at(-8, 20, 15).toISOString(), value: 10, items: [], external: { simulated: false, displayId: '7788' } });
    const rows = [
      { line: 1, orderId: 'L1', date: date(at(-7, 12)), total: '10' },
      { line: 2, orderId: 'L2', date: date(at(-8, 20, 15)), total: '10' },
      { line: 3, orderId: '#7788', date: date(at(-8, 20, 19)), total: '10' },
      { line: 4, orderId: 'L4', date: date(at(-8, 0), false), total: '10' },
      { line: 5, orderId: 'L5', date: date(at(-6, 0), false), total: '10' },
    ];
    const body = { restaurantId: r.id, channel: 'iFood', rows };
    const plain = (await ctx.agency.post('/api/orders/import/preview', body)).data;
    assert.deepEqual([plain.toImport, plain.notReceived], [0, 2]);
    const sure = (await ctx.agency.post('/api/orders/import/preview', { ...body, includeMissing: true })).data;
    assert.deepEqual([sure.toImport, sure.notReceived], [2, 2]);
    assert.deepEqual(sure.errors.map((e) => e.orderId), ['L2', '#7788', 'L4']);
    assert.equal((await ctx.agency.post('/api/orders/import', { ...body, includeMissing: true })).data.imported, 2);
    await repos.restaurants.remove(r.id);
  });

  it('planilha: número repetido em outro horário, dia sem hora e pedido que ainda pode chegar', async () => {
    const at = (days, h, min = 0) => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, h, min); };
    const two = (n) => String(n).padStart(2, '0');
    const date = (d, time = true) => `${two(d.getDate())}/${two(d.getMonth() + 1)}/${d.getFullYear()}${time ? ` ${two(d.getHours())}:${two(d.getMinutes())}` : ''}`;
    const r = (await ctx.agency.post('/api/restaurants', { name: 'Loja Planilha 2', ifood: { enabled: false, provider: 'api', merchantId: B } })).data;
    await repos.restaurants.update(r.id, { ifood: { enabled: true, provider: 'api', merchantId: B, connectedAt: at(-10, 10).toISOString(), past: [] } });
    await repos.orders.createUnique({ restaurantId: r.id, orderId: 'ifood-ontem', source: 'ifood', status: 'completed', createdAt: at(-8, 23, 40).toISOString(), value: 10, items: [], external: { simulated: false, displayId: '1234' } });
    const recent = new Date(Date.now() - 2 * 36e5);
    const rows = [
      { line: 1, orderId: '1234', date: date(at(-7, 19, 40)), total: '50' }, // outro pedido, com o mesmo número curto
      { line: 2, orderId: 'S1', date: date(at(-10, 0), false), total: '10' }, // dia em que ligou, sem hora
      { line: 3, orderId: 'R1', date: date(recent), total: '10' },
    ];
    const body = { restaurantId: r.id, channel: 'iFood', rows };
    for (const includeMissing of [false, true]) {
      const { data } = await ctx.agency.post('/api/orders/import/preview', { ...body, includeMissing });
      assert.deepEqual([data.notReceived, data.toImport], [1, includeMissing ? 1 : 0], JSON.stringify(data.errors));
      assert.match(data.errors.find((e) => e.orderId === 'S1').error, /a hora/);
      assert.match(data.errors.find((e) => e.orderId === 'R1').error, /ainda pode chegar/);
    }
    assert.equal((await ctx.agency.post('/api/orders/import', { ...body, includeMissing: true })).data.imported, 1);

    // O evento do pedido importado chega depois: a venda não entra de novo. Um número igual de outro dia entra
    const event = (createdAt) => { const o = apiOrder(B, { displayId: '1234', createdAt: createdAt.toISOString() }); fake.orders.set(o.id, o); return { id: o.id, type: 'placed', orderId: o.id, merchantId: B, provider: 'api', createdAt: o.createdAt }; };
    const [late, other] = [event(new Date(at(-7, 19, 40).getTime() + 25e3)), event(at(-5, 19, 40))];
    await quietly(async () => { await ifood.handle(late, r.id); await ifood.handle({ ...late, type: 'concluded' }, r.id); await ifood.handle(other, r.id); });
    assert.equal(await repos.orders.findByOrderId(r.id, `ifood-${late.orderId}`), null);
    assert.ok(await repos.orders.findByOrderId(r.id, `ifood-${other.orderId}`));
    await repos.restaurants.remove(r.id);
  });

  it('detalhe adiado pelo iFood para depois do prazo: avisa já na primeira falha, uma vez só', async () => {
    const order = apiOrder(A);
    fake.orders.set(order.id, order);
    const before = problems.length;
    const lost = async () => (await repos.ifoodEvents.lostSince(new Date(Date.now() - 36e5).toISOString())).find((l) => l.restaurantId === shop.id)?.orders || 0;
    const hidden = await lost();
    fake.fail(`/orders/${order.id}`, { status: 429, headers: { 'Retry-After': '600' } }, 500);
    fake.emit(A, order.id, 'PLC');
    await quietly(async () => {
      await ifood.sync();
      assert.equal(problems.length, before + 1);
      assert.match(problems.at(-1).message, /8 minutos/);
      assert.equal(problems.at(-1).urgent, true);
      assert.equal(await lost(), hidden + 1, 'e fica no alto de Pedidos');
      await ifood.process(Date.now() + 601e3);
    });
    assert.equal(problems.length, before + 1);
    await ifood.process(Date.now() + 1300e3);
    assert.equal((await find(order.id)).status, 'new');
  });

  it('queda curta do iFood não deixa encerrar pedido em andamento; queda longa deixa', async () => {
    const order = await place();
    const stuck = async () => (await ctx.agency.get(`/api/orders/${order.id}`)).data.ifoodStuck;
    const { polling } = ifood;
    ifood.polling = {};
    fake.fail(POLL, 503, 503, 503);
    await quietly(async () => { for (let i = 0; i < 3; i += 1) await ifood.sync(['api']); });
    assert.equal(ifood.polling.api.failures, 3);
    assert.equal(await stuck(), false);
    assert.equal((await ctx.agency.post(`/api/orders/${order.id}/ifood/close`, { to: 'canceled' })).status, 400);
    assert.equal(ifood.isStuck(order, shop, Date.now() + 31 * 60e3), true);
    await ifood.sync(['api']);
    assert.equal(ifood.isStuck(order, shop, Date.now() + 31 * 60e3), false, 'voltou: conta de novo');
    ifood.polling = polling;
  });

  it('ritmo: nunca abaixo de 30 s; com falha espera mais, avisa uma vez e volta ao normal', async () => {
    ifood.polling = {};
    let now = Date.now();
    const realNow = Date.now;
    Date.now = () => now;
    const polls = async (seconds) => {
      const start = fake.count(POLL);
      for (let i = 0; i < seconds; i += 1) { now += 1000; await ifood.tick(); }
      return fake.count(POLL) - start;
    };
    try {
      await ifood.tick();
      assert.equal(await polls(29), 0, 'o simulador anda a 3 s; a API espera 30');
      assert.equal(await polls(91), 4);
      const before = problems.length;
      fake.fail(POLL, 503, 503, 503, 503);
      await quietly(async () => { await polls(30); assert.ok((await polls(200)) <= 3, 'a espera cresce'); await polls(300); });
      assert.equal(problems.length - before, 1);
      assert.match(problems.at(-1).message, /Loja Real: os pedidos do iFood não estão chegando/);
      await polls(300);
      assert.equal(await polls(90), 3, 'voltou ao ritmo normal');
    } finally { Date.now = realNow; }
  });

  it('loja que perde a permissão: um aviso, e as outras continuam', async () => {
    fake.merchants.add(B);
    const second = (await ctx.agency.post('/api/restaurants', { name: 'Loja B', ifood: { enabled: true, provider: 'api', merchantId: B } })).data;
    fake.merchants.delete(B);
    const before = problems.length;
    const order = await place();
    await ifood.sync();
    assert.ok(order);
    assert.deepEqual(problems.slice(before).map((p) => p.restaurantId), [second.id]);
  });
});
