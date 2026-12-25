// モデル ID の直書きが散らばらないようにする: Anthropic のモデル ID は api/_limits.js の MODEL だけに書く
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const API = path.join(__dirname, '..', '..', 'api');

test('モデル ID は api/_limits.js にだけ直書きされている', () => {
  const hits = fs.readdirSync(API)
    .filter((f) => f.endsWith('.js') && f !== '_limits.js')
    .filter((f) => /['"`]claude-[a-z0-9-]+['"`]/.test(fs.readFileSync(path.join(API, f), 'utf8')));
  assert.deepStrictEqual(hits, []);
});

test('Anthropic を呼ぶ 3 つの入口は MODEL を使っている', () => {
  for (const f of ['convert.js', 'lookup.js', 'quiz.js']) {
    const src = fs.readFileSync(path.join(API, f), 'utf8');
    assert.match(src, /model:\s*MODEL\b/, f);
  }
});
