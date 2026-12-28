const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const PUBLIC = path.join(__dirname, '..', '..', 'public');

it('nenhuma expressão do Alpine que devolve valor começa com "if…(": ela seria lida como um comando if', () => {
  for (const file of fs.readdirSync(PUBLIC).filter((f) => f.endsWith('.html'))) {
    const html = fs.readFileSync(path.join(PUBLIC, file), 'utf8');
    const bad = [...html.matchAll(/\s(x-(?:show|text|html|if|for|bind[^=]*)|:[\w-]+)="(\s*if[^"]*\([^"]*\)[^"]*)"/g)].map((m) => `${m[1]}="${m[2]}"`);
    assert.deepEqual(bad, [], file);
  }
});
