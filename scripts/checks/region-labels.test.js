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

test('入力欄の例文（placeholder）も型を持ち、既定値は型を埋めたものと同じ', () => {
  const fill = (t) => t.split('{dialect}').join(TARGET_REGION.dialect).split('{prefecture}').join(TARGET_REGION.prefecture);
  const tags = [...html.matchAll(/<(?:textarea|input)\b[^>]*data-region-placeholder="[^"]*"[^>]*>/g)].map((m) => m[0]);
  assert.ok(tags.length >= 2);
  for (const t of tags) {
    assert.strictEqual(t.match(/\splaceholder="([^"]*)"/)[1], fill(t.match(/data-region-placeholder="([^"]*)"/)[1]));
  }
});

test('script の中で方言名を文字列に直書きしない（既定値の DIALECT と FIXED_REGION だけ）', () => {
  const script = html.slice(html.lastIndexOf('<script>'), html.lastIndexOf('</script>'));
  const name = TARGET_REGION.dialect;
  const hits = script.split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))              // 行末のコメントは見ない
    .filter((line) => new RegExp(`['"\`][^'"\`]*${name}[^'"\`]*['"\`]`).test(line))
    .filter((line) => !/var (DIALECT|FIXED_REGION) = /.test(line));
  assert.deepStrictEqual(hits, []);
});
