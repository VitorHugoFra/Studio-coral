const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp } = require('../helpers/app');
const { SimulatedIfood } = require('../../src/ifood/providers/SimulatedIfood');
const { IfoodService } = require('../../src/services/IfoodService');
const { IfoodGateway, IfoodError } = require('../../src/ifood/IfoodGateway');

const MENU = [{ id: 'm1', name: 'Lasanha', price: 62.9 }, { id: 'm2', name: 'Suco', price: 10 }];
const ITEMS = [{ name: 'Lasanha', qty: 2, price: 60, note: 'sem queijo', options: [{ name: 'Bacon', qty: 1 }] }];
const MIN = 60e3;

describe('iFood simulado: eventos, status, prazo, cancelamento, negociação, contatos e planilha', () => {
  let ctx;
  let repos;
  let ifood;
  let on; // restaurante com o iFood ligado
  const gateway = new SimulatedIfood();
  const published = [];
  const find = (placed) => repos.orders.findByOrderId(on.id, `ifood-${placed.id}`);
  const fresh = (order) => repos.orders.get(order.id);
  const refOf = (order) => ({ id: order.external.id, merchantId: on.id });
  const receive = async (data = {}) => {
    const placed = gateway.placeOrder(on.id, MENU, { items: ITEMS, fulfillment: 'delivery', deliveredBy: 'merchant', ...data });
    await ifood.sync();
    return find(placed);
  };
  const move = (order, status, extra = {}) => ctx.agency.put(`/api/orders/${order.id}/status`, { status, ...extra });
  const accept = async (order) => { await move(order, 'preparing'); await ifood.sync(); };
  const callsOf = (order) => gateway.calls.filter((c) => c[1] === order.external.id).map((c) => c[0]);
  /** Roda sem os avisos esperados no log. */
  const quietly = async (fn) => {
    const { warn } = ifood.logger;
    ifood.logger.warn = () => {};
    try { return await fn(); } finally { ifood.logger.warn = warn; }
  };

  before(async () => {
    ctx = await startApp({ overrides: { 'ifood.gateway': () => gateway } });
    repos = ctx.container.resolve('repos');
    ifood = ctx.container.resolve('ifood');
    const events = ctx.container.resolve('events');
    const publish = events.publish.bind(events);
    events.publish = (type, data) => { published.push([type, data]); publish(type, data); };
    on = (await ctx.agency.post('/api/restaurants', { name: 'Casa iFood', menu: MENU, ifood: { enabled: true } })).data;
  });
  after(async () => { await ctx?.close(); });

  it('configuração: guarda desde quando está ligado e sem credenciais, recusa a API real', async () => {
    assert.equal(on.ifood.enabled, true);
    const again = (await ctx.agency.put(`/api/restaurants/${on.id}`, { ifood: { enabled: true, connectedAt: '2000-01-01' } })).data;
    assert.equal(again.ifood.connectedAt, on.ifood.connectedAt, 'salvar de novo não muda a data');
    assert.equal((await ctx.agency.put(`/api/restaurants/${on.id}`, { ifood: { enabled: true, provider: 'api' } })).status, 400);
    const off = (await ctx.agency.post('/api/restaurants', { name: 'Casa Sem iFood', menu: MENU })).data;
    assert.equal((await ctx.agency.post(`/api/restaurants/${off.id}/ifood/simulate`)).status, 400);
    gateway.placeOrder(off.id, MENU);
    await ifood.sync();
    assert.equal((await repos.orders.list({ restaurantId: off.id })).length, 0, 'desligado não recebe');
    assert.equal(new IfoodGateway().minPollSeconds, 30, 'provedor de verdade: nunca abaixo de 30 s');
  });

  it('pedido novo: uma vez só, sem contato, com complementos, descontos separados e o valor a cobrar', async () => {
    const order = await receive({
      phone: '5531999990000', cpf: '52998224725', deliveryFee: 8, additionalFees: 1, pending: 89, changeFor: 100, paymentLabel: 'Dinheiro',
      discounts: [{ value: 20, sponsor: 'merchant', target: 'order' }, { value: 15, sponsor: 'ifood', target: 'order' }, { value: 5, sponsor: 'merchant', target: 'delivery' }],
    });
    assert.deepEqual([order.source, order.status, order.subtotal, order.discount, order.value], ['ifood', 'new', 120, 20, 100], 'só o desconto da loja nos itens reduz a venda');
    assert.deepEqual([order.external.total, order.external.pending, order.external.changeFor], [89, 89, 100]);
    assert.equal(order.external.discounts.find((d) => d.sponsor === 'ifood').value, 15, 'guardado para a nota fiscal');
    assert.deepEqual(order.items[0].options, [{ name: 'Bacon', qty: 1 }]);
    assert.deepEqual([order.contactId, order.phone, order.cpf], [null, null, null]);
    assert.ok(!JSON.stringify(order).includes('99999') && !JSON.stringify(order).includes('52998224725'), 'telefone e CPF não são guardados');
    assert.equal((await repos.contacts.byRestaurant(on.id)).length, 0);
    assert.equal(gateway.events.filter((e) => e.merchantId === on.id).length, 0, 'leitura confirmada');

    gateway.emit('placed', refOf(order)); // outro evento do mesmo pedido
    gateway.emit('other', refOf(order));
    await ifood.sync();
    assert.equal((await ctx.agency.get(`/api/orders?restaurantId=${on.id}&active=1`)).data.filter((o) => o.orderId === order.orderId).length, 1);
    assert.equal(gateway.events.filter((e) => e.merchantId === on.id).length, 0, 'evento que não usamos também é confirmado');
    const found = (await ctx.agency.get(`/api/orders?restaurantId=${on.id}&search=${encodeURIComponent(`#${order.external.displayId}`)}`)).data;
    assert.ok(found.some((o) => o.id === order.id), 'busca pelo número do iFood');
    assert.equal((await receive({ fulfillment: 'onsite' })).fulfillment, 'onsite');
  });

  it('o quadro só avança com o evento; duas pessoas não mandam a mesma ação; o iFood conclui', async () => {
    const order = await receive();
    assert.match((await move(order, 'dispatched')).data.error, /Aceite o pedido antes/);
    const both = await Promise.all([move(order, 'preparing'), move(order, 'preparing')]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
    const sent = both.find((r) => r.status === 200).data;
    assert.deepEqual([sent.status, sent.external.pendingAction.to], ['new', 'preparing'], 'aceito pela chamada, mas esperando o evento');
    await ifood.sync();
    const accepted = await fresh(order);
    assert.deepEqual([accepted.status, accepted.external.pendingAction, accepted.statusLog.at(-1).by], ['preparing', null, 'Equipe Teste']);
    await move(order, 'dispatched');
    await ifood.sync();
    assert.equal((await fresh(order)).status, 'dispatched');
    assert.deepEqual(callsOf(order), ['confirm', 'dispatch']);
    assert.match((await move(order, 'completed')).data.error, /Quem conclui o pedido é o iFood/);
    gateway.advance(MIN);
    await ifood.sync();
    assert.deepEqual([(await fresh(order)).status, (await fresh(order)).statusLog.at(-1).by], ['completed', 'iFood']);
    gateway.emit('canceled', refOf(order), { reason: 'Cliente não recebeu.' });
    await ifood.sync();
    assert.equal((await fresh(order)).status, 'canceled', 'o iFood pode cancelar depois de concluído');
  });

  it('fora do ar: o quadro não muda e dá para tentar de novo; sem evento, a ação destrava depois de 2 min', async () => {
    const order = await receive();
    gateway.fail = true;
    try { assert.equal((await move(order, 'preparing')).status, 502); } finally { gateway.fail = false; }
    assert.deepEqual([(await fresh(order)).status, (await fresh(order)).external.pendingAction], ['new', null]);
    await repos.orders.mergeExternal(order, { pendingAction: { to: 'preparing', at: new Date(Date.now() - 3 * MIN).toISOString() } });
    assert.equal((await move(order, 'preparing')).status, 200);
  });

  it('entrega pelo iFood e retirada usam "pronto"; a coleta fica registrada', async () => {
    const byIfood = await receive({ deliveredBy: 'ifood', pickupCode: '4321' });
    assert.equal(byIfood.external.pickupCode, '4321');
    await accept(byIfood);
    await move(byIfood, 'dispatched');
    await ifood.sync();
    let now = await fresh(byIfood);
    assert.deepEqual([now.status, !!now.external.readyAt, now.external.dispatchedAt], ['dispatched', true, undefined]);
    gateway.advance(20e3);
    await ifood.sync();
    now = await fresh(byIfood);
    assert.ok(now.external.dispatchedAt, 'o entregador coletou');
    assert.deepEqual(callsOf(byIfood), ['confirm', 'readyToPickup']);

    const pickup = await receive({ fulfillment: 'pickup' });
    await accept(pickup);
    await move(pickup, 'dispatched');
    await ifood.sync();
    assert.deepEqual([(await fresh(pickup)).status, callsOf(pickup)], ['dispatched', ['confirm', 'readyToPickup']]);

    const own = await receive();
    await accept(own);
    gateway.emit('ready', refOf(own));
    await ifood.sync();
    assert.equal((await fresh(own)).status, 'preparing', 'pronto não é "saiu" na entrega da loja');
  });

  it('eventos atrasados não voltam o status', async () => {
    const order = await receive();
    gateway.emit('dispatched', refOf(order));
    await ifood.sync();
    gateway.emit('confirmed', refOf(order));
    await ifood.sync();
    assert.equal((await fresh(order)).status, 'dispatched');
  });

  it('prazo de 8 minutos: avisa uma vez perto do fim, e sem aceite o iFood cancela', async () => {
    const order = await receive();
    const warnings = () => published.filter(([type, o]) => type === 'ifood:deadline' && o.id === order.id).length;
    assert.equal(new Date(order.external.confirmBy) - new Date(order.createdAt), 8 * MIN);
    await ifood.warnDeadlines(new Date(order.createdAt).getTime() + 4 * MIN);
    assert.equal(warnings(), 0);
    await ifood.warnDeadlines(new Date(order.createdAt).getTime() + 6 * MIN);
    await ifood.warnDeadlines(new Date(order.createdAt).getTime() + 6.5 * MIN);
    assert.equal(warnings(), 1);
    // Aceite que o iFood nunca respondeu: o aviso volta a valer
    const ignored = await receive();
    await repos.orders.mergeExternal(ignored, { pendingAction: { to: 'preparing', at: new Date(new Date(ignored.createdAt).getTime() + MIN).toISOString() } });
    await ifood.warnDeadlines(new Date(ignored.createdAt).getTime() + 5.5 * MIN);
    assert.ok(published.some(([type, o]) => type === 'ifood:deadline' && o.id === ignored.id));
    gateway.advance(8 * MIN);
    await ifood.sync();
    const lost = await fresh(order);
    assert.equal(lost.status, 'canceled');
    assert.match(lost.statusLog.at(-1).note, /8 minutos/);
  });

  it('agendado: o prazo conta do início do preparo, com um lembrete logo depois de chegar', async () => {
    const placed = Date.now();
    const preparationStart = new Date(placed + 180 * MIN).toISOString();
    const order = await receive({ preparationStart, scheduledFor: new Date(placed + 220 * MIN).toISOString() });
    assert.equal(new Date(order.external.confirmBy) - new Date(preparationStart), 8 * MIN);
    const at = new Date(order.createdAt).getTime();
    const sent = () => published.filter(([type, o]) => type === 'ifood:deadline' && o.id === order.id).map(([, o]) => o.reminder);
    await ifood.warnDeadlines(at + 4 * MIN);
    assert.deepEqual(sent(), []);
    await ifood.warnDeadlines(at + 5.5 * MIN);
    await ifood.warnDeadlines(at + 6 * MIN);
    assert.deepEqual(sent(), [true], 'um lembrete só');
    await ifood.warnDeadlines(new Date(order.external.confirmBy).getTime() - 2 * MIN);
    await ifood.warnDeadlines(new Date(order.external.confirmBy).getTime() - MIN);
    assert.deepEqual(sent(), [true, false], 'e o aviso do prazo');
    await accept(order);
    assert.equal((await fresh(order)).status, 'preparing');
  });

  it('cancelar: exige um motivo do iFood; aceito cancela pelo evento; negado mostra o motivo', async () => {
    const accepted = await receive();
    const reasons = (await ctx.agency.get(`/api/orders/${accepted.id}/cancellation-reasons`)).data;
    assert.ok(reasons.length && reasons[0].code && reasons[0].description);
    assert.equal((await move(accepted, 'canceled')).data.error, 'Escolha o motivo do cancelamento.');
    assert.equal((await move(accepted, 'canceled', { cancellationCode: '999' })).status, 400);
    const res = await move(accepted, 'canceled', { cancellationCode: reasons[0].code });
    assert.deepEqual([res.data.status, res.data.external.pendingAction.to], ['new', 'canceled']);
    assert.equal((await move(accepted, 'preparing')).status, 409, 'cancelamento em andamento segura as outras ações');
    await ifood.sync();
    const done = await fresh(accepted);
    assert.deepEqual([done.status, done.statusLog.at(-1).by, done.statusLog.at(-1).note], ['canceled', 'Equipe Teste', reasons[0].description]);

    const denied = await receive();
    gateway.denyCancellation = true;
    try { await move(denied, 'canceled', { cancellationCode: '503' }); } finally { gateway.denyCancellation = false; }
    await ifood.sync();
    const kept = await fresh(denied);
    assert.deepEqual([kept.status, kept.external.error, kept.external.pendingAction], ['new', 'Cancelamento negado pelo iFood.', null]);
    await accept(denied);
    assert.deepEqual([(await fresh(denied)).status, (await fresh(denied)).external.error], ['preparing', null], 'segue normal');
  });

  it('negociação: lista as abertas, exige motivo para recusar, e sem resposta vale a ação automática', async () => {
    const order = await receive();
    await accept(order);
    const open = async () => (await ctx.agency.get(`/api/orders?restaurantId=${on.id}&disputes=1`)).data.map((o) => o.id);
    const answer = (o, body) => ctx.agency.post(`/api/orders/${o.id}/dispute`, body);
    assert.equal((await answer(order, { accept: true })).status, 400, 'sem negociação aberta');
    assert.equal((await ctx.agency.post(`/api/orders/${order.id}/ifood/simulate-dispute`)).status, 202);
    await ifood.sync();
    assert.deepEqual(await open(), [order.id]);
    assert.ok(published.some(([type, o]) => type === 'ifood:dispute' && o.id === order.id));
    assert.equal((await answer(order, { accept: false })).data.error, 'Explique por que está recusando.');
    assert.equal((await answer(order, { accept: false, reason: 'Já saiu' })).data.external.dispute.answer, 'rejected');
    assert.deepEqual(await open(), []);
    await ifood.sync();
    assert.deepEqual([(await fresh(order)).status, (await fresh(order)).external.dispute.result], ['preparing', 'rejected']);

    gateway.openDispute(refOf(order));
    await ifood.sync();
    await answer(order, { accept: true });
    await ifood.sync();
    assert.equal((await fresh(order)).status, 'canceled');

    const ignored = await receive();
    await accept(ignored);
    gateway.openDispute(refOf(ignored));
    await ifood.sync();
    gateway.advance(5 * MIN);
    await ifood.sync();
    assert.deepEqual([(await fresh(ignored)).status, (await fresh(ignored)).external.dispute.result], ['canceled', 'expired']);
  });

  it('evento gravado antes de confirmar a leitura: falha passageira é repetida em ordem; erro 4xx não', async () => {
    const { getOrder } = gateway;
    let reads = 0;
    const failWith = (err) => { reads = 0; gateway.getOrder = async () => { reads += 1; throw err; }; };
    try {
      const placed = gateway.placeOrder(on.id, MENU, { items: ITEMS });
      gateway.emit('confirmed', { id: placed.id, merchantId: on.id });
      failWith(new IfoodError('instável'));
      await quietly(() => ifood.sync());
      assert.equal(gateway.events.filter((e) => e.orderId === placed.id).length, 0, 'já está no banco: a leitura foi confirmada');
      assert.equal(reads, 1, 'o segundo evento espera o primeiro');
      await ifood.sync();
      assert.equal(reads, 1, 'espera antes de tentar de novo');
      gateway.getOrder = getOrder;
      await ifood.process(Date.now() + MIN);
      assert.equal((await find(placed)).status, 'preparing');

      const gone = gateway.placeOrder(on.id, MENU, { items: ITEMS });
      failWith(new IfoodError('não encontrado', { status: 404, retry: false }));
      const problems = () => published.filter(([type]) => type === 'ifood:problem').length;
      const before4xx = problems();
      await quietly(async () => { await ifood.sync(); await ifood.process(Date.now() + 60 * MIN); });
      assert.deepEqual([reads, problems() - before4xx], [1, 1], 'uma tentativa e um aviso no painel');

      const flaky = gateway.placeOrder(on.id, MENU, { items: ITEMS });
      for (const type of ['confirmed', 'dispatched', 'concluded']) gateway.emit(type, { id: flaky.id, merchantId: on.id });
      failWith(new IfoodError('instável'));
      await quietly(async () => { await ifood.sync(); for (let i = 1; i <= 30; i += 1) await ifood.process(Date.now() + i * 60 * MIN); });
      assert.ok(reads <= 9, `leu o mesmo pedido ${reads} vezes (o iFood bloqueia acima de 10)`);
      assert.equal(await find(gone), null);
    } finally { gateway.getOrder = getOrder; }
  });

  it('o restaurante vê e move só os dele; os botões de teste são da agência', async () => {
    const other = (await ctx.agency.post('/api/restaurants', { name: 'Outra Casa', menu: MENU })).data;
    const login = async (restaurant, email) => {
      await ctx.agency.post(`/api/restaurants/${restaurant.id}/users`, { name: 'Dona', email, password: 'senha-dona-123' });
      const client = ctx.client();
      await client.login(email, 'senha-dona-123');
      return client;
    };
    const owner = await login(on, 'dona@ifood.com.br');
    const stranger = await login(other, 'outra@ifood.com.br');
    assert.equal((await owner.post(`/api/restaurants/${on.id}/ifood/simulate`)).status, 403);
    const made = await ctx.agency.post(`/api/restaurants/${on.id}/ifood/simulate`);
    assert.equal(made.status, 202, JSON.stringify(made.data));
    await ifood.sync();
    const order = (await owner.get(`/api/orders?search=${made.data.displayId}`)).data[0];
    assert.ok(MENU.some((m) => m.name === order.items[0].name), 'usa o cardápio');
    assert.equal((await owner.put(`/api/orders/${order.id}/status`, { status: 'preparing' })).status, 200);
    assert.equal((await owner.get(`/api/orders/${order.id}/cancellation-reasons`)).status, 200);
    assert.equal((await owner.post(`/api/orders/${order.id}/ifood/simulate-dispute`)).status, 403);
    gateway.openDispute(refOf(order));
    await ifood.sync();
    assert.equal((await stranger.get(`/api/orders/${order.id}/cancellation-reasons`)).status, 404);
    assert.equal((await stranger.post(`/api/orders/${order.id}/dispute`, { accept: true })).status, 404);
    assert.deepEqual((await stranger.get('/api/orders?disputes=1')).data, []);
    assert.equal((await owner.post(`/api/orders/${order.id}/dispute`, { accept: true })).status, 200);
  });

  it('reiniciar o servidor não prende os pedidos do simulador', async () => {
    const sent = await receive();
    await accept(sent);
    await move(await fresh(sent), 'dispatched');
    await ifood.sync();
    const waiting = await receive();
    const disputed = await receive();
    await accept(disputed);
    gateway.openDispute(refOf(disputed));
    await ifood.sync();
    // Servidor novo: a memória do simulador começa vazia
    const reborn = new SimulatedIfood();
    reborn.offset = gateway.offset;
    const service = new IfoodService({ repos, config: ctx.config, events: ctx.container.resolve('events'), simulated: reborn });
    await service.sync();
    await reborn.rejectDispute(refOf(disputed), (await fresh(disputed)).external.dispute.id, { reason: 'x' });
    await service.sync();
    assert.equal((await fresh(disputed)).external.dispute.result, 'rejected');
    reborn.advance(61e3);
    await service.sync();
    assert.equal((await fresh(sent)).status, 'completed');
    reborn.advance(8 * MIN);
    await service.sync();
    assert.equal((await fresh(waiting)).status, 'canceled');
  });

  it('desligar com pedido aberto é recusado; a agência encerra só no painel o que ficou parado', async () => {
    const off = () => ctx.agency.put(`/api/restaurants/${on.id}`, { ifood: { enabled: false } });
    const order = await receive();
    await accept(order);
    const refused = await off();
    assert.equal(refused.status, 400);
    assert.match(refused.data.error, /pedidos do iFood em andamento/);
    assert.equal((await repos.restaurants.get(on.id)).ifood.enabled, true);
    const close = (o, to, client = ctx.agency) => client.post(`/api/orders/${o.id}/ifood/close`, { to });
    assert.match((await close(order, 'completed')).data.error, /parado/);
    assert.equal((await ctx.agency.get(`/api/orders/${order.id}`)).data.ifoodStuck, false);
    const age = async (o) => repos.orders.db.query("UPDATE orders SET created_at = $2::text::timestamptz, status_log = jsonb_set(status_log, '{-1,at}', to_jsonb($2::text)), external = external || jsonb_build_object('confirmBy', $2::text, 'scheduledFor', NULL) WHERE id = $1", [o.id, new Date(Date.now() - 3 * 60 * MIN).toISOString()]);
    await age(order);
    assert.equal((await ctx.agency.get(`/api/orders/${order.id}`)).data.ifoodStuck, true);
    assert.equal((await close(order, 'new')).status, 400);
    const calls = gateway.calls.length;
    const closed = (await close(order, 'completed')).data;
    assert.equal(closed.status, 'completed');
    assert.match(closed.statusLog.at(-1).note, /só no painel/);
    assert.equal(closed.statusLog.at(-1).by, 'Equipe Teste');
    assert.equal(gateway.calls.length, calls, 'o iFood não é chamado');
    assert.equal((await close(order, 'canceled')).status, 400, 'já encerrado');
    // Encerrado como não entregue, mas o iFood avisa depois que concluiu: vale o iFood
    const late = await receive();
    await accept(late);
    await age(late);
    await close(late, 'canceled');
    gateway.emit('concluded', refOf(late));
    await ifood.sync();
    assert.equal((await fresh(late)).status, 'completed');
    for (const o of await repos.orders.list({ restaurantId: on.id, active: true })) { await age(o); await close(o, 'canceled'); }
    assert.equal((await off()).status, 200);
    await ctx.agency.put(`/api/restaurants/${on.id}`, { ifood: { enabled: true } });
  });

  it('planilha do iFood: o simulador não impede as vendas reais', async () => {
    const day = (offset) => { const d = new Date(Date.now() + offset * 864e5); return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()} 12:00`; };
    const rows = [{ line: 1, orderId: 'A1', date: day(-3), total: '50' }, { line: 2, orderId: 'A2', date: day(-1), total: '60' }];
    await repos.restaurants.update(on.id, { ifood: { ...on.ifood, connectedAt: new Date(Date.now() - 2 * 864e5).toISOString() } });
    const preview = (channel) => ctx.agency.post('/api/orders/import/preview', { restaurantId: on.id, rows, channel });
    const ifoodSheet = (await preview('iFood')).data;
    const cashier = (await preview('Caixa')).data;
    assert.equal(ifoodSheet.toImport, 2, JSON.stringify(ifoodSheet));
    assert.equal(cashier.toImport, 2, 'outros canais não mudam');
    await ctx.agency.put(`/api/restaurants/${on.id}`, { ifood: { enabled: false } });
    assert.equal((await preview('iFood')).data.toImport, 2);
  });
});
