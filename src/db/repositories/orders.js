const { defineTable, isUuid, scopeId } = require('../mapper');
const { Repository } = require('./base');

/** Status em andamento (quadro de pedidos), na ordem em que o pedido avança. */
const ACTIVE_STATUSES = ['new', 'preparing', 'dispatched'];

// Itens do pedido como array jsonb (pedidos antigos podem ter outra coisa) e a quantidade de cada item (padrão 1)
const ITEMS = (alias) => `CASE WHEN jsonb_typeof(${alias}.items) = 'array' THEN ${alias}.items ELSE '[]'::jsonb END`;
const QTY = (alias) => `CASE WHEN ${alias}->>'qty' ~ '^[0-9]+(\\.[0-9]+)?$' THEN (${alias}->>'qty')::numeric ELSE 1 END`;

const table = defineTable({
  name: 'orders',
  columns: ['restaurantId', 'campaignId', 'messageId', 'contactId', 'code', 'customerName', 'orderId', 'value', 'items',
    'number', 'trackingCode', 'source', 'channel', 'status', 'statusLog', 'fulfillment', 'phone', 'cpf', 'address',
    'neighborhood', 'notes', 'subtotal', 'discount', 'coupon', 'referralId', 'couponId',
    'paymentMethod', 'paymentStatus', 'paymentProvider', 'paymentId', 'paymentUrl', 'paymentPix', 'paidAt', 'paymentError', 'paymentCheckedAt', 'external'],
  json: ['items', 'statusLog', 'address', 'paymentPix', 'external'],
  numeric: ['value', 'subtotal', 'discount'],
  unique: {
    orders_tracking_code_key: 'Código de acompanhamento repetido.',
    orders_restaurant_number: 'Número de pedido repetido.',
  },
});

const fromTotals = (row) => ({ orders: row.orders, revenue: Number(row.revenue) });

class OrdersRepo extends Repository {
  constructor(db) {
    super(db, table);
  }

  /** Registra o pedido; número de pedido repetido no restaurante devolve null. */
  createUnique(data) {
    return this.create(data, { onConflict: 'ON CONFLICT (restaurant_id, order_id) WHERE order_id IS NOT NULL DO NOTHING' });
  }

  /** Vários pedidos de uma vez, ignorando os números que o restaurante já tem (importação de planilha). */
  insertUnique(list) {
    return this.insertMany(list, { onConflict: 'ON CONFLICT (restaurant_id, order_id) WHERE order_id IS NOT NULL DO NOTHING' });
  }

  /** Vendas que um site externo informou por um link de campanha (as do site próprio têm número). */
  async externalOfMessage(messageId) {
    return isUuid(messageId) ? this.where('message_id = $1 AND number IS NULL', [messageId]) : [];
  }

  async findByOrderId(restaurantId, orderId) {
    if (!isUuid(restaurantId) || !orderId) return null;
    return this.first('restaurant_id = $1 AND order_id = $2', [restaurantId, String(orderId)]);
  }

  /** Números de pedido que o restaurante já tem, entre os informados (prévia da importação). */
  async existingOrderIds(restaurantId, orderIds) {
    if (!isUuid(restaurantId) || !orderIds.length) return new Set();
    const rows = await this.db.many('SELECT order_id FROM orders WHERE restaurant_id = $1 AND order_id = ANY($2::text[])', [restaurantId, orderIds]);
    return new Set(rows.map((r) => r.order_id));
  }

  byTrackingCode(code) {
    return code ? this.first('tracking_code = $1', [String(code)]) : null;
  }

  /**
   * Pedidos com filtros (histórico e quadro). Busca por nome, telefone, número ou número externo.
   * active: só os em andamento, do mais antigo para o mais novo (a ordem da cozinha).
   */
  async list({ restaurantId, status, source, search, from, to, active = false, limit = 200 } = {}) {
    const where = ['TRUE'];
    const params = [];
    if (restaurantId) where.push(`restaurant_id = $${params.push(scopeId(restaurantId))}`);
    // O quadro só mostra o que a cozinha pode preparar: pedido online entra depois de pago
    if (active) where.push(`status = ANY($${params.push(ACTIVE_STATUSES)}::text[]) AND payment_status <> 'pending'`);
    else if (status) where.push(`status = $${params.push(String(status))}`);
    if (source) where.push(`source = $${params.push(String(source))}`);
    if (from) where.push(`created_at >= $${params.push(from)}`);
    if (to) where.push(`created_at < $${params.push(to)}`);
    const q = String(search || '').trim().toLowerCase();
    if (q) {
      const p = params.push(q);
      const digits = q.replace(/\D/g, '');
      const or = [`position($${p} in lower(COALESCE(customer_name, ''))) > 0`, `position($${p} in lower(COALESCE(order_id, ''))) > 0`, `external->>'displayId' = ltrim($${p}, '#')`];
      // Telefone com pelo menos 4 dígitos; o número do pedido só quando a busca é um número ("12" ou "#12")
      if (digits.length >= 4) or.push(`phone LIKE '%' || $${params.push(digits)} || '%'`);
      if (/^#?\d{1,9}$/.test(q)) or.push(`number = $${params.push(Number(digits))}`);
      where.push(`(${or.join(' OR ')})`);
    }
    const order = active ? 'created_at, id' : 'created_at DESC, id';
    const max = Math.min(Math.max(1, Number(limit) || 200), 500);
    return this.mapAll(await this.db.many(`SELECT * FROM orders WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ${max}`, params));
  }

  /** Pedidos online esperando o pagamento (aparecem fora do quadro). */
  async awaitingPayment(restaurantId = null) {
    return this.mapAll(await this.db.many("SELECT * FROM orders WHERE payment_status = 'pending' AND status <> 'canceled' AND ($1::uuid IS NULL OR restaurant_id = $1::uuid) ORDER BY created_at, id", [scopeId(restaurantId)]));
  }

  /** Pagamentos pendentes criados antes de um instante (varredura do prazo). */
  pendingPaymentsBefore(cutoff) {
    return this.where("payment_status = 'pending' AND created_at < $1", [cutoff], 'created_at, id');
  }

  byPaymentId(provider, paymentId) {
    return paymentId ? this.first('payment_provider = $1 AND payment_id = $2', [provider, String(paymentId)]) : null;
  }

  /**
   * Muda os dados do pagamento só se a situação ainda for uma das esperadas (webhook repetido, consulta e
   * varredura ao mesmo tempo: só o primeiro vale).
   */
  async setPayment(target, { from, patch }) {
    const id = target && typeof target === 'object' ? target.id : target;
    if (!isUuid(id)) return null;
    const map = this.table.toColumns({ ...patch, updatedAt: new Date().toISOString() });
    const params = [id, from];
    const sets = [...map].map(([col, value]) => `${col} = $${params.push(value)}`);
    const row = this.map(await this.db.one(`UPDATE orders SET ${sets.join(', ')} WHERE id = $1 AND payment_status = ANY($2::text[]) RETURNING *`, params));
    if (row && target && typeof target === 'object') Object.assign(target, row);
    return row;
  }

  /**
   * Muda o status só se o pedido ainda estiver no status que a pessoa viu, e acrescenta a entrada
   * ao histórico no próprio SQL: duas pessoas no painel ao mesmo tempo não se atropelam.
   */
  async changeStatus(target, { from, to, entry }) {
    const id = target && typeof target === 'object' ? target.id : target;
    if (!isUuid(id)) return null;
    const row = this.map(await this.db.one(`
      UPDATE orders SET status = $3, status_log = status_log || $4::jsonb, updated_at = now()
      WHERE id = $1 AND status = $2 RETURNING *`, [id, from, to, JSON.stringify([entry])]));
    if (row && target && typeof target === 'object') Object.assign(target, row);
    return row;
  }

  /** Acrescenta dados do canal externo (iFood) sem apagar os outros: a junção é feita no próprio SQL. */
  async mergeExternal(target, patch) {
    const row = this.map(await this.db.one("UPDATE orders SET external = COALESCE(external, '{}'::jsonb) || $2::jsonb, updated_at = now() WHERE id = $1 RETURNING *", [target.id, JSON.stringify(patch)]));
    if (row) Object.assign(target, row);
    return row;
  }

  /** A chamada falhou: tira a ação em andamento, se ainda for a mesma (outra pessoa pode ter pedido o cancelamento). */
  async releaseAction(target, action) {
    const row = this.map(await this.db.one("UPDATE orders SET external = external || '{\"pendingAction\": null}'::jsonb, updated_at = now() WHERE id = $1 AND external->'pendingAction' = $2::jsonb RETURNING *", [target.id, JSON.stringify(action)]));
    if (row) Object.assign(target, row);
    return row;
  }

  /** Grava a resposta dada à negociação sem apagar o resultado, que pode ter chegado durante a chamada. */
  async answerDispute(target, disputeId, answer) {
    const row = this.map(await this.db.one(`
      UPDATE orders SET external = jsonb_set(external, '{dispute}', external->'dispute' || $3::jsonb), updated_at = now()
      WHERE id = $1 AND external->'dispute'->>'id' = $2 RETURNING *`, [target.id, disputeId, JSON.stringify(answer)]));
    if (row) Object.assign(target, row);
    return row;
  }

  /**
   * Marca a ação mandada ao iFood, que fica esperando o evento. Só uma por vez: devolve null se o status mudou ou se
   * outra ainda espera resposta (feita depois de `staleBefore`). O cancelamento passa na frente das outras.
   */
  async claimAction(target, action, staleBefore) {
    const row = this.map(await this.db.one(`
      UPDATE orders SET external = external || jsonb_build_object('pendingAction', $3::jsonb, 'error', NULL), updated_at = now()
      WHERE id = $1 AND status = $2
        AND (external->>'pendingAction' IS NULL OR external->'pendingAction'->>'at' < $4 OR ($5 AND external->'pendingAction'->>'to' <> 'canceled'))
      RETURNING *`, [target.id, target.status, JSON.stringify(action), staleBefore, action.to === 'canceled']));
    if (row) Object.assign(target, row);
    return row;
  }

  /** Pedidos do iFood sem aceite, com o prazo terminando antes de `limit` (ou o lembrete do agendado antes de `now`), ainda não avisados. Ação sem resposta desde antes de `staleBefore` não conta como aceite. */
  ifoodToWarn(limit, staleBefore, now) {
    return this.where("source = 'ifood' AND status = 'new' AND (external->>'confirmBy' < $1 OR external->>'remindAt' < $3) AND external->>'deadlineWarnedAt' IS NULL AND (external->>'pendingAction' IS NULL OR external->'pendingAction'->>'at' < $2)", [limit, staleBefore, now]);
  }

  /** Pedidos recebidos do iFood de verdade no período: hora e número curto (a planilha não pode repetir). */
  async ifoodReceived(restaurantId, from, to) {
    if (!isUuid(restaurantId)) return [];
    return (await this.db.many("SELECT created_at, external->>'displayId' AS display_id FROM orders WHERE restaurant_id = $1 AND source = 'ifood' AND external->>'simulated' = 'false' AND created_at >= $2 AND created_at < $3", [restaurantId, from, to])).map((r) => ({ at: new Date(r.created_at).getTime(), displayId: r.display_id }));
  }

  /** A venda deste pedido já entrou pela planilha do iFood? Mesmo número, em horário próximo ou no dia (planilha sem hora). */
  async ifoodImported(restaurantId, displayId, { from, to, day }) {
    if (!isUuid(restaurantId) || !displayId) return false;
    return !!(await this.db.one("SELECT 1 FROM orders WHERE restaurant_id = $1 AND source = 'import' AND channel ILIKE '%ifood%' AND order_id = ANY($2::text[]) AND (created_at BETWEEN $3 AND $4 OR created_at = $5) LIMIT 1", [restaurantId, [displayId, `#${displayId}`], from, to, day]));
  }

  /** Pedidos do simulador em andamento, para ele continuar depois de o servidor reiniciar. */
  activeSimulatedIfood() {
    return this.where("source = 'ifood' AND status IN ('new', 'preparing', 'dispatched') AND external->>'simulated' = 'true'", []);
  }

  /** O restaurante tem pedidos do iFood em andamento? */
  async hasActiveIfood(restaurantId) {
    if (!isUuid(restaurantId)) return false;
    return !!(await this.db.one("SELECT 1 FROM orders WHERE restaurant_id = $1 AND source = 'ifood' AND status IN ('new', 'preparing', 'dispatched') LIMIT 1", [restaurantId]));
  }

  /** Pedidos com negociação do iFood esperando resposta (podem até já estar concluídos). */
  async openDisputes(restaurantId = null) {
    return this.mapAll(await this.db.many(`
      SELECT * FROM orders WHERE source = 'ifood' AND ($1::uuid IS NULL OR restaurant_id = $1::uuid)
        AND external->'dispute'->>'id' IS NOT NULL AND external->'dispute'->>'answer' IS NULL AND external->'dispute'->>'result' IS NULL
        AND COALESCE(external->'dispute'->>'expiresAt' > $2, true)
      ORDER BY external->'dispute'->>'expiresAt', id`, [scopeId(restaurantId), new Date(Date.now() - 10 * 60e3).toISOString()]));
  }

  /** Pedidos de um cliente, do mais novo para o mais antigo (ficha do cliente). */
  async byContact(contactId, limit = 100) {
    if (!isUuid(contactId)) return [];
    return this.mapAll(await this.db.many('SELECT * FROM orders WHERE contact_id = $1 ORDER BY created_at DESC, id LIMIT $2', [contactId, limit]));
  }

  /** Itens que o cliente mais pediu (unidades), sem os pedidos cancelados. */
  async topItemsOfContact(contactId, limit = 5) {
    if (!isUuid(contactId)) return [];
    const rows = await this.db.many(`
      SELECT it->>'name' AS name, sum(${QTY('it')})::float AS qty
      FROM orders o CROSS JOIN LATERAL jsonb_array_elements(${ITEMS('o')}) AS it
      WHERE o.contact_id = $1 AND o.status <> 'canceled' AND COALESCE(it->>'name', '') <> ''
      GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT $2`, [contactId, limit]);
    return rows.map((r) => ({ name: r.name, qty: r.qty }));
  }

  /**
   * Vendas do restaurante no período, de todas as origens, sem os cancelados (página 3 do relatório).
   * `ref` é o instante de referência da reativação: o fim do período, ou agora se o período não acabou.
   */
  async monthSales(restaurantId, from, to, ref = to) {
    const scope = scopeId(restaurantId);
    const base = "restaurant_id = $1 AND status <> 'canceled' AND created_at >= $2 AND created_at < $3";
    const [totals, bySource, customers, neighborhoods, items, inactive] = await Promise.all([
      this.db.one(`SELECT count(*)::int AS orders, COALESCE(sum(value), 0) AS revenue FROM orders WHERE ${base}`, [scope, from, to]),
      this.db.many(`SELECT source, count(*)::int AS orders, COALESCE(sum(value), 0) AS revenue FROM orders WHERE ${base} GROUP BY source ORDER BY 2 DESC, 1`, [scope, from, to]),
      this.db.one(`
        WITH buyers AS (SELECT DISTINCT contact_id FROM orders WHERE ${base} AND contact_id IS NOT NULL),
        firsts AS (SELECT contact_id, min(created_at) AS first_at FROM orders WHERE restaurant_id = $1 AND status <> 'canceled' AND contact_id IS NOT NULL GROUP BY contact_id)
        SELECT count(*)::int AS buyers, count(*) FILTER (WHERE f.first_at >= $2)::int AS new FROM buyers b JOIN firsts f USING (contact_id)`, [scope, from, to]),
      this.db.many(`SELECT neighborhood AS name, count(*)::int AS orders FROM orders WHERE ${base} AND COALESCE(neighborhood, '') <> '' GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 5`, [scope, from, to]),
      this.db.many(`
        SELECT it->>'name' AS name, sum(${QTY('it')})::float AS qty
        FROM orders o CROSS JOIN LATERAL jsonb_array_elements(${ITEMS('o')}) AS it
        WHERE o.restaurant_id = $1 AND o.status <> 'canceled' AND o.created_at >= $2 AND o.created_at < $3 AND COALESCE(it->>'name', '') <> ''
        GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 6`, [scope, from, to]),
      // Já compraram, mas a última compra (até a referência) foi há mais de 30 dias
      this.db.one(`
        SELECT count(*)::int AS total, count(*) FILTER (WHERE c.opt_in AND NOT c.opted_out)::int AS authorized
        FROM (SELECT contact_id, max(created_at) AS last_at FROM orders
              WHERE restaurant_id = $1 AND status <> 'canceled' AND contact_id IS NOT NULL AND created_at < $2
              GROUP BY contact_id) x
        JOIN contacts c ON c.id = x.contact_id
        WHERE x.last_at < $3`, [scope, ref, new Date(new Date(ref).getTime() - 30 * 864e5).toISOString()]),
    ]);
    return {
      orders: totals.orders,
      revenue: Number(totals.revenue),
      bySource: bySource.map((r) => ({ source: r.source, orders: r.orders, revenue: Number(r.revenue) })),
      customers: { buyers: customers.buyers, new: customers.new, returning: customers.buyers - customers.new },
      neighborhoods,
      items: items.map((r) => ({ name: r.name, qty: r.qty })),
      inactive,
    };
  }

  async summary({ restaurantId, campaignId, attributedOnly = false, from, to } = {}) {
    const where = ['TRUE'];
    const params = [];
    if (restaurantId) where.push(`restaurant_id = $${params.push(scopeId(restaurantId))}`);
    if (campaignId) where.push(`campaign_id = $${params.push(scopeId(campaignId))}`);
    if (attributedOnly) where.push('campaign_id IS NOT NULL');
    if (from) where.push(`created_at >= $${params.push(from)}`);
    if (to) where.push(`created_at < $${params.push(to)}`);
    return fromTotals(await this.db.one(`SELECT count(*)::int AS orders, COALESCE(sum(value), 0) AS revenue FROM orders WHERE ${where.join(' AND ')}`, params));
  }

  async summaryByCampaign(campaignIds) {
    const ids = campaignIds.filter(isUuid);
    if (!ids.length) return new Map();
    const rows = await this.db.many('SELECT campaign_id, count(*)::int AS orders, COALESCE(sum(value), 0) AS revenue FROM orders WHERE campaign_id = ANY($1::uuid[]) GROUP BY campaign_id', [ids]);
    return new Map(rows.map((r) => [r.campaign_id, fromTotals(r)]));
  }

  /** Pedidos atribuídos a campanhas a partir de um instante (série do painel). */
  attributedSince({ restaurantId, since }) {
    return this.where('campaign_id IS NOT NULL AND ($1::uuid IS NULL OR restaurant_id = $1::uuid) AND created_at >= $2', [scopeId(restaurantId), since]);
  }

  /** Últimos pedidos atribuídos a campanhas. */
  async recentAttributed({ restaurantId, limit = 6 }) {
    return this.mapAll(await this.db.many('SELECT * FROM orders WHERE campaign_id IS NOT NULL AND ($1::uuid IS NULL OR restaurant_id = $1::uuid) ORDER BY created_at DESC, id LIMIT $2', [scopeId(restaurantId), limit]));
  }

  /** Pedidos atribuídos no período (relatório mensal). */
  attributedBetween(restaurantId, from, to) {
    return this.where('restaurant_id = $1 AND campaign_id IS NOT NULL AND created_at >= $2 AND created_at < $3', [scopeId(restaurantId), from, to]);
  }
}

module.exports = { OrdersRepo, table, ACTIVE_STATUSES, ITEMS, QTY };
