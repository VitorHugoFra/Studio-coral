const { invalid, round2, text } = require('./orderInput');
const { canMove } = require('./OrderFlow');
const { IfoodError } = require('../ifood/IfoodGateway');
const { SimulatedIfood } = require('../ifood/providers/SimulatedIfood');

const EVENT_STATUS = { confirmed: 'preparing', ready: 'dispatched', dispatched: 'dispatched', concluded: 'completed', canceled: 'canceled' };
const PREFIX = 'ifood-';
const CONFIRM_LIMIT_MS = 8 * 60e3; // sem aceite neste prazo, o iFood cancela
const WARN_BEFORE_MS = 3 * 60e3;
const ANSWER_WAIT_MS = 2 * 60e3; // sem evento neste tempo, a pessoa pode tentar a ação de novo
const MAX_POLL_WAIT_MS = 5 * 60e3; // consulta com falha: a espera cresce até aqui (sem consulta, a loja sai do ar no iFood)
const POLL_FAILURES_TO_WARN = 3;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MAX_ATTEMPTS = 6; // por evento
const MAX_ORDER_FAILURES = 8; // por pedido: o iFood bloqueia quem lê o mesmo pedido mais de 10 vezes
const KEEP_EVENTS_MS = 7 * 864e5;
const LOST_WINDOW_MS = 12 * 36e5;
const STUCK_AFTER_MS = 2 * 36e5; // pedido aberto sem novidade há este tempo: a agência pode encerrar só no painel
const OUTAGE_MS = 30 * 60e3; // iFood sem responder há este tempo: não é mais uma queda passageira
const LONG_RETRY_MS = 60e3; // nova tentativa depois disto: o aviso não espera por ela
const SAME_NUMBER_MS = 3 * 36e5; // o número curto se repete: só identifica o pedido em horário próximo
const FULFILLMENTS = new Set(['delivery', 'pickup', 'onsite']);
const conflict = (message) => Object.assign(new Error(message), { status: 409 });
const giveUp = (message) => Object.assign(new Error(message), { retry: false });
const iso = (ms) => new Date(ms).toISOString();
const money = (value) => round2(Number(value) || 0);

/**
 * iFood, atrás do contrato IfoodGateway: traz os pedidos para o quadro e leva as ações de volta.
 * São dois provedores lado a lado, o simulador e a API real, e cada restaurante usa um (`restaurants.ifood.provider`).
 *
 * Duas regras guiam tudo: (1) o evento é gravado antes de confirmar a leitura e tratado a partir do banco;
 * (2) quem muda o status é o evento, nunca a resposta da chamada. Entre uma coisa e outra, o pedido fica com
 * `external.pendingAction`.
 *
 * Os dados do cliente servem só para atender o pedido (termos da API): nenhum contato é criado ou ligado.
 */
class IfoodService {
  constructor({ repos, config, events, logger = console, simulated = new SimulatedIfood(), api = null }) {
    this.repos = repos;
    this.config = config;
    this.events = events;
    this.logger = logger;
    this.gateways = { simulated, api }; // api: null sem as credenciais
    this.polling = {}; // por provedor: { nextAt, failures }
    this.warned = new Set(); // lojas sem permissão já avisadas
    this.unread = new Set(); // pedidos que não abriram, já avisados
    this.purgedAt = 0;
    this.resumed = false; // o simulador já recebeu de volta os pedidos de antes de reiniciar?
    this.running = null;
    this.timer = null;
  }

  static get SAME_NUMBER_MS() { return SAME_NUMBER_MS; }

  /** Até quando um pedido perdido ainda pode chegar: antes disso, a planilha não o aceita. */
  static get LATE_ORDER_MS() { return LOST_WINDOW_MS; }

  // ── Configuração ───────────────────────────────────────────
  async configPatch(restaurant, raw) {
    if (!raw || typeof raw !== 'object') return {};
    const provider = raw.provider || 'simulated';
    if (!Object.hasOwn(this.gateways, provider)) throw invalid('Escolha o simulador ou o iFood.');
    const current = restaurant?.ifood;
    const enabled = raw.enabled === true;
    const merchantId = text(raw.merchantId, 60).toLowerCase() || null;
    if (merchantId && !UUID.test(merchantId)) throw invalid('O id da loja no iFood tem o formato 00000000-0000-0000-0000-000000000000.');
    const same = !!current && (current.provider || 'simulated') === provider && (provider === 'simulated' || (current.merchantId || null) === merchantId);
    if (enabled && provider === 'api' && !(same && current.enabled)) { // já ligado: salvar outros campos da ficha segue funcionando
      if (!this.gateways.api) throw invalid('Faltam as credenciais do iFood no servidor (IFOOD_CLIENT_ID e IFOOD_CLIENT_SECRET).');
      if (!merchantId) throw invalid('Informe o id da loja no iFood.');
    }
    if (merchantId && (await this.repos.restaurants.all()).some((r) => r.id !== restaurant?.id && r.ifood?.merchantId === merchantId)) {
      throw invalid('Outro restaurante já usa esta loja do iFood.');
    }
    // Os eventos dos pedidos abertos deixariam de chegar, e eles ficariam parados no quadro
    if (current && (!same || (current.enabled && !enabled)) && (await this.repos.orders.hasActiveIfood(restaurant.id))) {
      throw invalid('Há pedidos do iFood em andamento. Conclua ou cancele antes de desligar ou trocar a ligação. Se algum ficou parado, abra o pedido e encerre só no painel.');
    }
    // Desde quando os pedidos chegam por aqui: a importação de planilha usa para não repetir vendas
    const kept = enabled && same && current.enabled && current.connectedAt;
    const now = new Date().toISOString();
    // Só os do iFood de verdade: o que o simulador trouxe não são vendas da planilha
    const past = [...(current?.past || []), ...(current?.enabled && current.provider === 'api' && current.connectedAt && !kept ? [{ from: current.connectedAt, to: now }] : [])];
    return { ifood: { enabled, provider, merchantId, connectedAt: enabled ? kept || now : null, past } };
  }

  /** Quanto do intervalo o iFood de verdade esteve ligado (agora ou antes): 'all', 'some' ou null. Tempos em ms. */
  static coverage(restaurant, from, to) {
    const { enabled, provider, connectedAt, past = [] } = restaurant.ifood || {};
    const periods = [...past, ...(enabled && provider === 'api' && connectedAt ? [{ from: connectedAt }] : [])]
      .map((p) => [new Date(p.from).getTime(), p.to ? new Date(p.to).getTime() : Infinity]);
    if (periods.some(([start, end]) => start <= from && to <= end)) return 'all';
    return periods.some(([start, end]) => start < to && from < end) ? 'some' : null;
  }

  static provider(restaurant) {
    return restaurant.ifood?.provider || 'simulated';
  }

  /** Loja no iFood. No simulador, é o próprio id do restaurante. */
  static merchantId(restaurant) {
    return IfoodService.provider(restaurant) === 'api' ? restaurant.ifood.merchantId : restaurant.id;
  }

  gateway(provider) {
    const gateway = this.gateways[provider];
    if (!gateway) throw new IfoodError('O iFood não está configurado no servidor.', { unavailable: true });
    return gateway;
  }

  /** O pedido fala sempre com o provedor de onde veio. */
  gatewayOf(order) {
    return this.gateway(order.external.simulated === false ? 'api' : 'simulated');
  }

  async testConnection(restaurant) {
    if (IfoodService.provider(restaurant) !== 'api' || !restaurant.ifood.merchantId) throw invalid('Escolha o iFood, informe o id da loja e salve antes de testar.');
    if (!this.gateways.api) throw invalid('Faltam as credenciais do iFood no servidor (IFOOD_CLIENT_ID e IFOOD_CLIENT_SECRET).');
    return this.gateways.api.testConnection(restaurant.ifood.merchantId);
  }

  // ── Recebimento ────────────────────────────────────────────
  /** Uma rodada: busca, trata e avisa. Se já houver uma em andamento, devolve a mesma. */
  sync(providers = Object.keys(this.gateways)) {
    if (!this.running) this.running = this.round(providers).finally(() => { this.running = null; });
    return this.running;
  }

  /** Cada provedor tem o seu ritmo: o relógio só chama os que já podem ser consultados. */
  tick(now = Date.now()) {
    if (this.running) return this.running;
    const due = Object.keys(this.gateways).filter((p) => this.gateways[p] && (this.polling[p]?.nextAt || 0) <= now);
    return due.length ? this.sync(due) : Promise.resolve();
  }

  /** Intervalo da consulta, em ms. A configuração só pode aumentar o mínimo do provedor. */
  interval(provider) {
    return Math.max(this.gateways[provider].minPollSeconds, this.config.ifood?.pollSeconds || 0) * 1000;
  }

  async round(providers) {
    // Uma parte com problema não impede as outras (iFood fora do ar não segura os eventos já gravados)
    for (const [name, step] of [...providers.map((p) => [`consulta (${p})`, () => this.pollProvider(p)]), ['eventos', () => this.process()], ['prazo', () => this.warnDeadlines()]]) {
      try { await step(); } catch (err) { this.logger.warn(`[ifood] ${name}:`, err.message); }
    }
  }

  async pollProvider(provider) {
    const gateway = this.gateways[provider];
    if (!gateway) return;
    const restaurants = (await this.repos.restaurants.all()).filter((r) => r.ifood?.enabled && IfoodService.provider(r) === provider);
    const interval = this.interval(provider);
    const state = this.polling[provider] || { failures: 0 };
    this.polling[provider] = state;
    state.nextAt = Date.now() + interval; // conta a partir do começo da consulta
    if (provider === 'simulated' && !this.resumed) {
      gateway.resume?.(await this.repos.orders.activeSimulatedIfood());
      this.resumed = true;
    }
    if (!restaurants.length) { state.failures = 0; return; }
    let failure = null;
    const size = gateway.batchSize;
    for (let i = 0; i < restaurants.length; i += size) {
      // Um grupo de lojas com problema não segura os outros
      try { await this.poll(gateway, provider, restaurants.slice(i, i + size)); } catch (err) {
        failure = err;
        if (err.retry) break; // iFood fora do ar, limite ou credencial: vale para todas, não insiste
      }
    }
    this.warnDenied(gateway, restaurants);
    if (!failure) { state.failures = 0; return; }
    state.failures += 1;
    if (state.failures === 1) state.failingSince = Date.now();
    state.nextAt = Date.now() + Math.max(interval, Math.min(interval * 2 ** (state.failures - 1), MAX_POLL_WAIT_MS), failure.retryAfterMs || 0);
    if (state.failures === POLL_FAILURES_TO_WARN) {
      const denied = new Set(gateway.deniedMerchants()); // estas já têm o próprio aviso
      for (const r of restaurants) if (!denied.has(IfoodService.merchantId(r))) this.problem(r.id, `${r.name}: os pedidos do iFood não estão chegando. Acompanhe pelo aplicativo do iFood.`);
    }
    throw failure;
  }

  async poll(gateway, provider, restaurants) {
    const byMerchant = new Map(restaurants.map((r) => [IfoodService.merchantId(r), r]));
    const events = (await gateway.fetchEvents([...byMerchant.keys()])).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    if (!events.length) return;
    for (const event of events) {
      const restaurant = byMerchant.get(event.merchantId);
      if (restaurant && event.type !== 'other') await this.repos.ifoodEvents.save({ ...event, provider }, restaurant.id);
    }
    // Tudo gravado: agora pode confirmar, inclusive os repetidos e os que não usamos
    await gateway.acknowledge(events);
  }

  problem(restaurantId, message, { urgent = false } = {}) {
    this.events.publish('ifood:problem', { restaurantId, message, urgent });
  }

  /**
   * Pedido que não entra no quadro: avisa uma vez, na segunda falha ou já na primeira se a próxima tentativa demorar,
   * enquanto ainda dá para aceitar pelo aplicativo do iFood. Se o pedido já está no quadro, o aviso sai só quando o sistema desiste do evento.
   */
  async warnUnread(row, retry, wait) {
    const failures = await this.repos.ifoodEvents.failuresOf(row.orderRef);
    const missing = !(await this.repos.orders.findByOrderId(row.restaurantId, PREFIX + row.orderRef));
    if (missing) {
      if (failures > 2 || this.unread.has(row.orderRef) || (failures < 2 && retry && wait <= LONG_RETRY_MS)) return;
      this.unread.add(row.orderRef);
    } else if (retry) return;
    const name = (await this.repos.restaurants.get(row.restaurantId))?.name || 'Restaurante';
    if (!missing) this.problem(row.restaurantId, `${name}: uma mudança em um pedido do iFood não pôde ser lida. Confira no aplicativo do iFood.`);
    else if (row.event.type === 'placed') this.problem(row.restaurantId, `${name}: chegou um pedido do iFood que não está abrindo aqui. Aceite pelo aplicativo do iFood; o prazo é de 8 minutos.`, { urgent: true });
    else this.problem(row.restaurantId, `${name}: um pedido do iFood não pôde ser lido. Confira no aplicativo do iFood.`);
  }

  /** O que está impedindo pedidos de chegar agora, para quem abre o painel depois do aviso. */
  async problems(restaurantId = null) {
    const list = [];
    const mine = (id) => !restaurantId || id === restaurantId;
    const names = new Map();
    for (const r of await this.repos.restaurants.all()) {
      names.set(r.id, r.name);
      if (!r.ifood?.enabled || !mine(r.id)) continue;
      const provider = IfoodService.provider(r);
      const gateway = this.gateways[provider];
      const add = (why) => list.push({ restaurantId: r.id, message: `${r.name}: os pedidos do iFood não estão chegando. ${why}` });
      if (!gateway) add('O servidor está sem as credenciais do iFood.');
      else if (gateway.deniedMerchants().includes(IfoodService.merchantId(r))) add('O iFood recusou o acesso a esta loja.');
      else if (this.polling[provider]?.failures >= POLL_FAILURES_TO_WARN) add('O iFood não está respondendo.');
    }
    for (const lost of await this.repos.ifoodEvents.lostSince(iso(Date.now() - LOST_WINDOW_MS))) {
      if (mine(lost.restaurantId)) list.push({ restaurantId: lost.restaurantId, message: `${names.get(lost.restaurantId)}: ${lost.orders === 1 ? '1 pedido do iFood não pôde ser lido' : `${lost.orders} pedidos do iFood não puderam ser lidos`} nas últimas 12 horas. Confira no aplicativo do iFood.` });
    }
    return list;
  }

  /** Loja que não autorizou o aplicativo (ou retirou a permissão): um aviso, até a permissão voltar. */
  warnDenied(gateway, restaurants) {
    const denied = new Set(gateway.deniedMerchants());
    for (const r of restaurants) {
      const id = IfoodService.merchantId(r);
      if (!denied.has(id)) this.warned.delete(id);
      else if (!this.warned.has(id)) {
        this.warned.add(id);
        this.problem(r.id, `${r.name}: o iFood recusou o acesso a esta loja, e os pedidos não estão chegando. Confira a permissão do aplicativo.`);
      }
    }
  }

  async process(now = Date.now()) {
    if (now - this.purgedAt > 864e5) {
      this.purgedAt = now;
      this.unread.clear();
      await this.repos.ifoodEvents.purge(iso(Date.now() - KEEP_EVENTS_MS));
    }
    const down = new Set(); // provedores que recusaram a credencial nesta rodada
    const waiting = new Set(); // pedidos com evento anterior ainda por tratar: a ordem é mantida
    for (const row of await this.repos.ifoodEvents.pending()) {
      if (waiting.has(row.orderRef)) continue;
      if (row.nextAttemptAt > now) { waiting.add(row.orderRef); continue; }
      try {
        const provider = row.event.provider || 'simulated';
        if (down.has(provider)) { waiting.add(row.orderRef); continue; } // tenta na próxima rodada
        await this.handle(row.event, row.restaurantId);
        await this.repos.ifoodEvents.done(row.id);
      } catch (err) {
        if (err.unavailable) { // o problema é do aplicativo, não do pedido: não gasta as tentativas dele
          down.add(row.event.provider || 'simulated');
          await this.repos.ifoodEvents.postpone(row.id, { error: err.message, until: iso(now + 60e3) });
          this.logger.warn(`[ifood] evento ${row.event.type} do pedido ${row.orderRef} (adiado):`, err.message);
          waiting.add(row.orderRef);
          continue;
        }
        const attempts = row.attempts + 1;
        const retry = err.retry !== false && attempts < (err.maxAttempts || MAX_ATTEMPTS);
        const wait = Math.max(30e3 * 2 ** (attempts - 1), err.retryAfterMs || 0);
        await this.repos.ifoodEvents.failed(row.id, { error: err.message, retryAt: retry ? iso(now + wait) : null });
        this.logger.warn(`[ifood] evento ${row.event.type} do pedido ${row.orderRef}${retry ? '' : ' (desistiu)'}:`, err.message);
        if (retry) waiting.add(row.orderRef);
        await this.warnUnread(row, retry, wait);
      }
    }
  }

  async handle(event, restaurantId) {
    // Evento que chegou sem o "placed" (ou cujo "placed" falhou): o pedido é criado aqui mesmo
    const order = (await this.repos.orders.findByOrderId(restaurantId, PREFIX + event.orderId)) || (await this.receive(event, restaurantId));
    if (!order) return null; // a venda já entrou pela planilha
    const at = event.createdAt || new Date().toISOString();

    if (event.type === 'cancel_denied') return this.merge(order, { pendingAction: null, error: event.reason || 'O iFood negou o cancelamento.' });
    if (event.type === 'dispute') {
      const saved = await this.merge(order, { dispute: event.dispute });
      this.events.publish('ifood:dispute', saved);
      return saved;
    }
    if (event.type === 'dispute_settled' && event.disputeId && order.external?.dispute?.id && event.disputeId !== order.external.dispute.id) return order; // de outra negociação
    if (event.type === 'dispute_settled') return this.merge(order, { dispute: { ...(order.external?.dispute || {}), result: event.result || 'settled', settledAt: at } });

    const to = EVENT_STATUS[event.type];
    if (!to) return order;
    // Sem voltar atrás; a exceção é o iFood cancelar um pedido que já estava concluído.
    // "Pronto" na entrega da própria loja não quer dizer que saiu
    const inStore = event.type === 'ready' && order.fulfillment === 'delivery' && order.external?.deliveredBy !== 'ifood';
    const moves = !inStore && (canMove(order.status, to) || (to === 'canceled' && order.status === 'completed')
      || (to === 'completed' && order.status === 'canceled' && !!order.external?.closedHereAt)); // encerrado só no painel: vale o que o iFood disser
    const asked = order.external?.pendingAction;
    if (moves) {
      const entry = { status: to, at, by: (asked?.to === to && asked.by) || 'iFood', ...(event.reason ? { note: event.reason } : {}) };
      if (!(await this.repos.orders.changeStatus(order, { from: order.status, to, entry }))) throw new Error('o pedido mudou durante a leitura do evento');
    }
    const patch = {};
    if (event.type === 'ready') patch.readyAt = at;
    if (event.type === 'dispatched') patch.dispatchedAt = at;
    if (asked && !inStore && (asked.to === to || to === 'canceled' || to === 'completed')) Object.assign(patch, { pendingAction: null, error: null });
    if (moves || Object.keys(patch).length) return this.merge(order, patch);
    return order;
  }

  async merge(order, patch) {
    const saved = await this.repos.orders.mergeExternal(order, patch);
    this.events.publish('order:update', saved);
    return saved;
  }

  async receive(event, restaurantId) {
    const restaurant = await this.repos.restaurants.get(restaurantId);
    if (!restaurant) throw giveUp('restaurante não encontrado');
    if ((await this.repos.ifoodEvents.failuresOf(event.orderId)) >= MAX_ORDER_FAILURES) throw giveUp('o pedido já falhou vezes demais');
    const provider = event.provider || 'simulated';
    const o = await this.gateway(provider).getOrder({ id: event.orderId, merchantId: event.merchantId });
    if (provider === 'api' && (await this.alreadyImported(restaurantId, o))) {
      this.logger.warn(`[ifood] pedido ${event.orderId}: chegou atrasado, e a venda já tinha entrado pela planilha`);
      return null;
    }
    const items = (o.items || []).map((it) => ({
      name: text(it.name, 200),
      qty: Number(it.qty) || 1,
      price: money(it.price), // por unidade, já com os complementos
      note: text(it.note, 200),
      options: (it.options || []).slice(0, 50).map((op) => ({ name: text(op.name, 200), qty: Number(op.qty) || 1 })),
    }));
    const subtotal = money(o.subtotal);
    const discounts = (o.discounts || []).map((d) => ({ value: money(d.value), sponsor: d.sponsor || 'other', target: d.target || 'order', description: text(d.description, 120) }));
    // Só reduz a venda o que a loja paga nos itens; o que o iFood paga, a loja recebe
    const discount = Math.min(money(discounts.filter((d) => d.sponsor === 'merchant' && d.target === 'order').reduce((s, d) => s + d.value, 0)), subtotal);
    const at = o.createdAt || event.createdAt || new Date().toISOString();
    // No agendado, os 8 minutos contam do início do preparo. Como essa regra ainda não foi vista na prática, o
    // painel também lembra de aceitar pouco depois de o pedido chegar
    const placed = new Date(at).getTime();
    const confirmFrom = Math.max(placed, new Date(o.preparationStart || 0).getTime() || 0);
    const created = await this.repos.orders.createUnique({
      restaurantId,
      orderId: PREFIX + o.id,
      source: 'ifood',
      channel: 'iFood',
      status: 'new',
      statusLog: [{ status: 'new', at, by: 'iFood' }],
      createdAt: at,
      customerName: text(o.customerName, 120) || null,
      fulfillment: FULFILLMENTS.has(o.fulfillment) ? o.fulfillment : null,
      address: o.address || null,
      neighborhood: o.address?.neighborhood || null,
      notes: text(o.notes, 500) || null,
      items,
      subtotal,
      discount,
      value: round2(subtotal - discount),
      external: {
        id: o.id,
        merchantId: event.merchantId,
        simulated: provider === 'simulated',
        displayId: o.displayId || null,
        deliveredBy: o.deliveredBy || null,
        pickupCode: o.pickupCode || null,
        discounts,
        deliveryFee: money(o.deliveryFee),
        additionalFees: money(o.additionalFees),
        total: money(o.total),
        pending: money(o.pending),
        changeFor: o.changeFor ? money(o.changeFor) : null,
        paymentLabel: text(o.paymentLabel, 60) || null,
        paidLabel: text(o.paidLabel, 60) || null,
        scheduledFor: o.scheduledFor || null,
        confirmBy: iso(confirmFrom + CONFIRM_LIMIT_MS),
        remindAt: confirmFrom > placed ? iso(placed + CONFIRM_LIMIT_MS - WARN_BEFORE_MS) : null,
      },
    });
    if (!created) return this.repos.orders.findByOrderId(restaurantId, PREFIX + o.id);
    this.events.publish('order', { ...created, restaurant: restaurant.name });
    return created;
  }

  /** Pedido que chegou tarde, depois de a agência importar a venda pela planilha. O que ainda vai ser preparado sempre entra. */
  async alreadyImported(restaurantId, o) {
    const at = new Date(o.createdAt || NaN).getTime();
    if (!(at < Date.now() - LOST_WINDOW_MS) || new Date(o.scheduledFor || 0).getTime() > Date.now()) return false;
    const day = new Date(at);
    day.setHours(0, 0, 0, 0);
    return this.repos.orders.ifoodImported(restaurantId, o.displayId, { from: iso(at - SAME_NUMBER_MS), to: iso(at + SAME_NUMBER_MS), day: day.toISOString() });
  }

  /** Pedido perto de ser cancelado por falta de aceite: um aviso só, em qualquer tela do painel (o agendado tem também um lembrete). */
  async warnDeadlines(now = Date.now()) {
    for (const order of await this.repos.orders.ifoodToWarn(iso(now + WARN_BEFORE_MS), iso(now - ANSWER_WAIT_MS), iso(now))) {
      const confirmBy = new Date(order.external.confirmBy).getTime();
      const reminder = confirmBy >= now + WARN_BEFORE_MS;
      await this.repos.orders.mergeExternal(order, reminder ? { remindAt: null } : { deadlineWarnedAt: iso(now) });
      if (confirmBy > now) this.events.publish('ifood:deadline', { ...order, reminder });
    }
  }

  // ── Ações do painel (status já validado pelo OrderService) ──
  static ref(order) {
    return { id: order.external.id, merchantId: order.external.merchantId };
  }

  /** Manda a ação ao iFood e deixa o pedido esperando o evento. */
  async changeStatus(order, to, user, { cancellationCode } = {}) {
    if (to === 'completed') throw invalid('Quem conclui o pedido é o iFood. Ele sai do quadro sozinho.');
    if (to === 'dispatched' && order.status === 'new') throw invalid('Aceite o pedido antes de despachar.');
    const gateway = this.gatewayOf(order);
    const ref = IfoodService.ref(order);
    let reason = null;
    if (to === 'canceled') {
      reason = (await gateway.cancellationReasons(ref)).find((r) => String(r.code) === String(cancellationCode || ''));
      if (!reason) throw invalid('Escolha o motivo do cancelamento.');
    }
    const now = Date.now();
    const action = { to, at: iso(now), by: user?.name || null };
    const claimed = await this.repos.orders.claimAction(order, action, iso(now - ANSWER_WAIT_MS));
    if (!claimed) throw conflict('Este pedido já está esperando uma resposta do iFood, ou mudou. Aguarde e confira a situação atual.');
    try {
      if (to === 'preparing') await gateway.confirm(ref);
      else if (to === 'canceled') await gateway.requestCancellation(ref, { code: reason.code, reason: reason.description });
      else if (order.fulfillment === 'delivery' && order.external.deliveredBy !== 'ifood') await gateway.dispatch(ref);
      else await gateway.readyToPickup(ref);
    } catch (err) {
      const released = await this.repos.orders.releaseAction(order, action);
      if (released) this.events.publish('order:update', released);
      throw err;
    }
    this.events.publish('order:update', claimed);
    return claimed;
  }

  /**
   * Pedido aberto cujo desfecho não deve mais chegar: sem novidade há muito tempo, ou com a ligação dele desligada ou
   * com um problema que não é passageiro. Só nestes casos a agência pode encerrar aqui.
   */
  isStuck(order, restaurant, now = Date.now()) {
    if (order.source !== 'ifood' || ['completed', 'canceled'].includes(order.status)) return false;
    const provider = order.external?.simulated === false ? 'api' : 'simulated';
    const gateway = this.gateways[provider];
    const polling = this.polling[provider];
    const outage = polling?.failures >= POLL_FAILURES_TO_WARN && now - polling.failingSince >= OUTAGE_MS;
    const working = !!restaurant?.ifood?.enabled && IfoodService.provider(restaurant) === provider && !!gateway
      && !gateway.deniedMerchants().includes(order.external?.merchantId) && !outage;
    if (!working) return true;
    const times = [order.createdAt, order.statusLog?.at(-1)?.at, order.external?.confirmBy, order.external?.scheduledFor];
    return Math.max(...times.map((t) => new Date(t || 0).getTime() || 0)) < now - STUCK_AFTER_MS;
  }

  /** Encerra só no painel, sem avisar o iFood. Se o desfecho de lá chegar depois, é ele que vale. */
  async closeHere(order, to, user) {
    if (order.source !== 'ifood') throw invalid('Só pedidos do iFood são encerrados assim.');
    if (!['completed', 'canceled'].includes(to)) throw invalid('Diga se o pedido foi entregue ou não.');
    if (!canMove(order.status, to)) throw invalid('Este pedido já foi encerrado.');
    if (!this.isStuck(order, await this.repos.restaurants.get(order.restaurantId))) throw invalid('Este pedido ainda não está parado. Aguarde o iFood ou use as ações do pedido.');
    const at = new Date().toISOString();
    const entry = { status: to, at, by: user?.name || null, note: 'Encerrado só no painel, sem avisar o iFood' };
    if (!(await this.repos.orders.changeStatus(order, { from: order.status, to, entry }))) throw conflict('O pedido mudou. Confira a situação atual.');
    return this.merge(order, { closedHereAt: at, pendingAction: null, error: null });
  }

  async cancellationReasons(order) {
    if (order.source !== 'ifood') throw invalid('Só pedidos do iFood pedem motivo.');
    return this.gatewayOf(order).cancellationReasons(IfoodService.ref(order));
  }

  async answerDispute(order, { accept, reason }, user) {
    const dispute = order.external?.dispute;
    if (!dispute?.id || dispute.result || dispute.answer) throw invalid('Este pedido não tem negociação aberta.');
    if (accept !== true && accept !== false) throw invalid('Escolha aceitar ou recusar.');
    const why = text(reason, 250);
    if (!accept && !why) throw invalid('Explique por que está recusando.');
    const ref = IfoodService.ref(order);
    if (accept) await this.gatewayOf(order).acceptDispute(ref, dispute.id);
    else await this.gatewayOf(order).rejectDispute(ref, dispute.id, { reason: why });
    const saved = (await this.repos.orders.answerDispute(order, dispute.id, { answer: accept ? 'accepted' : 'rejected', answeredBy: user?.name || null })) || (await this.repos.orders.get(order.id));
    this.events.publish('order:update', saved);
    return saved;
  }

  // ── Demonstração ───────────────────────────────────────────
  /** O pedido chega ao quadro na próxima consulta, como um de verdade. */
  simulateOrder(restaurant) {
    if (IfoodService.provider(restaurant) !== 'simulated') throw invalid('Só existe no simulador.');
    if (!restaurant.ifood?.enabled) throw invalid('Ligue o iFood e salve antes de receber um pedido de teste.');
    return { displayId: this.gateways.simulated.placeOrder(IfoodService.merchantId(restaurant), restaurant.menu || []).displayId };
  }

  simulateDispute(order) {
    if (order.source !== 'ifood' || ['canceled', 'completed'].includes(order.status)) throw invalid('Abra a negociação em um pedido do iFood em andamento.');
    if (order.external.simulated === false) throw invalid('Só existe no simulador.');
    this.gateways.simulated.openDispute(IfoodService.ref(order));
  }

  start() {
    if (this.config.ifood?.pollSeconds === 0 || this.timer) return;
    if (!this.gateways.api) this.warnUnconfigured().catch((err) => this.logger.warn('[ifood] configuração:', err.message));
    // A primeira consulta espera um intervalo: servidor reiniciando sem parar não vira excesso de chamadas
    for (const p of Object.keys(this.gateways)) if (this.gateways[p]) this.polling[p] = { nextAt: Date.now() + this.interval(p), failures: 0 };
    this.timer = setInterval(() => this.tick(), 1000);
    this.timer.unref();
  }

  /** Restaurante ligado ao iFood de verdade num servidor sem as credenciais: nada chegaria, e ninguém saberia. */
  async warnUnconfigured() {
    const names = (await this.repos.restaurants.all()).filter((r) => r.ifood?.enabled && IfoodService.provider(r) === 'api').map((r) => r.name);
    if (names.length) this.logger.warn(`⚠ [ifood] Faltam IFOOD_CLIENT_ID e IFOOD_CLIENT_SECRET: os pedidos do iFood NÃO estão chegando (${names.join(', ')}).`);
  }

  /** Para o relógio e espera a rodada em andamento. */
  stop() {
    clearInterval(this.timer);
    this.timer = null;
    return this.running || Promise.resolve();
  }
}

module.exports = { IfoodService };
