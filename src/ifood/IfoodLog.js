const fs = require('fs/promises');
const path = require('path');

const KEEP_DAYS = 30;
const FILE = /^\d{4}-\d{2}-\d{2}\.log$/;

/**
 * Registro das chamadas ao iFood e dos eventos recebidos, um arquivo por dia (UTC) em data/ifood-log.
 * Serve para mostrar ao suporte do iFood o que aconteceu e a que horas. O conteúdo dos pedidos não entra aqui.
 * Falha ao gravar nunca atrapalha a integração.
 */
class IfoodLog {
  constructor({ dir, logger = console, now = Date.now }) {
    Object.assign(this, { dir, logger, now, day: null, broken: false });
    this.queue = Promise.resolve();
  }

  write(line) {
    const at = new Date(this.now()).toISOString();
    this.queue = this.queue.then(() => this.append(at, line)).then(() => { this.broken = false; }, (err) => {
      if (!this.broken) this.logger.warn('[ifood] registro das chamadas:', err.message);
      this.broken = true;
    });
    return this.queue;
  }

  async append(at, line) {
    const day = at.slice(0, 10);
    if (day !== this.day) {
      await fs.mkdir(this.dir, { recursive: true });
      const oldest = new Date(new Date(day).getTime() - KEEP_DAYS * 864e5).toISOString().slice(0, 10);
      for (const f of await fs.readdir(this.dir)) if (FILE.test(f) && f.slice(0, 10) < oldest) await fs.rm(path.join(this.dir, f));
      this.day = day;
    }
    await fs.appendFile(path.join(this.dir, `${day}.log`), `${at} ${String(line).replace(/[\r\n]+/g, ' ')}\n`);
  }
}

module.exports = { IfoodLog };
