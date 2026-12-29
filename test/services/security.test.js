const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { checkConfig, assertConfig, isExposed } = require('../../src/security');
const { RateLimiter, clientKey } = require('../../src/http/protection');
const { AuthService } = require('../../src/services/AuthService');

const good = {
  publicUrl: 'https://painel.exemplo.com.br',
  production: true,
  trustProxy: 1,
  admin: { email: 'admin@teste.com.br', password: 'uma-senha-propria' },
  sessionSecret: 'x'.repeat(48),
  messaging: { whatsappCloud: { appSecret: 'segredo' } },
};
const local = { ...good, production: false, publicUrl: 'http://localhost:3000' };
const EXAMPLES = { admin: { ...good.admin, password: 'coral123' }, sessionSecret: 'troque-esta-chave-por-uma-frase-longa-e-aleatoria' };

describe('configuração insegura', () => {
  it('no ar é NODE_ENV=production ou PUBLIC_URL fora da máquina local', () => {
    for (const publicUrl of ['http://localhost:3000', 'http://127.0.0.1:80', 'http://[::1]:3000']) assert.equal(isExposed({ publicUrl }), false, publicUrl);
    for (const publicUrl of ['https://coral.com.br', 'http://192.168.0.10:3000', 'http://localhost.mau.com', 'nada']) assert.equal(isExposed({ publicUrl }), true, publicUrl);
    assert.equal(isExposed({ publicUrl: 'http://localhost:3000', production: true }), true);
  });

  it('sem senha ou sem chave não sobe, nem na máquina local', () => {
    assert.equal(checkConfig({ ...local, admin: { password: '' } }).errors.length, 1);
    assert.equal(checkConfig({ ...local, sessionSecret: '' }).errors.length, 1);
    assert.throws(() => assertConfig({ ...local, sessionSecret: '' }), /SESSION_SECRET/);
    assert.throws(() => new AuthService({ config: { ...local, admin: { email: 'a@b.c', password: '' } }, repos: {} }), /ADMIN_PASSWORD/);
  });

  it('valores de exemplo ou curtos: no ar não sobe; na máquina local só avisa', () => {
    assert.equal(checkConfig({ ...good, ...EXAMPLES }).errors.length, 2);
    assert.equal(checkConfig({ ...good, admin: { password: 'curta' }, sessionSecret: 'curta' }).errors.length, 2);
    const dev = checkConfig({ ...local, ...EXAMPLES });
    assert.deepEqual([dev.errors.length, dev.warnings.length], [0, 2]);
  });

  it('configuração boa passa sem avisos', () => {
    assert.deepEqual(checkConfig(good), { errors: [], warnings: [] });
  });
});

describe('RateLimiter', () => {
  it('bloqueia depois do limite, diz quanto esperar e libera quando a janela acaba', () => {
    let now = 0;
    const l = new RateLimiter({ max: 2, windowMs: 10000, now: () => now });
    assert.deepEqual([l.hit('a'), l.hit('a'), l.hit('a'), l.hit('b')], [0, 0, 10, 0]);
    now = 4000;
    assert.equal(l.hit('a'), 6);
    now = 10000;
    assert.equal(l.hit('a'), 0);
  });

  it('refund devolve uma tentativa e a memória tem teto', () => {
    const l = new RateLimiter({ max: 1, windowMs: 10000, maxKeys: 3 });
    l.hit('a');
    l.refund('a');
    assert.equal(l.hit('a'), 0);
    for (let i = 0; i < 50; i += 1) l.hit(`k${i}`);
    assert.ok(l.entries.size <= 3);
  });

  it('IPv6 conta pelo bloco /64; IPv4 mapeado vale como IPv4', () => {
    assert.equal(clientKey({ ip: '2001:db8:1:2::1' }), clientKey({ ip: '2001:db8:1:2:ffff:1:2:3' }));
    assert.notEqual(clientKey({ ip: '2001:db8:1:2::1' }), clientKey({ ip: '2001:db8:1:3::1' }));
    assert.equal(clientKey({ ip: '::ffff:10.0.0.1' }), '10.0.0.1');
  });
});

describe('sessão da agência', () => {
  const auth = (password) => new AuthService({ config: { ...good, admin: { ...good.admin, password } }, repos: {} });
  it('trocar ADMIN_PASSWORD encerra as sessões abertas, e a marca não sai na sessão lida', () => {
    const token = auth('senha-antiga').tokenFor({ role: 'agency', name: 'Equipe' });
    assert.equal(auth('senha-antiga').verify(token).role, 'agency');
    assert.equal('pv' in auth('senha-antiga').verify(token), false);
    assert.equal(auth('senha-nova-1').verify(token), null);
  });
  it('assinatura com caractere fora do ASCII é recusada sem erro', () => {
    const token = auth('senha-antiga').tokenFor({ role: 'agency' });
    assert.equal(auth('senha-antiga').verify(`${token.slice(0, -1)}é`), null);
  });
});
