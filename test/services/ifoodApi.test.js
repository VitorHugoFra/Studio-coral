const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { IfoodLog } = require('../../src/ifood/IfoodLog');
const { IfoodMerchantApi, mapOrder, mapEvent } = require('../../src/ifood/providers/IfoodMerchantApi');
const { startFakeIfood, apiOrder } = require('../helpers/fakeIfood');

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const TOKEN = '/oauth/token';
const POLL = '/events:polling';

describe('API do iFood: chamadas', () => {
  let fake;
  let api;
  let now;
  beforeEach(async () => {
    fake = await startFakeIfood({ merchants: [A, B] });
    now = Date.now();
    api = new IfoodMerchantApi({ clientId: fake.clientId, clientSecret: fake.clientSecret, baseUrl: fake.baseUrl, now: () => now });
  });
  afterEach(() => fake.close());

  it('token: um só para chamadas simultâneas, renovado antes de vencer pelo expiresIn', async () => {
    await Promise.all([api.fetchEvents([A]), api.fetchEvents([B]), api.fetchEvents([A, B])]);
    assert.equal(fake.count(TOKEN), 1);
    now += (10800 - 301) * 1000;
    await api.fetchEvents([A]);
    assert.equal(fake.count(TOKEN), 1);
    now += 2000;
    await api.fetchEvents([A]);
    assert.equal(fake.count(TOKEN), 2);
  });

  it('401: renova o token e repete uma vez só; o erro nunca chega ao painel como 401', async () => {
    fake.fail(POLL, 401);
    assert.deepEqual(await api.fetchEvents([A]), []);
    assert.deepEqual([fake.count(POLL), fake.count(TOKEN)], [2, 2]);
    fake.fail(POLL, 401, 401);
    await assert.rejects(api.fetchEvents([A]), (e) => e.unavailable && e.status === 502);
    assert.equal(fake.count(POLL), 4);
  });

  it('credencial recusada: para de insistir por alguns minutos e não mostra o segredo', async () => {
    api.clientSecret = 'errado-secreto';
    for (let i = 0; i < 3; i += 1) await assert.rejects(api.fetchEvents([A]), (e) => e.unavailable && /credenciais/.test(e.message) && !e.message.includes('errado-secreto'));
    assert.equal(fake.count(TOKEN), 1);
    api.clientSecret = fake.clientSecret;
    now += 5 * 60e3 + 1;
    assert.deepEqual(await api.fetchEvents([A]), []);
  });

  it('token com resposta cortada é falha passageira, e não credencial recusada', async () => {
    fake.fail(TOKEN, { status: 200 });
    await assert.rejects(api.fetchEvents([A]), (e) => e.retry && !e.unavailable);
    assert.deepEqual(await api.fetchEvents([A]), [], 'a próxima já funciona');
  });

  it('erros: 429 e 5xx podem ser repetidos, 4xx não, e nada se repete sozinho', async () => {
    fake.fail(POLL, { status: 429, headers: { 'X-RateLimit-Reset': '45' } }, 503, 422);
    await assert.rejects(api.fetchEvents([A]), (e) => e.retry && e.retryAfterMs === 45000 && e.status === 503);
    await assert.rejects(api.fetchEvents([A]), (e) => e.retry && e.status === 502);
    await assert.rejects(api.fetchEvents([A]), (e) => !e.retry && e.status === 400);
    assert.equal(fake.count(POLL), 3);
    await fake.close();
    await assert.rejects(api.fetchEvents([A]), (e) => e.retry && /não respondeu/.test(e.message));
  });

  it('loja sem permissão sai da consulta sem calar as outras', async () => {
    fake.merchants.delete(B);
    fake.emit(A, 'p1', 'PLC');
    assert.deepEqual((await api.fetchEvents([A, B])).map((e) => e.merchantId), [A]);
    assert.deepEqual(api.deniedMerchants(), [B]);
    assert.equal(fake.count(POLL), 2);
    await api.fetchEvents([A, B]);
    assert.equal(fake.count(POLL), 3, 'não pergunta de novo pela loja recusada');
    assert.deepEqual(await api.fetchEvents([B]), []);
    assert.equal(fake.count(POLL), 3);
    fake.merchants.add(B);
    assert.deepEqual(await api.testConnection(B), { name: 'Loja de Teste', state: 'CLOSED' });
    assert.deepEqual(api.deniedMerchants(), []);
  });

  it('lista de lojas vazia ou parcial não derruba loja com permissão', async () => {
    fake.fail(POLL, 403);
    fake.fail('/merchant/v1.0/merchants', { status: 200, data: [] });
    await assert.rejects(api.fetchEvents([A, B]), (e) => e.ifoodStatus === 403);
    assert.deepEqual(api.deniedMerchants(), []);
    assert.deepEqual(await api.fetchEvents([A, B]), []);
  });

  it('evento sem a loja: não confirma no escuro, passa a consultar loja por loja', async () => {
    fake.emit(B, 'p1', 'PLC', undefined, { withMerchant: false });
    assert.deepEqual(await api.fetchEvents([A, B]), []);
    assert.equal(api.batchSize, 1);
    assert.deepEqual((await api.fetchEvents([B])).map((e) => e.merchantId), [B]);
  });

  it('ações: rota, método e corpo de cada uma', async () => {
    const order = apiOrder(A);
    fake.orders.set(order.id, order);
    const ref = { id: order.id, merchantId: A };
    await api.confirm(ref);
    await api.readyToPickup(ref);
    await api.dispatch(ref);
    const [reason] = await api.cancellationReasons(ref);
    assert.deepEqual(reason, { code: '503', description: 'ITEM INDISPONÍVEL' });
    await api.requestCancellation(ref, { code: reason.code, reason: reason.description });
    await api.acceptDispute(ref, 'd1');
    await api.rejectDispute(ref, 'd2', { reason: 'Já saiu' });
    await api.acknowledge([{ id: 'e1', type: 'other' }]);
    const base = `/order/v1.0/orders/${order.id}`;
    assert.deepEqual(fake.requests.filter((r) => !r.path.endsWith(TOKEN)).map((r) => [r.method, r.path, r.raw]), [
      ['POST', `${base}/confirm`, ''],
      ['POST', `${base}/readyToPickup`, ''],
      ['POST', `${base}/dispatch`, ''],
      ['GET', `${base}/cancellationReasons`, ''],
      ['POST', `${base}/requestCancellation`, '{"cancellationCode":"503","reason":"ITEM INDISPONÍVEL"}'],
      ['POST', '/order/v1.0/disputes/d1/accept', '{}'],
      ['POST', '/order/v1.0/disputes/d2/reject', '{"reason":"Já saiu"}'],
      ['POST', '/events/v1.0/events/acknowledgment', '[{"id":"e1"}]'],
    ]);
  });
});

describe('API do iFood: registro das chamadas', () => {
  it('anota rota, resposta e eventos, sem segredo nem dados do cliente', async () => {
    const fake = await startFakeIfood({ merchants: [A] });
    const lines = [];
    const api = new IfoodMerchantApi({ clientId: fake.clientId, clientSecret: fake.clientSecret, baseUrl: fake.baseUrl, log: (l) => lines.push(l) });
    const order = apiOrder(A);
    fake.orders.set(order.id, order);
    fake.emit(A, order.id, 'PLC');
    await api.fetchEvents([A]);
    await api.getOrder({ id: order.id });
    await api.requestCancellation({ id: order.id }, { code: '503', reason: 'segredo-do-motivo' });
    fake.fail('/confirm', { status: 409, data: { error: { code: 'Conflict', message: 'já cancelado' } } });
    await assert.rejects(api.confirm({ id: order.id }));
    await fake.close();
    await assert.rejects(api.confirm({ id: order.id }));
    const all = lines.join('\n');
    assert.match(all, /POST \/authentication\/v1\.0\/oauth\/token 200 \d+ms/);
    assert.match(all, new RegExp(`evento PLC \\(PLC\\) id \\S+ pedido ${order.id}`));
    assert.match(all, /motivo do cancelamento: 503/);
    assert.match(all, /confirm 409 \d+ms\n {2}recusado: Conflict já cancelado/);
    assert.match(lines.at(-1), /confirm sem resposta/);
    assert.ok(![fake.clientSecret, ...fake.tokens, 'Maria', '52998224725', 'Rua A', 'segredo-do-motivo'].some((s) => all.includes(s)));
  });

  it('arquivo por dia, apaga os de mais de 30 dias e não derruba nada se não conseguir gravar', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ifood-log-'));
    try {
      fs.writeFileSync(path.join(dir, '2026-01-01.log'), 'velho');
      fs.writeFileSync(path.join(dir, 'anotacoes.txt'), 'fica');
      let now = Date.parse('2026-12-29T23:59:59Z');
      const log = new IfoodLog({ dir, now: () => now });
      log.write('um');
      await log.write('dois\nlinhas');
      now += 2000;
      await log.write('três');
      assert.deepEqual(fs.readdirSync(dir).sort(), ['2026-12-29.log', '2026-12-30.log', 'anotacoes.txt']);
      assert.equal(fs.readFileSync(path.join(dir, '2026-12-29.log'), 'utf8'), '2026-12-29T23:59:59.000Z um\n2026-12-29T23:59:59.000Z dois linhas\n');
      const warnings = [];
      const broken = new IfoodLog({ dir: path.join(dir, 'anotacoes.txt'), logger: { warn: (...a) => warnings.push(a) } });
      await broken.write('a');
      await broken.write('b');
      assert.equal(warnings.length, 1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('API do iFood: tradução', () => {
  it('pedido: preço com complementos, descontos por quem paga, cobrança, troco e nada de telefone ou CPF', () => {
    const o = mapOrder(apiOrder(A));
    assert.deepEqual(o.items[0], { name: 'Lasanha', qty: 2, price: 60, note: 'sem queijo', options: [{ name: 'Bacon', qty: 2 }, { name: 'Bem passado', qty: 1 }] });
    assert.deepEqual(o.discounts.map((d) => [d.value, d.sponsor, d.target]), [[15, 'ifood', 'order'], [10, 'merchant', 'order'], [5, 'merchant', 'delivery'], [3, 'other', 'order']]);
    assert.deepEqual([o.fulfillment, o.deliveredBy, o.pending, o.changeFor, o.paymentLabel, o.total], ['delivery', 'merchant', 106, 150, 'Dinheiro', 106]);
    assert.equal(o.address.complement, 'ap 1 · portão azul');
    assert.equal(o.notes, 'Sem talher');
    assert.ok(!/52998224725|12345678|0800/.test(JSON.stringify(o)));
  });

  it('outros tipos: retirada paga e agendada, mesa, e campos desconhecidos ou ausentes não quebram', () => {
    const pickup = mapOrder(apiOrder(A, { orderType: 'TAKEOUT', orderTiming: 'SCHEDULED', delivery: undefined, takeout: { takeoutDateTime: '2027-01-05T20:00:00Z' }, payments: { prepaid: 106, pending: 0, methods: [{ method: 'PIX', prepaid: true, value: 106 }] } }));
    assert.deepEqual([pickup.fulfillment, pickup.address, pickup.pending, pickup.paymentLabel, pickup.scheduledFor], ['pickup', null, 0, 'Pago pelo iFood', '2027-01-05T20:00:00.000Z']);
    assert.deepEqual([pickup.paidLabel, pickup.preparationStart], ['Pix', null]);
    // Bandeira do que já foi pago, e o início do preparo só no agendado
    const card = { prepaid: true, method: 'CREDIT', type: 'ONLINE', value: 100, card: { brand: 'VISA' } };
    const mixed = mapOrder(apiOrder(A, { preparationStartDateTime: '2027-01-05T19:00:00Z', payments: { prepaid: 100, pending: 6, methods: [card, { method: 'CASH', type: 'OFFLINE', prepaid: false, value: 6 }] } }));
    assert.deepEqual([mixed.pending, mixed.paymentLabel, mixed.paidLabel, mixed.preparationStart], [6, 'Dinheiro', 'Crédito VISA', null]);
    assert.equal(mapOrder(apiOrder(A, { orderTiming: 'SCHEDULED', preparationStartDateTime: '2027-01-05T19:00:00Z' })).preparationStart, '2027-01-05T19:00:00.000Z');
    const table = mapOrder(apiOrder(A, { orderType: 'INDOOR', extraInfo: null, indoor: { table: '12' } }));
    assert.deepEqual([table.fulfillment, table.notes], ['onsite', 'Mesa 12']);
    const odd = mapOrder({ id: 'x', orderType: 'DRONE', createdAt: 'nada' });
    assert.deepEqual([odd.fulfillment, odd.items, odd.discounts, odd.createdAt], [null, [], [], null]);
  });

  it('eventos: códigos curtos e completos, negociação, e o desconhecido vira "other"', () => {
    const type = (code, fullCode, orderId = 'p') => mapEvent({ id: '1', code, fullCode, orderId }).type;
    assert.deepEqual(['PLC', 'CFM', 'RTP', 'DSP', 'CLT', 'CON', 'CAN', 'CARF', 'HSS', 'XYZ'].map((c) => type(c)), ['placed', 'confirmed', 'ready', 'dispatched', 'dispatched', 'concluded', 'canceled', 'cancel_denied', 'dispute_settled', 'other']);
    assert.equal(type('???', 'CANCELLED'), 'canceled');
    assert.equal(type('PLC', null, null), 'other', 'sem pedido não há o que tratar');
    const dispute = mapEvent({ id: '1', code: 'HSD', orderId: 'p', metadata: { disputeId: 'd', action: 'PROPOSED_AMOUNT_REFUND', message: 'Veio frio', expiresAt: '2027-01-05T20:00:00Z', timeoutAction: 'ACCEPT_CANCELLATION' } }).dispute;
    assert.deepEqual(dispute, { id: 'd', message: 'Pedido de reembolso: Veio frio', expiresAt: '2027-01-05T20:00:00.000Z', timeoutAction: 'ACCEPT_CANCELLATION' });
    assert.equal(mapEvent({ id: '1', code: 'HSS', orderId: 'p', metadata: { status: 'REJECTED' } }).result, 'rejected');
  });
});
