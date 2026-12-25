// 画面の方言の表記を api/_dialect.js の TARGET_REGION から作る（ADR 0003）
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const { TARGET_REGION } = require(path.join(ROOT, 'api', '_dialect.js'));
const config = require(path.join(ROOT, 'api', 'config.js'));

function call(handler, method) {
  let out = null;
  const res = { status(code) { return { json(body) { out = { code, body }; } }; } };
  handler({ method }, res);
  return out;
}

test('/api/config は TARGET_REGION の方言名と都道府県名だけを返す', () => {
  const { code, body } = call(config, 'GET');
  assert.strictEqual(code, 200);
  assert.deepStrictEqual(body.region, { dialect: TARGET_REGION.dialect, prefecture: TARGET_REGION.prefecture });
});

test('タイトル・サブタイトル・バッジ・フッターは data-region-text の型から描き直される', () => {
  const tpl = [...html.matchAll(/data-region-text="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(tpl.filter((t) => t === '{dialect}（{prefecture}）').length >= 2, 'バッジ 2 つ');
  assert.ok(tpl.includes('{dialect}ナビ'), 'タイトル');
  assert.match(html, /applyRegion\(cfg\.region\)/);
  assert.match(html, /FIXED_REGION = fill\(/);
});

test('HTML に書いた既定の表記は、型を今の TARGET_REGION で埋めたものと同じ', () => {
  const fill = (t) => t.split('{dialect}').join(TARGET_REGION.dialect).split('{prefecture}').join(TARGET_REGION.prefecture);
  for (const m of html.matchAll(/data-region-text="([^"]+)"[^>]*>([^<]*)</g)) {
    assert.strictEqual(m[2], fill(m[1]), m[1]);
  }
  assert.match(html, new RegExp(`var FIXED_REGION = '${fill('{dialect}（{prefecture}）')}'`));
});
