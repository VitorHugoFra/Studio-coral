/**
 * CONTRATO DO IFOOD
 * ─────────────────
 * O IfoodService só conhece esta abstração. Implementações em src/ifood/providers: SimulatedIfood e IfoodMerchantApi.
 *
 * As ações (confirmar, despachar, cancelar, responder negociação) só dizem que o iFood ACEITOU a chamada.
 * O resultado sempre chega depois, como evento.
 *
 * Evento, já traduzido para o sistema:
 *   { id, orderId, merchantId, createdAt, type, reason?, dispute?, result? }
 *   type: 'placed' | 'confirmed' | 'ready' | 'dispatched' | 'concluded' | 'canceled' | 'cancel_denied'
 *       | 'dispute' (dispute: { id, message, expiresAt, timeoutAction }) | 'dispute_settled' (disputeId, result)
 *       | 'other' (qualquer evento que o sistema não usa: a leitura é confirmada e ele é descartado)
 *
 * Referência do pedido (ref): { id, merchantId }
 */
/* eslint-disable no-unused-vars, class-methods-use-this */
class IfoodGateway {
  static key = 'abstract';

  /** Intervalo mínimo entre consultas. Abaixo de 30 s, o iFood pode bloquear o aplicativo. */
  get minPollSeconds() { return 30; }

  /** Lojas por consulta. */
  batchSize = 100;

  /** Lojas em que o iFood recusou o aplicativo (ficam fora da consulta por um tempo). */
  deniedMerchants() { return []; }

  /** Confere a permissão na loja. @returns {Promise<{ name: string|null, state: 'OK'|'WARNING'|'CLOSED'|'ERROR'|null }>} */
  async testConnection(merchantId) { throw new Error('testConnection() não implementado'); }

  /** Eventos ainda não confirmados destas lojas. O mesmo evento volta até o acknowledge. */
  async fetchEvents(merchantIds) { throw new Error('fetchEvents() não implementado'); }

  /** Confirma a leitura: estes eventos não voltam mais. */
  async acknowledge(events) { throw new Error('acknowledge() não implementado'); }

  /**
   * Detalhe do pedido.
   * @returns {Promise<{ id, displayId, createdAt, customerName, fulfillment: 'delivery'|'pickup'|'onsite',
   *   deliveredBy: 'merchant'|'ifood'|null, address: object|null, notes: string|null, pickupCode: string|null,
   *   items: { name, qty, price, note, options: { name, qty }[] }[],   price: por unidade, já com os complementos
   *   discounts: { value, sponsor: 'merchant'|'ifood'|'other', target: 'order'|'delivery', description }[],
   *   subtotal, deliveryFee, additionalFees, total,
   *   pending: number (a cobrar do cliente), changeFor: number|null, paymentLabel: string,
   *   paidLabel: string|null (como foi pago o que já está pago), scheduledFor: string|null,
   *   preparationStart: string|null (só no agendado: quando o preparo deve começar) }>}
   */
  async getOrder(ref) { throw new Error('getOrder() não implementado'); }

  /** Aceita o pedido. O detalhe precisa ter sido lido antes, ou o iFood ignora. */
  async confirm(ref) { throw new Error('confirm() não implementado'); }

  /** Pronto: retirada no balcão, coleta pelo entregador do iFood ou consumo no local. */
  async readyToPickup(ref) { throw new Error('readyToPickup() não implementado'); }

  /** Saiu para entrega com o entregador da loja. */
  async dispatch(ref) { throw new Error('dispatch() não implementado'); }

  /** Motivos de cancelamento aceitos para este pedido, agora. @returns {Promise<{ code, description }[]>} */
  async cancellationReasons(ref) { throw new Error('cancellationReasons() não implementado'); }

  /** Pede o cancelamento. A resposta vem como evento: 'canceled' ou 'cancel_denied'. */
  async requestCancellation(ref, { code, reason }) { throw new Error('requestCancellation() não implementado'); }

  async acceptDispute(ref, disputeId) { throw new Error('acceptDispute() não implementado'); }

  async rejectDispute(ref, disputeId, { reason }) { throw new Error('rejectDispute() não implementado'); }
}

class IfoodError extends Error {
  /**
   * `retry`: vale tentar de novo sozinho (429, 5xx, rede). Erros 4xx não se repetem: insistir bloqueia o aplicativo.
   * `retryAfterMs`: espera pedida pelo iFood. `unavailable`: credencial recusada; o problema não é do pedido, então
   * o evento espera sem gastar as tentativas dele.
   */
  constructor(message, { status = 502, retry = true, retryAfterMs = 0, unavailable = false, cause } = {}) {
    super(message, { cause });
    this.status = status;
    this.retry = retry;
    this.retryAfterMs = retryAfterMs;
    this.unavailable = unavailable;
  }
}

module.exports = { IfoodGateway, IfoodError };
