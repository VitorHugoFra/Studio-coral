const http = require('http');
const crypto = require('crypto');

/**
 * Servidor HTTP que imita a Merchant API do iFood pelo resumo técnico. Serve para testar o provedor real sem credenciais:
 * não prova que o iFood responde igual. `fail(rota, ...respostas)` força as próximas respostas de uma rota.
 */
async function startFakeIfood({ clientId = 'app-teste', clientSecret = 'segredo-teste', merchants = [] } = {}) {
  const state = { merchants: new Set(merchants), orders: new Map(), events: [], requests: [], tokens: new Set(), forced: [], tokenLife: 10800, reasons: [{ cancelCodeId: '503', description: 'ITEM INDISPONÍVEL' }] };
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;
    state.requests.push({ method: req.method, path, headers: req.headers, raw });
    const reply = (status, data, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(data === undefined ? '' : JSON.stringify(data));
    };
    const forced = state.forced.findIndex((f) => path.endsWith(f.route));
    if (forced >= 0) {
      const [{ status, data, headers }] = state.forced.splice(forced, 1);
      return reply(status, data, headers);
    }
    if (path === '/authentication/v1.0/oauth/token') {
      const form = new URLSearchParams(raw);
      if (form.get('grantType') !== 'client_credentials' || form.get('clientId') !== clientId || form.get('clientSecret') !== clientSecret) return reply(401, { error: { message: 'Bad credentials' } });
      const accessToken = crypto.randomUUID();
      state.tokens.add(accessToken);
      return reply(200, { accessToken, type: 'bearer', expiresIn: state.tokenLife });
    }
    if (!state.tokens.has(String(req.headers.authorization).replace('Bearer ', ''))) return reply(401, { message: 'token expired' });
    if (path === '/events/v1.0/events:polling') {
      const ids = String(req.headers['x-polling-merchants'] || '').split(',');
      if (ids.some((id) => !state.merchants.has(id))) return reply(403, { message: 'forbidden' });
      const found = state.events.filter((e) => ids.includes(e.owner));
      return found.length ? reply(200, found.map(({ owner, ...e }) => e)) : reply(204);
    }
    if (path === '/events/v1.0/events/acknowledgment') {
      const ids = new Set(JSON.parse(raw).map((e) => e.id));
      state.events = state.events.filter((e) => !ids.has(e.id));
      return reply(202);
    }
    if (path === '/merchant/v1.0/merchants') return reply(200, [...state.merchants].map((id) => ({ id, name: 'Loja' })));
    const merchant = path.match(/^\/merchant\/v1\.0\/merchants\/([^/]+)(\/status)?$/);
    if (merchant) {
      if (!state.merchants.has(merchant[1])) return reply(403, { message: 'forbidden' });
      return merchant[2] ? reply(200, [{ operation: 'DELIVERY', available: false, state: 'CLOSED' }]) : reply(200, { id: merchant[1], name: 'Loja de Teste' });
    }
    const order = path.match(/^\/order\/v1\.0\/orders\/([^/]+)(?:\/(\w+))?$/);
    if (order) {
      const [, id, action] = order;
      if (!state.orders.has(id)) return reply(404, { message: 'not found' });
      if (!action) return reply(200, state.orders.get(id));
      if (action === 'cancellationReasons') return reply(200, state.reasons);
      return reply(202);
    }
    if (/^\/order\/v1\.0\/disputes\/[^/]+\/(accept|reject)$/.test(path)) return reply(202);
    return reply(404, { message: 'rota desconhecida' });
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return Object.assign(state, {
    clientId,
    clientSecret,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    fail(route, ...responses) { state.forced.push(...responses.map((r) => ({ route, ...(typeof r === 'number' ? { status: r } : r) }))); },
    /** Evento do iFood para a loja `owner`; `withMerchant: false` manda sem o merchantId. */
    emit(owner, orderId, code, metadata, { withMerchant = true } = {}) {
      const event = { id: crypto.randomUUID(), code, fullCode: code, orderId, createdAt: new Date().toISOString(), metadata, ...(withMerchant ? { merchantId: owner } : {}), owner };
      state.events.push(event);
      return event;
    },
    count: (route, method) => state.requests.filter((r) => r.path.endsWith(route) && (!method || r.method === method)).length,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  });
}

/** Detalhe do pedido como a Merchant API devolve. */
function apiOrder(merchantId, changes = {}) {
  return {
    id: crypto.randomUUID(),
    displayId: '7788',
    createdAt: new Date().toISOString(),
    category: 'FOOD',
    orderType: 'DELIVERY',
    orderTiming: 'IMMEDIATE',
    extraInfo: 'Sem talher',
    merchant: { id: merchantId, name: 'Loja' },
    customer: { id: 'c1', name: 'Maria API', documentNumber: '52998224725', phone: { number: '0800 700 3020', localizer: '12345678' } },
    items: [
      { name: 'Lasanha', quantity: 2, unitPrice: 50, price: 100, optionsPrice: 20, totalPrice: 120, observations: 'sem queijo', options: [{ name: 'Bacon', quantity: 2, customization: [{ name: 'Bem passado', quantity: 1 }] }] },
      { name: 'Suco', quantity: 1, unitPrice: 10, price: 10, optionsPrice: 0, totalPrice: 10 },
    ],
    benefits: [
      { value: 25, target: 'CART', sponsorshipValues: [{ name: 'IFOOD', value: 15 }, { name: 'MERCHANT', value: 10 }], campaign: { id: 'x', name: 'Cupom' } },
      { value: 5, target: 'DELIVERY_FEE', sponsorshipValues: [{ name: 'MERCHANT', value: 5 }] },
      { value: 3, target: 'ITEM', targetId: '1' },
    ],
    total: { subTotal: 130, deliveryFee: 8, benefits: 33, additionalFees: 1, orderAmount: 106 },
    payments: { prepaid: 0, pending: 106, methods: [{ method: 'CASH', type: 'OFFLINE', value: 106, prepaid: false, cash: { changeFor: 150 } }] },
    delivery: { mode: 'DEFAULT', deliveredBy: 'MERCHANT', deliveryAddress: { streetName: 'Rua A', streetNumber: '10', neighborhood: 'Centro', city: 'Belo Horizonte', state: 'MG', postalCode: '30000000', complement: 'ap 1', reference: 'portão azul' } },
    ...changes,
  };
}

module.exports = { startFakeIfood, apiOrder };
