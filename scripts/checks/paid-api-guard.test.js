// Anthropic を呼ぶ API（convert / lookup / quiz）が、入力の確認と 1 日の回数上限を通ってから呼び、
// 失敗時に内部のエラー文や上流の状態コードを返さないことを、偽の fetch で handler を動かして確かめる。
// これが無いと、新しい有料 API で上限を書き忘れる・配列の入力で 500 になる・API キーの誤りの文が利用者に出る、
// のどれが起きても、正しい入力で試す限り緑のまま出荷される。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..', '..');
const apiDir = path.join(root, 'api');

// Anthropic を呼ぶ公開 API
const paidApis = fs.readdirSync(apiDir)
  .filter((n) => n.endsWith('.js') && !n.startsWith('_'))
  .filter((n) => fs.readFileSync(path.join(apiDir, n), 'utf8').includes('api.anthropic.com'));

test('Anthropic を呼ぶ公開 API がある（検査対象が空で素通りしていない）', () => {
  assert.deepStrictEqual([...paidApis].sort(), ['convert.js', 'lookup.js', 'quiz.js']);
});

test('Anthropic を呼ぶ前に enforceQuota で打ち切り、エラーは固定の文で返す', () => {
  const bad = [];
  for (const name of paidApis) {
    const src = fs.readFileSync(path.join(apiDir, name), 'utf8');
    const guard = src.search(/await enforceQuota\(req, auth\)[\s\S]*?if \(!quota\.ok\)/);
    const call = src.indexOf('api.anthropic.com');
    if (guard === -1 || call < guard) bad.push(`${name}: Anthropic の呼び出しより前に enforceQuota が無い`);
    if (/err\.message|errData|anthropicRes\.status\)/.test(src)) bad.push(`${name}: 内部・上流のエラー文や状態コードをそのまま返している`);
  }
  assert.deepStrictEqual(bad, []);
});

// ── handler を動かす ──────────────────────────────────────────
const ENV_KEYS = ['ACCESS_CODE', 'ACCESS_CODES', 'ANTHROPIC_API_KEY', 'SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY'];

// 環境変数・global.fetch・console.error を差し替え、終わったら戻す
function sandbox(t, { quotaOk = true, anthropic } = {}) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const savedFetch = global.fetch;
  const savedError = console.error;
  ENV_KEYS.forEach((k) => delete process.env[k]);
  Object.assign(process.env, {
    ACCESS_CODES: 'test:code123', ANTHROPIC_API_KEY: 'sk-test',
    SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'svc', // anon key は置かない（辞書は予備の一覧を使う）
  });
  const calls = [];
  global.fetch = async (url) => {
    calls.push(url);
    if (url.endsWith('/rpc/bump_api_quota')) return { ok: true, status: 200, json: async () => quotaOk };
    if (url.includes('api.anthropic.com')) return anthropic();
    if (url.includes('/usage_logs')) return { ok: true, status: 201 };
    throw new Error(`想定外の URL: ${url}`);
  };
  console.error = () => {};
  t.after(() => {
    ENV_KEYS.forEach((k) => (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k])));
    global.fetch = savedFetch;
    console.error = savedError;
  });
  return calls;
}

function fakeRes() {
  return { statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}

async function call(name, body) {
  const handler = require(path.join(apiDir, name));
  const res = fakeRes();
  await handler({ method: 'POST', headers: { 'x-forwarded-for': '1.2.3.4' }, body: { accessCode: 'code123', ...body } }, res);
  return res;
}

const unreachable = () => { throw new Error('Anthropic を呼んではいけない'); };

test('文字列でない・長すぎる入力は 400 で、Anthropic を呼ばない', async (t) => {
  sandbox(t, { anthropic: unreachable });
  const cases = [
    ['convert.js', { text: ['a'] }],
    ['convert.js', { text: 'あ'.repeat(501) }],
    ['convert.js', { text: 'こんにちは', level: { x: 1 } }],
    ['lookup.js', { dialect: { a: 1 } }],
    ['lookup.js', { dialect: 'あ'.repeat(201) }],
    ['quiz.js', { action: 'grade', word: 'よもだ', userAnswer: 'あ'.repeat(301) }],
    ['quiz.js', { action: 'grade', word: ['よもだ'], userAnswer: 'いい加減' }],
    ['quiz.js', { action: 'generate', usedIds: 'yomoda' }],
  ];
  for (const [name, body] of cases) {
    const res = await call(name, body);
    assert.strictEqual(res.statusCode, 400, `${name} ${JSON.stringify(body).slice(0, 60)}`);
    assert.match(res.body.error, /[ぁ-んァ-ン一-龠]/);
  }
});

test('1 日の上限を超えたら 429 で、Anthropic を呼ばない', async (t) => {
  sandbox(t, { quotaOk: false, anthropic: unreachable });
  for (const [name, body] of [['convert.js', { text: 'こんにちは' }], ['lookup.js', { dialect: 'よもだ' }],
    ['quiz.js', { action: 'grade', word: 'よもだ', userAnswer: 'いい加減' }]]) {
    const res = await call(name, body);
    assert.strictEqual(res.statusCode, 429, name);
  }
});

test('Anthropic が失敗したら 502 と固定の文を返し、上流のエラー文を漏らさない', async (t) => {
  const secret = 'invalid x-api-key sk-ant-xxxx';
  sandbox(t, { anthropic: () => ({ ok: false, status: 401, json: async () => ({ error: { message: secret } }), text: async () => secret }) });
  for (const [name, body] of [['convert.js', { text: 'こんにちは' }], ['lookup.js', { dialect: 'よもだ' }],
    ['quiz.js', { action: 'grade', word: 'よもだ', userAnswer: 'いい加減' }]]) {
    const res = await call(name, body);
    assert.strictEqual(res.statusCode, 502, name);
    assert.ok(!JSON.stringify(res.body).includes('x-api-key'), name);
  }
});
