// 利用 API の認証（api/_auth.js の verifyAuth）を偽の fetch で確かめる。
// これが無いと、配布先ごとのアクセスコードが読めない・契約の切れた利用者が有料 API を使い続けられる・
// アクセスコードの総当たりが止まらない、のどれが起きても、正しいコードやトークンで試す限り緑のまま出荷される。

const test = require('node:test');
const assert = require('node:assert');
const { verifyAuth, parseAccessCodes, matchAccessCode } = require('../../api/_auth');

const BASE_ENV = {
  SUPABASE_URL: 'https://x.supabase.co',
  SUPABASE_ANON_KEY: 'anon',
  SUPABASE_SERVICE_ROLE_KEY: 'svc',
};

const json = (value, status = 200) => ({ ok: status < 400, status, json: async () => value, text: async () => JSON.stringify(value) });

// URL ごとに応答を決める偽の fetch。quota は RPC の回数（key ごと）を数えて上限と比べる
function fakeSupabase({ user = { id: 'u1' }, profile = { is_admin: false, is_active: true }, quotaOk } = {}) {
  const counts = {};
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push(url);
    if (url.endsWith('/auth/v1/user')) return user ? json(user) : json({ msg: 'bad jwt' }, 401);
    if (url.includes('/rest/v1/profiles')) {
      if (profile instanceof Error) return json({ message: 'column profiles.is_active does not exist' }, 400);
      return json(profile ? [profile] : []);
    }
    if (url.endsWith('/rest/v1/rpc/bump_api_quota')) {
      const { p_key, p_limit, p_amount } = JSON.parse(init.body);
      counts[p_key] = (counts[p_key] || 0) + p_amount;
      return json(quotaOk !== undefined ? quotaOk : counts[p_key] <= p_limit);
    }
    throw new Error(`想定外の URL: ${url}`);
  };
  fn.calls = calls;
  fn.counts = counts;
  return fn;
}

const req = ({ code, token, ip = '1.2.3.4' } = {}) => ({
  headers: { 'x-forwarded-for': ip, ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: code === undefined ? {} : { accessCode: code },
});

function quietErrors(t) {
  const original = console.error;
  console.error = () => {};
  t.after(() => { console.error = original; });
}

test('ACCESS_CODES を「ラベル:コード」の並びとして読み、従来の ACCESS_CODE は default として足す', () => {
  const codes = parseAccessCodes({ ACCESS_CODES: ' nankai:abc123 , demo:x:y,broken, :nolabel,empty:', ACCESS_CODE: 'old' });
  assert.deepStrictEqual(codes, [
    { label: 'nankai', code: 'abc123' },
    { label: 'demo', code: 'x:y' },
    { label: 'default', code: 'old' },
  ]);
  assert.deepStrictEqual(parseAccessCodes({}), []);
});

test('一致したコードのラベルを返し、外れ・空・文字列でない入力は null', () => {
  const codes = [{ label: 'a', code: 'one' }, { label: 'b', code: 'two' }];
  assert.strictEqual(matchAccessCode('two', codes), 'b');
  assert.strictEqual(matchAccessCode('tw', codes), null);
  assert.strictEqual(matchAccessCode('two ', codes), null);
  assert.strictEqual(matchAccessCode('', codes), null);
  assert.strictEqual(matchAccessCode(['two'], codes), null);
});

test('正しいアクセスコードなら通り、どのコードで入ったかのラベルを返す', async () => {
  const f = fakeSupabase();
  const env = { ...BASE_ENV, ACCESS_CODES: 'nankai:abc123' };
  const r = await verifyAuth(req({ code: 'abc123' }), { fetch: f, env });
  assert.deepStrictEqual(r, { ok: true, userId: null, method: 'access_code', label: 'nankai' });
});

test('外れたアクセスコードは 401 で、失敗として IP ごとに数える', async () => {
  const f = fakeSupabase();
  const env = { ...BASE_ENV, ACCESS_CODES: 'nankai:abc123' };
  const r = await verifyAuth(req({ code: 'wrong' }), { fetch: f, env });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 401);
  assert.strictEqual(f.counts['fail:1.2.3.4'], 1);
});

test('失敗が上限を超えた IP は、正しいコードでも 429 で止める（総当たりで当たりを見分けさせない）', async () => {
  const f = fakeSupabase();
  const env = { ...BASE_ENV, ACCESS_CODES: 'nankai:abc123', API_DAILY_LIMIT_FAIL: '3' };
  const statuses = [];
  for (let i = 0; i < 4; i++) statuses.push((await verifyAuth(req({ code: 'wrong' + i }), { fetch: f, env })).status);
  assert.deepStrictEqual(statuses, [401, 401, 401, 429]);
  const r = await verifyAuth(req({ code: 'abc123' }), { fetch: f, env });
  assert.strictEqual(r.status, 429);
  // 別の IP は止まらない
  assert.strictEqual((await verifyAuth(req({ code: 'abc123', ip: '9.9.9.9' }), { fetch: f, env })).ok, true);
});

test('ログイン済みなら、ブラウザに古いアクセスコードが残っていても通し、失敗として数えない', async () => {
  const f = fakeSupabase();
  const env = { ...BASE_ENV, ACCESS_CODES: 'nankai:abc123' };
  const r = await verifyAuth(req({ code: 'stale', token: 'jwt' }), { fetch: f, env });
  assert.deepStrictEqual(r, { ok: true, userId: 'u1', method: 'supabase', label: null });
  assert.strictEqual(f.counts['fail:1.2.3.4'] || 0, 0);
});

test('契約が有効でないログイン利用者は 403 と日本語の文を返す', async () => {
  for (const profile of [{ is_admin: false, is_active: false }, null]) {
    const r = await verifyAuth(req({ token: 'jwt' }), { fetch: fakeSupabase({ profile }), env: BASE_ENV });
    assert.deepStrictEqual(r, { ok: false, status: 403, error: '契約が有効になっていません。管理者にお問い合わせください' });
  }
});

test('管理者は契約の有無に関係なく通る', async () => {
  const f = fakeSupabase({ profile: { is_admin: true, is_active: false } });
  assert.strictEqual((await verifyAuth(req({ token: 'jwt' }), { fetch: f, env: BASE_ENV })).ok, true);
});

test('契約を確かめられないとき（列が無い・service_role key が無い）は通さない', async (t) => {
  quietErrors(t);
  const noColumn = await verifyAuth(req({ token: 'jwt' }), { fetch: fakeSupabase({ profile: new Error() }), env: BASE_ENV });
  assert.strictEqual(noColumn.status, 500);
  const { SUPABASE_SERVICE_ROLE_KEY, ...noSvc } = BASE_ENV;
  const r = await verifyAuth(req({ token: 'jwt' }), { fetch: fakeSupabase(), env: noSvc });
  assert.strictEqual(r.status, 500);
});

test('無効なトークンは 401', async () => {
  const r = await verifyAuth(req({ token: 'bad' }), { fetch: fakeSupabase({ user: null }), env: BASE_ENV });
  assert.strictEqual(r.status, 401);
});

test('accessCode が文字列でなくても例外を投げずに 401', async () => {
  const env = { ...BASE_ENV, ACCESS_CODES: 'nankai:abc123' };
  for (const body of [{ accessCode: ['abc123'] }, { accessCode: { a: 1 } }, 'text', undefined]) {
    const r = await verifyAuth({ headers: {}, body }, { fetch: fakeSupabase(), env });
    assert.strictEqual(r.status, 401);
  }
});
