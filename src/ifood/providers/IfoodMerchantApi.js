const { IfoodGateway, IfoodError } = require('../IfoodGateway');

const HOST = 'https://merchant-api.ifood.com.br';
const TIMEOUT_MS = 15000;
const ACK_BATCH = 500;
const DENIED_MS = 30 * 60e3; // loja sem permissão: tempo até perguntar por ela de novo
const AUTH_PAUSE_MS = 5 * 60e3; // credencial recusada: tempo sem insistir

/** Código curto ou completo do evento → tipo do sistema. O que não está aqui vira 'other': lido, confirmado e descartado. */
const EVENTS = {
  PLC: 'placed', PLACED: 'placed',
  CFM: 'confirmed', CONFIRMED: 'confirmed',
  RTP: 'ready', READY_TO_PICKUP: 'ready',
  DSP: 'dispatched', DISPATCHED: 'dispatched',
  CLT: 'dispatched', COLLECTED: 'dispatched', // o entregador do iFood coletou
  CON: 'concluded', CONCLUDED: 'concluded',
  CAN: 'canceled', CANCELLED: 'canceled',
  CARF: 'cancel_denied', CANCELLATION_REQUEST_FAILED: 'cancel_denied',
  HSD: 'dispute', HANDSHAKE_DISPUTE: 'dispute',
  HSS: 'dispute_settled', HANDSHAKE_SETTLEMENT: 'dispute_settled',
};
const FULFILLMENT = { DELIVERY: 'delivery', TAKEOUT: 'pickup', DINE_IN: 'onsite', INDOOR: 'onsite' };
const COURIER = { IFOOD: 'ifood', MERCHANT: 'merchant' };
const SPONSOR = { IFOOD: 'ifood', MERCHANT: 'merchant' };
const SETTLED = { ACCEPTED: 'accepted', REJECTED: 'rejected', EXPIRED: 'expired' };
const DISPUTE_ACTION = { CANCELLATION: 'Pedido de cancelamento', PARTIAL_CANCELLATION: 'Pedido de cancelamento parcial', PROPOSED_AMOUNT_REFUND: 'Pedido de reembolso' };
const METHOD = { CASH: 'Dinheiro', CREDIT: 'Crédito', DEBIT: 'Débito', PIX: 'Pix', MEAL_VOUCHER: 'Vale-refeição', FOOD_VOUCHER: 'Vale-alimentação', DIGITAL_WALLET: 'Carteira digital', GIFT_CARD: 'Vale-presente' };

const num = (value) => Number(value) || 0;
const round2 = (n) => Math.round(n * 100) / 100;
const list = (value) => (Array.isArray(value) ? value : []);
const upper = (value) => String(value || '').toUpperCase();
const seg = encodeURIComponent;
const chunks = (items, size) => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
const iso = (value) => {
  const date = new Date(value || NaN);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};
const textOf = (value) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 250) : null);

// ── Tradução (funções puras) ─────────────────────────────────
function mapEvent(raw) {
  const type = EVENTS[upper(raw.code)] || EVENTS[upper(raw.fullCode)] || 'other';
  const meta = raw.metadata || {};
  const event = { id: raw.id, orderId: raw.orderId || null, merchantId: raw.merchantId ? String(raw.merchantId).toLowerCase() : null, createdAt: iso(raw.createdAt) || new Date().toISOString(), type: raw.orderId ? type : 'other' };
  if (type === 'canceled' || type === 'cancel_denied') {
    const reason = textOf(meta.reason) || textOf(meta.CANCEL_REASON) || textOf(meta.details);
    if (reason) event.reason = reason;
  }
  if (type === 'dispute') {
    // A ação diz o que está em jogo (cancelar tudo, parte ou devolver dinheiro): vai junto da mensagem do cliente
    const message = [DISPUTE_ACTION[upper(meta.action)], textOf(meta.message)].filter(Boolean).join(': ');
    event.dispute = { id: meta.disputeId || null, message: message || 'O cliente abriu uma negociação.', expiresAt: iso(meta.expiresAt), timeoutAction: meta.timeoutAction || null };
    if (!event.dispute.id) event.type = 'other';
  }
  if (type === 'dispute_settled') Object.assign(event, { disputeId: meta.disputeId || null, result: SETTLED[upper(meta.status)] || 'settled' });
  return event;
}

/** Complementos em uma lista só (as personalizações vêm dentro de cada complemento). */
const mapOptions = (options) => list(options).flatMap((op) => [{ name: op.name, qty: num(op.quantity) || 1 }, ...mapOptions(op.customization)]);

function mapItem(it) {
  const qty = num(it.quantity) || 1;
  const total = it.totalPrice ?? (it.price === undefined ? num(it.unitPrice) * qty : num(it.price)) + num(it.optionsPrice);
  return { name: it.name, qty, price: round2(num(total) / qty), note: it.observations || '', options: mapOptions(it.options) };
}

/** Cada benefício, separado por quem paga. O que não tiver dono declarado fica como 'other'. */
function mapBenefits(benefits) {
  return list(benefits).flatMap((b) => {
    const target = upper(b.target).includes('DELIVERY') ? 'delivery' : 'order';
    const line = (value, sponsor, description) => ({ value: round2(value), sponsor, target, description: description || b.campaign?.name || b.promotionName || '' });
    const parts = list(b.sponsorshipValues).filter((s) => num(s.value) > 0).map((s) => line(num(s.value), SPONSOR[upper(s.name)] || 'other', s.description));
    const rest = round2(num(b.value) - parts.reduce((s, p) => s + p.value, 0));
    return rest > 0 ? [...parts, line(rest, 'other')] : parts;
  });
}

function mapPayment(payments = {}) {
  const due = list(payments.methods).filter((m) => m.prepaid === false || upper(m.type) === 'OFFLINE');
  const label = (m) => [METHOD[upper(m.method)] || m.method, m.card?.brand || m.wallet?.name].filter(Boolean).join(' ');
  const paidLabel = list(payments.methods).filter((m) => !due.includes(m)).map(label).filter(Boolean).join(' + ') || null; // com a bandeira do cartão
  const pending = round2(payments.pending ?? due.reduce((s, m) => s + num(m.value), 0));
  if (!(pending > 0)) return { pending: 0, changeFor: null, paymentLabel: 'Pago pelo iFood', paidLabel };
  return { pending, changeFor: num(due.find((m) => num(m.cash?.changeFor) > 0)?.cash.changeFor) || null, paymentLabel: due.map(label).join(' + ') || 'Na entrega', paidLabel };
}

function mapAddress(a) {
  if (!a) return null;
  return {
    street: a.streetName || a.formattedAddress || '',
    number: a.streetNumber || '',
    complement: [a.complement, a.reference].filter(Boolean).join(' · '),
    neighborhood: a.neighborhood || '',
    city: a.city || '',
    state: a.state || '',
    cep: a.postalCode || '',
  };
}

/** Detalhe do pedido no formato do contrato. Telefone e documento do cliente ficam de fora de propósito. */
function mapOrder(o) {
  const fulfillment = FULFILLMENT[upper(o.orderType)] || null;
  const total = o.total || {};
  const scheduled = upper(o.orderTiming) === 'SCHEDULED';
  const table = o.indoor?.table || o.dineIn?.table;
  const when = o.schedule?.deliveryDateTimeStart || o.delivery?.deliveryDateTime || o.takeout?.takeoutDateTime || o.dineIn?.deliveryDateTime || o.indoor?.deliveryDateTime;
  return {
    id: o.id,
    displayId: o.displayId || null,
    createdAt: iso(o.createdAt),
    customerName: o.customer?.name || null,
    fulfillment,
    deliveredBy: fulfillment === 'delivery' ? COURIER[upper(o.delivery?.deliveredBy)] || null : null,
    address: fulfillment === 'delivery' ? mapAddress(o.delivery?.deliveryAddress) : null,
    notes: [table ? `Mesa ${table}` : null, o.extraInfo, o.delivery?.observations].filter(Boolean).join(' · ') || null,
    pickupCode: o.delivery?.pickupCode || null,
    items: list(o.items).map(mapItem),
    discounts: mapBenefits(o.benefits),
    subtotal: num(total.subTotal),
    deliveryFee: num(total.deliveryFee),
    additionalFees: num(total.additionalFees),
    total: num(total.orderAmount),
    ...mapPayment(o.payments),
    scheduledFor: scheduled ? iso(when) : null,
    preparationStart: scheduled ? iso(o.preparationStartDateTime) : null,
  };
}

/**
 * iFood de verdade (Merchant API), com aplicativo centralizado: um clientId e um clientSecret da agência valem para
 * todas as lojas que autorizaram o aplicativo. O token fica só na memória.
 *
 * O iFood bloqueia quem insiste no erro. Por isso: nada se repete sozinho aqui dentro, fora uma renovação de token
 * depois de um 401; credencial recusada pausa tudo por alguns minutos; loja sem permissão sai da consulta.
 */
class IfoodMerchantApi extends IfoodGateway {
  static key = 'api';

  constructor({ clientId, clientSecret, baseUrl = HOST, fetchImpl = globalThis.fetch, now = Date.now, log = () => {} }) {
    super();
    if (!clientId || !clientSecret) throw new Error('[ifood] Defina IFOOD_CLIENT_ID e IFOOD_CLIENT_SECRET.');
    Object.assign(this, { clientId, clientSecret, baseUrl, now, log, fetch: fetchImpl });
    this.token = null; // { value, renewAt }
    this.renewing = null;
    this.authError = null; // { until, error }
    this.denied = new Map(); // merchantId → até quando não perguntar por ela
  }

  // ── Autenticação ───────────────────────────────────────────
  /** Token válido, renovado antes de vencer. Pedidos ao mesmo tempo esperam a mesma renovação. */
  async accessToken() {
    if (this.token && this.token.renewAt > this.now()) return this.token.value;
    if (this.authError && this.authError.until > this.now()) throw this.authError.error;
    if (!this.renewing) this.renewing = this.renew().finally(() => { this.renewing = null; });
    return this.renewing;
  }

  async renew() {
    const body = new URLSearchParams({ grantType: 'client_credentials', clientId: this.clientId, clientSecret: this.clientSecret });
    const res = await this.send('POST', '/authentication/v1.0/oauth/token', { body });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.accessToken) {
      if (res.status === 429 || res.status >= 500) throw this.failure(res, data);
      if (res.ok) throw new IfoodError('O iFood não respondeu direito. Tente de novo em instantes.'); // corpo cortado: não é recusa
      const error = new IfoodError('O iFood recusou as credenciais do aplicativo. Confira IFOOD_CLIENT_ID e IFOOD_CLIENT_SECRET.', { unavailable: true });
      this.authError = { until: this.now() + AUTH_PAUSE_MS, error };
      throw error;
    }
    const life = (num(data.expiresIn) || 3600) * 1000;
    this.authError = null;
    this.token = { value: data.accessToken, renewAt: this.now() + life - Math.min(5 * 60e3, life / 10) };
    return this.token.value;
  }

  // ── Chamadas ───────────────────────────────────────────────
  async send(method, path, { body, headers = {} } = {}) {
    const started = Date.now();
    // Só a rota: o corpo e os cabeçalhos levam segredos e dados de clientes
    const note = (result) => this.log(`${method} ${path} ${result} ${Date.now() - started}ms`);
    try {
      const res = await this.fetch(`${this.baseUrl}${path}`, { method, headers: { Accept: 'application/json', ...headers }, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
      note(res.status);
      return res;
    } catch (err) {
      note(`sem resposta (${err.name})`);
      throw new IfoodError('O iFood não respondeu. Tente de novo em instantes.', { cause: err });
    }
  }

  async request(method, path, { json, headers = {} } = {}) {
    const attempt = async () => {
      const token = await this.accessToken();
      const res = await this.send(method, path, {
        headers: { ...headers, Authorization: `Bearer ${token}`, ...(json === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: json === undefined ? undefined : JSON.stringify(json),
      });
      // Só descarta o token que falhou: outra chamada pode já ter renovado
      if (res.status === 401 && this.token?.value === token) this.token = null;
      return res;
    };
    let res = await attempt();
    if (res.status === 401) res = await attempt();
    const raw = await res.text().catch(() => '');
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch { /* resposta sem JSON */ }
    if (json?.cancellationCode) this.log(`  motivo do cancelamento: ${json.cancellationCode}`);
    if (!res.ok) {
      this.log(`  recusado: ${[textOf(data?.error?.code) || textOf(data?.code), textOf(data?.error?.message) || textOf(data?.message)].filter(Boolean).join(' ') || 'sem detalhe'}`);
      throw this.failure(res, data);
    }
    return data;
  }

  /** Erro do iFood → erro do sistema. O status que vai para o painel nunca é 401: ele encerraria a sessão da pessoa. */
  failure(res, data) {
    const { status } = res;
    const detail = textOf(data?.error?.message) || textOf(data?.message);
    const make = (message, options) => Object.assign(new IfoodError(message, options), { ifoodStatus: status });
    if (status === 401) return make('O iFood recusou o acesso do aplicativo.', { unavailable: true });
    if (status === 403) return make('O aplicativo não tem permissão nesta loja do iFood.', { status: 400, retry: false });
    if (status === 404) return make('O iFood não encontrou o que foi pedido.', { status: 404, retry: false });
    if (status === 409) return make('O pedido mudou no iFood. Aguarde e confira a situação atual.', { status: 409, retry: false });
    if (status === 429) return make('O iFood pediu para esperar. Tente de novo em instantes.', { status: 503, retryAfterMs: this.waitOf(res) });
    if (status >= 500) return make('O iFood está instável. Tente de novo em instantes.');
    return make(`O iFood recusou: ${detail || `erro ${status}`}`, { status: 400, retry: false });
  }

  /** Espera pedida num 429. X-RateLimit-Reset pode ser "daqui a tantos segundos" ou uma hora em segundos. */
  waitOf(res) {
    const value = Number(res.headers.get('retry-after') || res.headers.get('x-ratelimit-reset'));
    if (!(value > 0)) return 0;
    const ms = value > 1e9 ? value * (value > 1e12 ? 1 : 1000) - this.now() : value * 1000;
    return Math.min(Math.max(ms, 0), 10 * 60e3);
  }

  order(ref, action, json) {
    return this.request(action === undefined || action === 'cancellationReasons' ? 'GET' : 'POST', `/order/v1.0/orders/${seg(ref.id)}${action ? `/${action}` : ''}`, { json });
  }

  // ── Eventos ────────────────────────────────────────────────
  poll(ids) {
    return this.request('GET', '/events/v1.0/events:polling', { headers: { 'x-polling-merchants': ids.join(',') } });
  }

  async fetchEvents(merchantIds) {
    let ids = merchantIds.filter((id) => !this.isDenied(id));
    if (!ids.length) return [];
    let raw;
    try {
      raw = await this.poll(ids);
    } catch (err) {
      if (![400, 403].includes(err.ifoodStatus)) throw err;
      // Uma loja sem permissão não pode calar as outras: descobre quais são e pergunta só pelas demais
      const allowed = new Set(await this.merchantIds());
      const blocked = [];
      // A lista só levanta suspeitas (pode vir incompleta): quem decide é a consulta da própria loja
      for (const id of ids.filter((m) => !allowed.has(m))) {
        const refused = await this.request('GET', `/merchant/v1.0/merchants/${seg(id)}`).then(() => false, (e) => {
          if ([403, 404].includes(e.ifoodStatus)) return true;
          throw e;
        });
        if (refused) blocked.push(id);
      }
      blocked.forEach((id) => this.denied.set(id, this.now() + DENIED_MS));
      ids = ids.filter((id) => !blocked.includes(id));
      if (!blocked.length) throw err;
      if (!ids.length) return [];
      raw = await this.poll(ids);
    }
    const received = list(raw).filter((e) => e?.id);
    for (const e of received) this.log(`  evento ${e.fullCode || e.code} (${e.code}) id ${e.id} pedido ${e.orderId || '-'} criado ${e.createdAt || '-'}`);
    const events = received.map(mapEvent);
    // A documentação não garante a loja no evento. Perguntando por uma só, ela é conhecida
    if (ids.length === 1) return events.map((e) => ({ ...e, merchantId: e.merchantId || ids[0] }));
    const known = events.filter((e) => e.merchantId || e.type === 'other');
    // Os sem loja não são confirmados: voltam na próxima consulta, já feita loja por loja
    if (known.length < events.length) this.batchSize = 1;
    return known;
  }

  async acknowledge(events) {
    for (const part of chunks(events, ACK_BATCH)) await this.request('POST', '/events/v1.0/events/acknowledgment', { json: part.map((e) => ({ id: e.id })) });
  }

  // ── Lojas ──────────────────────────────────────────────────
  isDenied(id) { return (this.denied.get(id) || 0) > this.now(); }

  deniedMerchants() { return [...this.denied.keys()].filter((id) => this.isDenied(id)); }

  /** Lojas que autorizaram o aplicativo. */
  async merchantIds() {
    const ids = [];
    for (let page = 1; page <= 50; page += 1) {
      const found = list(await this.request('GET', `/merchant/v1.0/merchants?page=${page}&size=100`));
      ids.push(...found.map((m) => String(m.id).toLowerCase()));
      if (found.length < 100) break;
    }
    return ids;
  }

  async testConnection(merchantId) {
    const merchant = await this.request('GET', `/merchant/v1.0/merchants/${seg(merchantId)}`);
    this.denied.delete(merchantId);
    // A situação é um extra: sem ela, a permissão já está confirmada
    const status = await this.request('GET', `/merchant/v1.0/merchants/${seg(merchantId)}/status`).catch(() => null);
    const states = list(status).map((s) => upper(s.state));
    return { name: merchant?.name || merchant?.corporateName || null, state: ['OK', 'WARNING', 'CLOSED', 'ERROR'].find((s) => states.includes(s)) || null };
  }

  // ── Pedidos ────────────────────────────────────────────────
  async getOrder(ref) {
    try {
      const data = await this.order(ref);
      if (!data?.id) throw new IfoodError('O iFood devolveu um pedido vazio.');
      return mapOrder(data);
    } catch (err) {
      // O evento acabou de chegar, então o pedido existe: um 404 pode ser atraso do lado de lá. Poucas tentativas
      if (err.ifoodStatus === 404) Object.assign(err, { retry: true, maxAttempts: 3 });
      throw err;
    }
  }

  async confirm(ref) { await this.order(ref, 'confirm'); }

  async readyToPickup(ref) { await this.order(ref, 'readyToPickup'); }

  async dispatch(ref) { await this.order(ref, 'dispatch'); }

  async cancellationReasons(ref) {
    return list(await this.order(ref, 'cancellationReasons'))
      .map((r) => ({ code: String(r.cancelCodeId ?? r.cancellationCode ?? r.code ?? ''), description: r.description || '' }))
      .filter((r) => r.code);
  }

  async requestCancellation(ref, { code, reason }) { await this.order(ref, 'requestCancellation', { cancellationCode: code, reason }); }

  async acceptDispute(ref, disputeId) { await this.request('POST', `/order/v1.0/disputes/${seg(disputeId)}/accept`, { json: {} }); }

  async rejectDispute(ref, disputeId, { reason }) { await this.request('POST', `/order/v1.0/disputes/${seg(disputeId)}/reject`, { json: { reason } }); }
}

module.exports = { IfoodMerchantApi, mapEvent, mapOrder };
