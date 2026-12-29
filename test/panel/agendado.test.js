const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const PUBLIC = path.join(__dirname, '..', '..', 'public');

/** O componente do painel, fora do navegador: só para testar as funções de texto. */
function panel() {
  let factory;
  const context = vm.createContext({
    document: { addEventListener: (_, start) => start() },
    Alpine: { data: (_, f) => { factory = f; } },
    localStorage: { getItem: () => null },
    window: { addEventListener() {} },
    Intl, Date, console, setTimeout, setInterval, URLSearchParams,
  });
  vm.runInContext(fs.readFileSync(path.join(PUBLIC, 'assets/js/app.js'), 'utf8'), context);
  return factory();
}

it('pedido parado: encerrar pede confirmação antes de gravar', async () => {
  const p = panel();
  p.closeStuck({ id: '1', source: 'ifood', external: { displayId: '1234' } }, 'canceled');
  assert.match(p.confirmBox.title, /iFood #1234/);
  assert.match(p.confirmBox.text, /Não dá para desfazer/);
});

it('cartão do quadro: mostra para quando é o pedido agendado, até ele sair', () => {
  const p = panel();
  const today = new Date();
  today.setHours(19, 30, 0, 0);
  const later = new Date(today);
  later.setDate(later.getDate() + 2);
  const order = (scheduledFor, status = 'preparing') => ({ source: 'ifood', status, external: { scheduledFor } });
  assert.equal(p.scheduledText(order(today.toISOString())), 'Agendado para hoje, 19:30');
  assert.equal(p.scheduledText(order(today.toISOString(), 'new')), 'Agendado para hoje, 19:30');
  assert.equal(p.scheduledText(order(later.toISOString())), `Agendado para ${p.fmt.dateTime(later.toISOString())}`);
  assert.equal(p.scheduledText(order(today.toISOString(), 'dispatched')), '');
  assert.equal(p.scheduledText(order(null)), '');
  assert.equal(p.scheduledText({ source: 'site', status: 'new', external: null }), '');

  const html = fs.readFileSync(path.join(PUBLIC, 'app.html'), 'utf8');
  const card = html.match(/<article class="order-card"[\s\S]*?<\/article>/)[0];
  assert.match(card, /x-text="scheduledText\(o\)"/);
});
