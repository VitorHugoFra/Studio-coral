/** Eventos recebidos do iFood: a caixa de entrada que permite confirmar a leitura sem perder nada. */
class IfoodEventsRepo {
  constructor(db) {
    this.db = db;
  }

  /** Guarda o evento; repetido (mesmo id) é ignorado. */
  async save(event, restaurantId) {
    await this.db.query('INSERT INTO ifood_events (id, restaurant_id, order_ref, payload) VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT (id) DO NOTHING', [String(event.id), restaurantId, event.orderId || null, JSON.stringify(event)]);
  }

  /** Pendentes na ordem de chegada, inclusive os que ainda esperam a próxima tentativa. */
  async pending() {
    return (await this.db.many("SELECT * FROM ifood_events WHERE status = 'pending' ORDER BY seq LIMIT 500")).map((r) => ({
      id: r.id, restaurantId: r.restaurant_id, orderRef: r.order_ref, event: r.payload, attempts: r.attempts, nextAttemptAt: new Date(r.next_attempt_at).getTime(),
    }));
  }

  /** Quantas vezes os eventos deste pedido já falharam (o iFood bloqueia quem insiste no mesmo pedido). */
  async failuresOf(orderRef) {
    return (await this.db.one('SELECT COALESCE(sum(attempts), 0)::int AS n FROM ifood_events WHERE order_ref = $1', [orderRef])).n;
  }

  async done(id) {
    await this.db.query("UPDATE ifood_events SET status = 'done', error = NULL WHERE id = $1", [id]);
  }

  async failed(id, { error, retryAt = null }) {
    await this.db.query("UPDATE ifood_events SET attempts = attempts + 1, error = $2, status = CASE WHEN $3::timestamptz IS NULL THEN 'failed' ELSE 'pending' END, next_attempt_at = COALESCE($3::timestamptz, next_attempt_at) WHERE id = $1", [id, String(error).slice(0, 500), retryAt]);
  }

  /** Tenta mais tarde sem contar como falha do pedido (ex.: credencial do aplicativo recusada). */
  async postpone(id, { error, until }) {
    await this.db.query('UPDATE ifood_events SET error = $2, next_attempt_at = $3::timestamptz WHERE id = $1', [id, String(error).slice(0, 500), until]);
  }

  /** Restaurantes com pedidos que não puderam ser lidos (ou já falharam duas vezes, ou esperam demais pela segunda tentativa) desde `since` (os que entraram depois não contam). */
  async lostSince(since) {
    return (await this.db.many(`
      SELECT e.restaurant_id, count(DISTINCT e.order_ref)::int AS n FROM ifood_events e
      WHERE (e.status = 'failed' OR (e.status = 'pending' AND (e.attempts >= 2 OR (e.attempts = 1 AND e.next_attempt_at > e.created_at + interval '2 minutes')))) AND e.created_at >= $1
        AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.restaurant_id = e.restaurant_id AND o.order_id = 'ifood-' || e.order_ref)
      GROUP BY 1`, [since])).map((r) => ({ restaurantId: r.restaurant_id, orders: r.n }));
  }

  /** Os já tratados servem só para reconhecer repetidos, que o iFood para de mandar depois de algumas horas. */
  async purge(before) {
    await this.db.query("DELETE FROM ifood_events WHERE status = 'done' AND created_at < $1", [before]);
  }
}

module.exports = { IfoodEventsRepo };
