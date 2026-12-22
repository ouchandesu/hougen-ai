// 変換モードに放送の用例を添える（api/_examples.js）ことを固定する。
// これが無いと、用例の読み出しが壊れても変換は AI だけで動き続け、方言の質が落ちたことに誰も気づかない。

const test = require('node:test');
const assert = require('node:assert');
const ex = require('../../api/_examples');
const { TARGET_REGION } = require('../../api/_dialect');

const ROWS = [
  { transcript: 'めっちゃ見とる', standard: 'すごく見ている', program: 'もぎたてテレビ', aired_on: '2026-05-31' },
  { transcript: 'ここつけて温まるんやけん', standard: 'ここにつけて温まるんだから', program: 'もぎたてテレビ', aired_on: '2026-06-28' },
  { transcript: '儲かっとったら', standard: '儲かっていたら', program: 'もぎたてテレビ', aired_on: '2026-07-05' },
  { transcript: '訳なし', standard: '', program: 'x', aired_on: '2026-07-05' },
];
const env = { SUPABASE_URL: 'https://db.example', SUPABASE_ANON_KEY: 'anon' };
const okFetch = async () => ({ ok: true, json: async () => ROWS });

test('読み出し: 標準語訳がある用例だけを返し、持ち回る', async () => {
  ex.clearExamplesCache();
  let calls = 0;
  const f = async (...a) => { calls++; return okFetch(...a); };
  const got = await ex.loadConvertExamples({ fetchImpl: f, env });
  assert.strictEqual(got.length, 3);
  await ex.loadConvertExamples({ fetchImpl: f, env });
  assert.strictEqual(calls, 1);
});

test('読み出し: 未設定・失敗なら空で、例外を出さない', async () => {
  ex.clearExamplesCache();
  assert.deepStrictEqual(await ex.loadConvertExamples({ fetchImpl: okFetch, env: {} }), []);
  ex.clearExamplesCache();
  assert.deepStrictEqual(await ex.loadConvertExamples({ fetchImpl: async () => { throw new Error('down'); }, env }), []);
  ex.clearExamplesCache();
  assert.deepStrictEqual(await ex.loadConvertExamples({ fetchImpl: async () => ({ ok: false, status: 500 }), env }), []);
});

test('選択: 入力に近い標準語訳の用例を上から選び、無関係なものは選ばない', async () => {
  ex.clearExamplesCache();
  const all = await ex.loadConvertExamples({ fetchImpl: okFetch, env });
  const got = ex.pickSimilar(all, 'お店はかなり儲かっていたらしい', 5);
  assert.strictEqual(got[0].transcript, '儲かっとったら');
  assert.deepStrictEqual(ex.pickSimilar(all, '天気', 5), []);
  assert.deepStrictEqual(ex.pickSimilar(all, '', 5), []);
});

test('プロンプト: 用例があれば方言と標準語の対を入れ、無ければ空', () => {
  const s = ex.examplesRule([{ transcript: '儲かっとったら', standard: '儲かっていたら' }], TARGET_REGION);
  assert.ok(s.includes('儲かっとったら') && s.includes('儲かっていたら'));
  assert.strictEqual(ex.examplesRule([], TARGET_REGION), '');
});

test('変換 API: 用例を読み、プロンプトに添える', () => {
  const src = require('node:fs').readFileSync(require.resolve('../../api/convert.js'), 'utf8');
  assert.ok(src.includes('loadConvertExamples') && src.includes('examplesRule'));
});
