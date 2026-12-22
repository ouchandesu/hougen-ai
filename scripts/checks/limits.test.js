// 有料 API の入口の共通処理（api/_limits.js）の入力確認と 1 日の回数上限を、偽の fetch で確かめる。
// これが無いと、配列や長文を送られて .trim() で落ちる・長文で大量のトークンを使われる・
// 上限を超えても 429 にならない・Supabase の障害でサービス全体が止まる、のどれが起きても何も落ちない。

const test = require('node:test');
const assert = require('node:assert');
const L = require('../../api/_limits');

const ENV = { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'svc' };

// RPC の呼び出しを記録して、決めた応答を返す偽の fetch
function fakeFetch(respond) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, body: init && init.body ? JSON.parse(init.body) : null, headers: init && init.headers });
    return respond(url, init);
  };
  fn.calls = calls;
  return fn;
}
const json = (value, status = 200) => ({ ok: status < 400, status, json: async () => value, text: async () => JSON.stringify(value) });

// console.error を黙らせつつ、呼ばれたかを数える
function captureErrors(t) {
  const original = console.error;
  const seen = [];
  console.error = (...args) => seen.push(args);
  t.after(() => { console.error = original; });
  return seen;
}

test('文字列でない入力は 400 用のエラーになり、例外を投げない', () => {
  for (const bad of [['a'], { a: 1 }, 123, true]) {
    const r = L.checkText(bad, { label: '文章', max: 500, required: true });
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /形式が正しくありません/);
  }
});

test('上限ちょうどは通り、1 文字超えると日本語のエラーになる（サロゲートペアは 1 文字）', () => {
  assert.strictEqual(L.checkText('あ'.repeat(500), { label: '文章', max: 500 }).ok, true);
  assert.strictEqual(L.checkText('😀'.repeat(500), { label: '文章', max: 500 }).ok, true);
  const r = L.checkText('あ'.repeat(501), { label: '文章', max: 500 });
  assert.deepStrictEqual(r, { ok: false, error: '文章は500文字以内で入力してください' });
});

test('必須の入力が空・空白だけなら、渡した空のときの文を返す', () => {
  for (const empty of [undefined, null, '', '   ']) {
    const r = L.checkText(empty, { label: '文章', max: 500, required: true, emptyError: '入力してね' });
    assert.deepStrictEqual(r, { ok: false, error: '入力してね' });
  }
  assert.deepStrictEqual(L.checkText(undefined, { label: '問い', max: 200 }), { ok: true, value: '' });
});

test('出題済み id の一覧は配列で、要素は短い文字列か数値に限る', () => {
  assert.deepStrictEqual(L.checkIdList(undefined, 'x'), { ok: true, value: [] });
  assert.strictEqual(L.checkIdList(['yomoda', 3], 'x').ok, true);
  assert.strictEqual(L.checkIdList('yomoda', 'x').ok, false);
  assert.strictEqual(L.checkIdList([{}], 'x').ok, false);
  assert.strictEqual(L.checkIdList(['a'.repeat(101)], 'x').ok, false);
  assert.strictEqual(L.checkIdList(new Array(501).fill('a'), 'x').ok, false);
});

test('本文がオブジェクトでなければ空オブジェクトとして扱う', () => {
  assert.deepStrictEqual(L.bodyOf({ body: undefined }), {});
  assert.deepStrictEqual(L.bodyOf({ body: 'text' }), {});
  assert.deepStrictEqual(L.bodyOf({ body: [1] }), {});
  assert.deepStrictEqual(L.bodyOf({ body: { a: 1 } }), { a: 1 });
});

test('IP は x-forwarded-for の先頭、無ければ x-real-ip、どちらも無ければ unknown', () => {
  assert.strictEqual(L.clientIp({ headers: { 'x-forwarded-for': '1.2.3.4, 10.0.0.1' } }), '1.2.3.4');
  assert.strictEqual(L.clientIp({ headers: { 'x-real-ip': '5.6.7.8' } }), '5.6.7.8');
  assert.strictEqual(L.clientIp({ headers: {} }), 'unknown');
});

test('数える単位：ログイン利用者は人ごと、アクセスコードはラベル × IP ごと', () => {
  const req = { headers: { 'x-forwarded-for': '1.2.3.4' } };
  assert.strictEqual(L.quotaKey({ userId: 'u1', method: 'supabase' }, req), 'user:u1');
  assert.strictEqual(L.quotaKey({ userId: null, method: 'access_code', label: 'nankai' }, req), 'code:nankai:1.2.3.4');
  assert.strictEqual(L.quotaKey({ userId: null, method: 'access_code' }, req), 'code:default:1.2.3.4');
});

test('上限は環境変数で変えられ、不正な値なら既定値', () => {
  assert.strictEqual(L.dailyLimit({ userId: 'u' }, {}), 200);
  assert.strictEqual(L.dailyLimit({ userId: null }, {}), 300);
  assert.strictEqual(L.dailyLimit({ userId: 'u' }, { API_DAILY_LIMIT_USER: '50' }), 50);
  assert.strictEqual(L.dailyLimit({ userId: 'u' }, { API_DAILY_LIMIT_USER: 'abc' }), 200);
  assert.strictEqual(L.dailyLimit({ userId: 'u' }, { API_DAILY_LIMIT_USER: '-1' }), 200);
});

test('上限内なら通し、RPC へ service_role で鍵と上限を送る', async () => {
  const f = fakeFetch(() => json(true));
  const r = await L.enforceQuota({ headers: {} }, { userId: 'u1' }, { fetch: f, env: ENV });
  assert.deepStrictEqual(r, { ok: true });
  assert.strictEqual(f.calls.length, 1);
  assert.strictEqual(f.calls[0].url, 'https://x.supabase.co/rest/v1/rpc/bump_api_quota');
  assert.deepStrictEqual(f.calls[0].body, { p_key: 'user:u1', p_limit: 200, p_amount: 1 });
  assert.strictEqual(f.calls[0].headers.Authorization, 'Bearer svc');
});

test('上限を超えたら 429 と日本語の文を返す', async () => {
  const f = fakeFetch(() => json(false));
  const r = await L.enforceQuota({ headers: {} }, { userId: 'u1' }, { fetch: f, env: ENV });
  assert.deepStrictEqual(r, { ok: false, status: 429, error: L.MESSAGES.quota });
});

test('Supabase の環境変数が無い・RPC が失敗・接続できないときは、ログを残して通す（fail open）', async (t) => {
  const errors = captureErrors(t);
  const cases = [
    [fakeFetch(() => json(true)), {}],
    [fakeFetch(() => json({ message: 'function not found' }, 404)), ENV],
    [fakeFetch(() => { throw new Error('network'); }), ENV],
    [fakeFetch(() => json({ unexpected: 1 })), ENV],
  ];
  for (const [f, env] of cases) {
    assert.deepStrictEqual(await L.enforceQuota({ headers: {} }, { userId: 'u1' }, { fetch: f, env }), { ok: true });
  }
  assert.strictEqual(errors.length, cases.length);
});

test('上流の失敗は 502 で固定の文だけを返し、上流のエラー文を漏らさない', async (t) => {
  captureErrors(t);
  const res = { statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await L.failUpstream(res, 'test', { status: 401, text: async () => '{"error":{"message":"invalid x-api-key"}}' });
  assert.strictEqual(res.statusCode, 502);
  assert.deepStrictEqual(res.body, { error: L.MESSAGES.upstream });
  L.failInternal(res, 'test', new Error('secret detail'));
  assert.strictEqual(res.statusCode, 500);
  assert.deepStrictEqual(res.body, { error: L.MESSAGES.internal });
});
