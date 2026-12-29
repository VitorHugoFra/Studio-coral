const net = require('net');
const { isHttps } = require('../security');

const MINUTE = 60 * 1000;

/**
 * Limites por janela de tempo. Os de login contam só o que falhou (o acerto devolve a tentativa).
 * Os públicos são folgados de propósito: no 4G, muitos clientes saem pelo mesmo IP.
 */
const LIMITS = {
  loginPair: { max: 5, windowMs: 15 * MINUTE }, // mesmo IP e mesmo e-mail
  loginIp: { max: 30, windowMs: 15 * MINUTE }, // mesmo IP, vários e-mails
  loginAccount: { max: 50, windowMs: 15 * MINUTE }, // mesmo e-mail, vários IPs
  ownPassword: { max: 5, windowMs: 15 * MINUTE }, // "senha atual" na troca da própria senha
  forgot: { max: 10, windowMs: 15 * MINUTE },
  link: { max: 30, windowMs: 15 * MINUTE },
  orders: { max: 60, windowMs: 10 * MINUTE },
  referrals: { max: 30, windowMs: 10 * MINUTE },
  conversions: { max: 120, windowMs: 10 * MINUTE },
};

/**
 * Contador em memória, com janela fixa. Basta a memória porque só há uma instância do servidor por banco
 * (Database.lockSingleInstance); reiniciar o servidor zera as contagens.
 */
class RateLimiter {
  constructor({ max, windowMs, maxKeys = 20000, now = Date.now }) {
    Object.assign(this, { max, windowMs, maxKeys, now });
    this.entries = new Map(); // chave → { count, resetAt }
  }

  /** Conta uma tentativa. Devolve 0 se pode seguir, ou em quantos segundos tentar de novo. */
  hit(key) {
    const now = this.now();
    let entry = this.entries.get(key);
    if (!entry || entry.resetAt <= now) {
      this.entries.delete(key);
      this.makeRoom(now);
      entry = { count: 0, resetAt: now + this.windowMs };
      this.entries.set(key, entry);
    }
    if (entry.count >= this.max) return Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    entry.count += 1;
    return 0;
  }

  /** Devolve uma tentativa (não era para contar). */
  refund(key) {
    const entry = this.entries.get(key);
    if (entry && entry.count > 0) entry.count -= 1;
  }

  reset(key) {
    this.entries.delete(key);
  }

  /** A memória não cresce sem fim: a janela é fixa, então as mais antigas do Map vencem primeiro. */
  makeRoom(now) {
    for (const [key, entry] of this.entries) {
      if (entry.resetAt > now && this.entries.size < this.maxKeys) break;
      this.entries.delete(key);
    }
  }
}

/** IP de quem pediu. No IPv6 vale o bloco /64, que é o que um cliente recebe (senão bastaria trocar de endereço). */
function clientKey(req) {
  const ip = String(req.ip || '').replace(/^::ffff:/i, '');
  if (!net.isIPv6(ip)) return ip || 'desconhecido';
  const [head, tail] = ip.split('%')[0].split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const full = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${full.slice(0, 4).map((p) => parseInt(p, 16).toString(16)).join(':')}::/64`;
}

const createLimiters = (config) => Object.fromEntries(Object.entries({ ...LIMITS, ...config.rateLimits })
  .map(([name, options]) => [name, new RateLimiter(options)]));

function tooMany(res, seconds) {
  const minutes = Math.ceil(seconds / 60);
  res.setHeader('Retry-After', String(seconds));
  return res.status(429).json({ error: `Muitas tentativas. Tente de novo em ${minutes} ${minutes === 1 ? 'minuto' : 'minutos'}.` });
}

/** Middleware: toda chamada conta, por IP. */
const limitByIp = (limiter) => (req, res, next) => {
  const wait = limiter.hit(clientKey(req));
  return wait ? tooMany(res, wait) : next();
};

/**
 * Cabeçalhos de segurança. O CSP não restringe scripts: o Alpine avalia expressões e as páginas têm script embutido.
 * O relatório abre num iframe do próprio painel, por isso 'self' e SAMEORIGIN.
 */
const securityHeaders = (config) => (req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Content-Security-Policy', "base-uri 'self'; object-src 'none'; frame-ancestors 'self'");
  if (isHttps(config)) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  // Dados do painel e dos pedidos não ficam no cache do navegador nem de um proxy
  if (/^\/api(\/|$)/i.test(req.path)) res.setHeader('Cache-Control', 'no-store');
  next();
};

module.exports = { RateLimiter, LIMITS, createLimiters, clientKey, tooMany, limitByIp, securityHeaders };
