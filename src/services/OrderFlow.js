/** Caminho do pedido, na ordem. Cancelado fica fora: dá para cancelar de qualquer passo antes do fim. */
const FLOW = ['new', 'preparing', 'dispatched', 'completed'];
const FINAL = new Set(['completed', 'canceled']);
const STATUSES = new Set([...FLOW, 'canceled']);

/** Só para a frente (pode pular passos) ou para cancelado; concluído e cancelado são finais. */
function canMove(from, to) {
  if (FINAL.has(from) || !STATUSES.has(to) || from === to) return false;
  return to === 'canceled' || FLOW.indexOf(to) > FLOW.indexOf(from);
}

module.exports = { FLOW, FINAL, STATUSES, canMove };
