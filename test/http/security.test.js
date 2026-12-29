const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startApp, createClient, ADMIN } = require('../helpers/app');
const { SimulatorProvider } = require('../../src/messaging/providers/SimulatorProvider');
const { WhatsAppCloudProvider } = require('../../src/messaging/providers/WhatsAppCloudProvider');

// O teste chega por 127.0.0.1, que é proxy de confiança: o X-Forwarded-For faz o papel de cada cliente
const from = (ip) => ({ 'X-Forwarded-For': ip });

describe('proteções das rotas', () => {
  let ctx;
  let seq = 0;
  before(async () => { ctx = await startApp(); });
  after(async () => { await ctx?.close(); });
  const login = (ip, email, password) => ctx.client().post('/api/auth/login', { email, password }, from(ip));
  const newRestaurant = async () => { seq += 1; return (await ctx.agency.post('/api/restaurants', { name: `Cantina ${seq}` })).data; };

  it('login: 5 erros do mesmo IP no mesmo e-mail bloqueiam, até com a senha certa; outro IP segue entrando', async () => {
    for (let i = 0; i < 5; i += 1) assert.equal((await login('10.1.0.1', ADMIN.email, 'errada')).status, 401);
    const blocked = await login('10.1.0.1', ` ${ADMIN.email.toUpperCase()} `, ADMIN.password);
    assert.equal(blocked.status, 429);
    assert.match(blocked.data.error, /Muitas tentativas. Tente de novo em 15 minutos/);
    assert.ok(Number(blocked.headers.get('retry-after')) > 800);
    assert.equal((await login('10.1.0.2', ADMIN.email, ADMIN.password)).status, 200);
  });

  it('login: tentativas simultâneas não passam do limite', async () => {
    const all = await Promise.all(Array.from({ length: 12 }, () => login('10.1.1.1', ADMIN.email, 'errada')));
    assert.equal(all.filter((r) => r.status === 401).length, 5);
    assert.equal(all.filter((r) => r.status === 429).length, 7);
  });

  it('login: acertar não gasta o limite', async () => {
    for (let i = 0; i < 40; i += 1) assert.equal((await login('10.1.2.1', ADMIN.email, ADMIN.password)).status, 200);
  });

  it('login: vários e-mails do mesmo IP param em 30, e forjar o X-Forwarded-For não ajuda', async () => {
    let last;
    // O proxy acrescenta o IP real no fim; o começo é o que o cliente mandou
    for (let i = 0; i < 31; i += 1) last = await login(`99.0.0.${i}, 10.1.3.1`, `pessoa${i}@teste.com.br`, 'errada');
    assert.equal(last.status, 429);
  });

  it('troca da própria senha: 5 erros da senha atual bloqueiam', async () => {
    const r = await newRestaurant();
    await ctx.agency.post(`/api/restaurants/${r.id}/users`, { name: 'Ana', email: 'ana@limite.com.br', password: 'senha-ana-123' });
    const ana = ctx.client();
    await ana.login('ana@limite.com.br', 'senha-ana-123');
    for (let i = 0; i < 5; i += 1) assert.equal((await ana.put('/api/me/password', { current: 'x', password: 'senha-nova-123' })).status, 400);
    assert.equal((await ana.put('/api/me/password', { current: 'senha-ana-123', password: 'senha-nova-123' })).status, 429);
  });

  it('"esqueci minha senha" tem limite por IP', async () => {
    const forgot = () => ctx.client().post('/api/auth/forgot', { email: 'ninguem@teste.com.br' }, from('10.1.4.1'));
    for (let i = 0; i < 10; i += 1) assert.equal((await forgot()).status, 200);
    assert.equal((await forgot()).status, 429);
  });

  it('cookie malformado vale como sem sessão (401, e não erro interno)', async () => {
    for (const cookie of ['sc_session=%E0%A4%A', 'sc_session=abc.%C3%A9']) {
      assert.equal((await fetch(`${ctx.baseUrl}/api/auth/me`, { headers: { Cookie: cookie } })).status, 401);
    }
  });

  it('cabeçalhos de segurança nas páginas e na API; sem HSTS em http', async () => {
    const page = await fetch(`${ctx.baseUrl}/app`);
    assert.equal(page.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
    assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'self'/);
    assert.equal(page.headers.get('strict-transport-security'), null);
    assert.equal((await ctx.agency.get('/api/auth/me')).headers.get('cache-control'), 'no-store');
  });

  it('rotas abertas recusam corpo grande; o painel aceita', async () => {
    const big = { name: 'x'.repeat(200 * 1024) };
    assert.equal((await ctx.client().post('/api/public/orders', big)).status, 413);
    assert.notEqual((await ctx.agency.post('/api/preview', big)).status, 413);
  });

  it('itens inválidos de um site externo não quebram o relatório do mês', async () => {
    const r = await newRestaurant();
    const res = await ctx.client().post('/api/public/conversions', { restaurantSlug: r.slug, value: 10, orderId: 'X-1', items: [null, 'texto', { name: { a: 1 }, qty: 'muitos', price: -5 }, { name: 'Suco', qty: 2, price: 9.9, extra: 'fora' }] });
    assert.equal(res.status, 201);
    const [order] = (await ctx.agency.get(`/api/orders?restaurantId=${r.id}`)).data;
    assert.deepEqual(order.items, [{ name: '[object Object]', qty: 1, price: 0 }, { name: 'Suco', qty: 2, price: 9.9 }]);
    assert.equal((await ctx.agency.get(`/api/reports/monthly?restaurantId=${r.id}`)).status, 200);
  });
});

describe('no ar (PUBLIC_URL em https)', () => {
  let ctx;
  const warnings = [];
  const messaging = require('../../src/config').messaging;
  before(async () => {
    ctx = await startApp({
      seed: true,
      // O ajudante só registra o simulador; o webhook precisa do provedor da API Oficial
      overrides: {
        'messaging.factories': (c) => ({
          simulator: () => new SimulatorProvider(),
          'whatsapp-cloud': () => new WhatsAppCloudProvider(c.resolve('config').messaging.whatsappCloud),
        }),
      },
      logger: { log() {}, info() {}, warn: (m) => warnings.push(m), error: console.error },
      config: { production: true, messaging: { ...messaging, provider: 'simulator', whatsappCloud: { ...messaging.whatsappCloud, verifyToken: 'token-proprio', appSecret: '' } } },
    });
    ctx.config.publicUrl = 'https://painel.exemplo.com.br'; // lida a cada uso; os clientes seguem na porta local
    ctx.client = () => createClient(ctx.baseUrl);
  });
  after(async () => { await ctx?.close(); });

  it('o cookie de sessão sai com Secure, ao entrar e ao sair', async () => {
    const api = ctx.client();
    const res = await api.login(ADMIN.email, ADMIN.password);
    assert.match(res.headers.get('set-cookie'), /HttpOnly; SameSite=Lax; Path=\/; Secure; Max-Age=43200$/);
    assert.match((await api.post('/api/auth/logout')).headers.get('set-cookie'), /Secure; Max-Age=0$/);
    assert.match(res.headers.get('strict-transport-security'), /max-age/);
  });

  it('os acessos de demonstração nascem sem as senhas do README', async () => {
    assert.equal((await ctx.client().login('giulia@bellanonna.com.br', 'bellanonna')).status, 401);
    const users = (await ctx.agency.get('/api/users')).data;
    assert.ok(users.length >= 3 && users.every((u) => u.status === 'invited'));
    assert.ok(!warnings.some((w) => /demonstração/.test(w)));
  });

  it('webhook do WhatsApp: sem App Secret recusa, e o desafio volta como texto', async () => {
    assert.equal((await ctx.client().post('/webhooks/whatsapp', { entry: [] })).status, 401);
    const url = (token) => `${ctx.baseUrl}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=%3Cscript%3E1%3C/script%3E`;
    const ok = await fetch(url('token-proprio'));
    assert.equal(await ok.text(), '<script>1</script>');
    assert.match(ok.headers.get('content-type'), /^text\/plain/);
    assert.equal((await fetch(url('coral-webhook'))).status, 403);
    assert.equal((await fetch(url(''))).status, 403);
  });
});
