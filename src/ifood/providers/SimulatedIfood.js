const crypto = require('crypto');
const { IfoodGateway, IfoodError } = require('../IfoodGateway');

const CONFIRM_LIMIT_MS = 8 * 60e3;
const DISPUTE_LIMIT_MS = 5 * 60e3;
const NAMES = ['Ana Teste', 'Bruno Teste', 'Carla Teste', 'Diego Teste', 'Elisa Teste'];
const STREETS = [['Rua das Flores', 'Savassi'], ['Rua do Ouro', 'Serra'], ['Avenida Central', 'Centro']];
const SAMPLE_MENU = [{ name: 'Prato do dia', price: 32.9 }, { name: 'Refrigerante lata', price: 7 }];
const REASONS = [
  { code: '503', description: 'Item indisponível' },
  { code: '504', description: 'Sem entregador disponível' },
  { code: '505', description: 'Cardápio desatualizado' },
  { code: '508', description: 'Fora do horário de funcionamento' },
  { code: '501', description: 'Problema no sistema' },
];
const any = (list) => list[crypto.randomInt(list.length)];
const round2 = (n) => Math.round(n * 100) / 100;
const sum = (list) => round2(list.reduce((s, n) => s + n, 0));

/**
 * iFood de mentira: nada sai do servidor. Guarda tudo na memória e imita as regras que importam: evento volta até
 * ser confirmado; ação só vale quando o evento chega; pedido não aceito em 8 minutos é cancelado; cancelamento pede
 * motivo e pode ser negado; negociação tem prazo; quem conclui o pedido é o iFood.
 */
class SimulatedIfood extends IfoodGateway {
  static key = 'simulated';

  constructor({ fail = false, denyCancellation = false } = {}) {
    super();
    this.orders = new Map(); // id → { data, merchantId, read, confirmed, closed, dispute }
    this.events = [];
    this.scheduled = []; // o que o iFood fará sozinho mais tarde: { at, type, ref }
    this.calls = []; // o que o sistema mandou para o iFood (testes)
    this.fail = fail; // nos testes: iFood fora do ar
    this.denyCancellation = denyCancellation;
    this.offset = 0;
  }

  // Aqui não há bloqueio, e quem demonstra não precisa esperar 30 s
  get minPollSeconds() { return 3; }

  now() { return Date.now() + this.offset; }

  /** Adianta o relógio do iFood (testes). */
  advance(ms) { this.offset += ms; }

  check() {
    if (this.fail) throw new IfoodError('O iFood não respondeu. Tente de novo em instantes.');
  }

  /** Acontece algo do lado do iFood. */
  emit(type, ref, extra = {}) {
    const event = { id: crypto.randomUUID(), orderId: ref.id, merchantId: ref.merchantId, createdAt: new Date(this.now()).toISOString(), type, ...extra };
    this.events.push(event);
    const order = this.orders.get(ref.id);
    if (order && ['concluded', 'canceled'].includes(type)) order.closed = true;
    return event;
  }

  later(ms, type, ref) { this.scheduled.push({ at: this.now() + ms, type, ref }); }

  /** Um cliente faz um pedido (botão "Receber pedido de teste"). `data` troca qualquer campo do detalhe. */
  placeOrder(merchantId, menu = [], data = {}) {
    const priced = menu.filter((m) => m.name && Number(m.price) > 0);
    const source = priced.length ? priced : SAMPLE_MENU;
    const picked = [...new Set([any(source), any(source)])];
    const items = data.items || picked.map((m, i) => (i
      ? { name: m.name, qty: 1, price: Number(m.price), note: '', options: [] }
      : { name: m.name, qty: crypto.randomInt(1, 3), price: round2(Number(m.price) + 4), note: 'Sem cebola', options: [{ name: 'Adicional de queijo', qty: 1 }] }));
    const fulfillment = data.fulfillment || any(['delivery', 'delivery', 'delivery', 'pickup', 'onsite']);
    const delivery = fulfillment === 'delivery';
    const deliveredBy = delivery ? data.deliveredBy || any(['merchant', 'ifood']) : null;
    const [street, neighborhood] = any(STREETS);
    const subtotal = sum(items.map((it) => it.qty * it.price));
    const discounts = data.discounts || [
      { value: 5, sponsor: 'ifood', target: 'order', description: 'Cupom do iFood' },
      { value: 3, sponsor: 'merchant', target: 'order', description: 'Promoção da loja' },
    ];
    const deliveryFee = data.deliveryFee ?? (delivery ? 6.99 : 0);
    const additionalFees = data.additionalFees ?? 0.99;
    const total = Math.max(0, round2(subtotal + deliveryFee + additionalFees - sum(discounts.map((d) => d.value))));
    const cash = data.cash ?? crypto.randomInt(3) === 0;
    const order = {
      id: crypto.randomUUID(),
      displayId: String(crypto.randomInt(1000, 10000)),
      createdAt: new Date(this.now()).toISOString(),
      customerName: any(NAMES),
      address: delivery ? { street, number: String(crypto.randomInt(10, 900)), complement: '', neighborhood, city: 'Belo Horizonte', state: 'MG', cep: '' } : null,
      notes: null,
      pickupCode: deliveredBy === 'ifood' ? String(crypto.randomInt(1000, 10000)) : null,
      pending: cash ? total : 0,
      changeFor: cash ? Math.ceil(total / 50) * 50 : null,
      paymentLabel: cash ? 'Dinheiro' : 'Pago pelo iFood',
      paidLabel: cash ? null : 'Crédito Visa',
      scheduledFor: null,
      preparationStart: null,
      ...data,
      fulfillment,
      deliveredBy,
      items,
      discounts,
      subtotal,
      deliveryFee,
      additionalFees,
      total,
    };
    delete order.cash;
    this.orders.set(order.id, { data: order, merchantId, read: false, confirmed: false, closed: false, dispute: null });
    this.emit('placed', { id: order.id, merchantId });
    return order;
  }

  /** O servidor reiniciou e a memória se perdeu: retoma, a partir do banco, o que o iFood ainda faria com cada pedido. */
  resume(orders) {
    for (const { status, external: x } of orders) {
      if (this.orders.has(x.id)) continue;
      const ref = { id: x.id, merchantId: x.merchantId };
      const dispute = x.dispute?.id && !x.dispute.result ? x.dispute : null;
      this.orders.set(x.id, { data: { createdAt: new Date(new Date(x.confirmBy).getTime() - CONFIRM_LIMIT_MS).toISOString(), deliveredBy: x.deliveredBy }, merchantId: x.merchantId, read: true, confirmed: status !== 'new', closed: false, dispute });
      if (status === 'preparing' && x.readyAt && x.deliveredBy === 'ifood') this.later(20e3, 'dispatched', ref);
      if (status === 'dispatched' || x.readyAt) this.later(60e3, 'concluded', ref);
    }
  }

  /** O cliente abre uma negociação (botão "Simular negociação" e testes). */
  openDispute(ref, { timeoutAction = 'ACCEPT_CANCELLATION' } = {}) {
    const dispute = { id: crypto.randomUUID(), message: 'O cliente pede o cancelamento: o pedido está demorando.', expiresAt: new Date(this.now() + DISPUTE_LIMIT_MS).toISOString(), timeoutAction };
    const order = this.orders.get(ref.id) || { merchantId: ref.merchantId, read: true, confirmed: true, closed: false };
    this.orders.set(ref.id, { ...order, dispute });
    this.emit('dispute', ref, { dispute });
    return dispute;
  }

  settle(ref, accepted, result) {
    const order = this.orders.get(ref.id);
    if (order) order.dispute = null;
    this.emit('dispute_settled', ref, { result });
    if (accepted) this.emit('canceled', ref, { reason: 'Cancelado na negociação com o cliente.' });
  }

  /** O que o iFood faz sozinho com o passar do tempo. */
  tick() {
    const now = this.now();
    for (const [id, order] of this.orders) {
      const ref = { id, merchantId: order.merchantId };
      if (order.data && !order.confirmed && !order.closed && now - Math.max(new Date(order.data.createdAt).getTime(), new Date(order.data.preparationStart || 0).getTime()) >= CONFIRM_LIMIT_MS) {
        this.emit('canceled', ref, { reason: 'O pedido não foi aceito em 8 minutos.' });
      }
      if (order.dispute && now >= new Date(order.dispute.expiresAt).getTime()) {
        this.settle(ref, order.dispute.timeoutAction === 'ACCEPT_CANCELLATION', 'expired');
      }
    }
    const due = this.scheduled.filter((s) => s.at <= now);
    this.scheduled = this.scheduled.filter((s) => s.at > now);
    for (const { type, ref } of due) if (!this.orders.get(ref.id)?.closed) this.emit(type, ref);
  }

  async fetchEvents(merchantIds) {
    this.check();
    this.tick();
    const wanted = new Set(merchantIds);
    return this.events.filter((e) => wanted.has(e.merchantId)).map((e) => ({ ...e }));
  }

  async acknowledge(events) {
    this.check();
    const ids = new Set(events.map((e) => e.id));
    this.events = this.events.filter((e) => !ids.has(e.id));
  }

  async getOrder(ref) {
    this.check();
    const order = this.orders.get(ref.id);
    if (!order?.data) throw new IfoodError('Pedido não encontrado no iFood.', { status: 404, retry: false });
    order.read = true;
    return structuredClone(order.data);
  }

  // As ações aceitam pedidos de antes de reiniciar o servidor (a memória do simulador se perde)
  async confirm(ref) {
    this.check();
    this.calls.push(['confirm', ref.id]);
    const order = this.orders.get(ref.id);
    if (order && (!order.read || order.closed)) return; // como no iFood: aceita a chamada e ignora
    if (order) order.confirmed = true;
    this.emit('confirmed', ref);
  }

  async readyToPickup(ref) {
    this.check();
    this.calls.push(['readyToPickup', ref.id]);
    this.emit('ready', ref);
    if (this.orders.get(ref.id)?.data?.deliveredBy === 'ifood') this.later(20e3, 'dispatched', ref);
    this.later(60e3, 'concluded', ref);
  }

  async dispatch(ref) {
    this.check();
    this.calls.push(['dispatch', ref.id]);
    this.emit('dispatched', ref);
    this.later(60e3, 'concluded', ref);
  }

  async cancellationReasons() {
    this.check();
    return REASONS.map((r) => ({ ...r }));
  }

  async requestCancellation(ref, { code, reason } = {}) {
    this.check();
    if (!code) throw new IfoodError('Escolha o motivo do cancelamento.', { status: 400, retry: false });
    this.calls.push(['cancel', ref.id, code]);
    if (this.denyCancellation) this.emit('cancel_denied', ref, { reason: 'Cancelamento negado pelo iFood.' });
    else this.emit('canceled', ref, { reason });
  }

  dispute(ref, disputeId) {
    this.check();
    if (this.orders.get(ref.id)?.dispute?.id !== disputeId) throw new IfoodError('Esta negociação já foi encerrada.', { status: 409, retry: false });
  }

  async acceptDispute(ref, disputeId) {
    this.dispute(ref, disputeId);
    this.calls.push(['acceptDispute', ref.id]);
    this.settle(ref, true, 'accepted');
  }

  async rejectDispute(ref, disputeId, { reason } = {}) {
    this.dispute(ref, disputeId);
    this.calls.push(['rejectDispute', ref.id, reason]);
    this.settle(ref, false, 'rejected');
  }
}

module.exports = { SimulatedIfood, CONFIRM_LIMIT_MS };
