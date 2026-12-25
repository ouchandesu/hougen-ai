// 有料 API（Anthropic）を呼ぶ入口の共通処理：入力の確認・1 日の回数上限・利用者に返すエラー文
// convert / lookup / quiz が使う。入力の長さに上限が無いと、1 回の呼び出しで大量のトークンを使われる。
// 回数の数え上げは Supabase の RPC bump_api_quota（定義は docs/sql/api-quota.sql。リポジトリの外で人間が適用する）

// ── 使う Anthropic のモデル（convert / lookup / quiz はここだけを見る。直書きは model-id.test.js が止める） ──
const MODEL = 'claude-sonnet-4-6';

// ── 入力の上限（文字数。サロゲートペアも 1 文字と数える） ──────────
const MAX = {
  convertText:  500,  // 変換する標準語の文章
  convertLevel: 20,   // 方言の濃さ（normal など）
  charFirstPerson: 10, // キャラの一人称（わし・うち など）
  charCatchphrase: 40, // キャラの口ぐせ・語尾
  charPersonality: 80, // キャラの性格・話し方
  lookupWord:   200,  // 調べる言葉
  region:       50,   // 地域名（利用ログに残るだけ）
  quizAction:   30,   // generate / generate_choice / grade
  quizKind:     20,   // meaning / scene
  quizWord:     100,  // 採点する語
  quizQuestion: 200,  // 問い
  quizAnswer:   300,  // 利用者の記述回答
  vocabId:      100,  // 語の id
  usedIdsCount: 500,  // 出題済み id の数
  accessCode:   200,  // アクセスコード（これより長いものは照合しない）
};

// 利用者に返す文（内部のエラー文や上流の状態コードはそのまま返さない）
const MESSAGES = {
  badBody:  'リクエストの形式が正しくありません',
  upstream: 'AIの応答を取得できませんでした。時間をおいてもう一度お試しください。',
  internal: 'サーバーでエラーが発生しました。時間をおいてもう一度お試しください。',
  quota:    '本日の利用回数の上限に達しました。明日以降にもう一度お試しください。',
  authFail: 'アクセスコードの誤りが多すぎるため、本日は受け付けを停止しています。管理者にお問い合わせください。',
};

// 1 日の上限の既定値（Vercel 環境変数で上書きできる）
const DEFAULT_LIMITS = {
  API_DAILY_LIMIT_USER: 200,  // ログイン利用者 1 人あたり
  API_DAILY_LIMIT_CODE: 300,  // アクセスコード × IP あたり
  API_DAILY_LIMIT_FAIL: 30,   // アクセスコードの失敗 × IP あたり
};

// req.body がオブジェクトでなければ空オブジェクトとして扱う（JSON 以外の本文や配列で落ちないように）
function bodyOf(req) {
  const b = req && req.body;
  return b && typeof b === 'object' && !Array.isArray(b) ? b : {};
}

const charCount = (s) => [...s].length;

// 文字列の入力を確かめる。返り値 { ok: true, value } / { ok: false, error }
// required: 空（未指定・空白のみ）を許さない。emptyError: 空のときの文（既存の画面の文言に合わせる）
function checkText(value, { label, max, required = false, emptyError }) {
  const empty = emptyError || `${label}を入力してください`;
  if (value === undefined || value === null || value === '') {
    return required ? { ok: false, error: empty } : { ok: true, value: '' };
  }
  if (typeof value !== 'string') return { ok: false, error: `${label}の形式が正しくありません` };
  if (required && !value.trim()) return { ok: false, error: empty };
  if (charCount(value) > max) return { ok: false, error: `${label}は${max}文字以内で入力してください` };
  return { ok: true, value };
}

// 語の id（辞書の id は文字列、Supabase 側は数値のこともある）。未指定は undefined のまま返す
function checkId(value, label) {
  if (value === undefined || value === null || value === '') return { ok: true, value: undefined };
  if (typeof value === 'number' && Number.isFinite(value)) return { ok: true, value };
  if (typeof value === 'string' && charCount(value) <= MAX.vocabId) return { ok: true, value };
  return { ok: false, error: `${label}の形式が正しくありません` };
}

// 出題済み id の一覧
function checkIdList(value, label) {
  if (value === undefined || value === null) return { ok: true, value: [] };
  if (!Array.isArray(value) || value.length > MAX.usedIdsCount) {
    return { ok: false, error: `${label}の形式が正しくありません` };
  }
  for (const id of value) {
    if (!checkId(id, label).ok || id === undefined || id === null || id === '') {
      return { ok: false, error: `${label}の形式が正しくありません` };
    }
  }
  return { ok: true, value };
}

// キャラクターの話し方（変換の任意入力）。未指定は value: null
// オブジェクト以外・文字列でない項目・長すぎる項目は 400 にする。知らないキーは読まずに捨てる
// 中身はプロンプトに「データ」として入るので、ここでは形と長さだけを確かめる（指示の混入への備えは _character.js）
function checkCharacter(value) {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'キャラクターの形式が正しくありません' };
  const fields = [
    ['level',       { label: 'キャラの方言の濃さ', max: MAX.convertLevel }],
    ['firstPerson', { label: 'キャラの一人称',     max: MAX.charFirstPerson }],
    ['catchphrase', { label: 'キャラの口ぐせ',     max: MAX.charCatchphrase }],
    ['personality', { label: 'キャラの性格・話し方', max: MAX.charPersonality }],
  ];
  const out = {};
  for (const [key, opts] of fields) {
    const r = checkText(value[key], opts);
    if (!r.ok) return r;
    out[key] = r.value.trim();
  }
  return { ok: true, value: out };
}

// ── 1 日の回数上限 ─────────────────────────────────────────

// 利用者の IP。Vercel では x-forwarded-for / x-real-ip をプラットフォームが付け直す前提
// （手元など別の環境では利用者が書き換えられるので、上限の効き目はその前提に依存する）
function clientIp(req) {
  const h = (req && req.headers) || {};
  const first = (v) => (typeof v === 'string' ? v.split(',')[0].trim() : '');
  const ip = first(h['x-forwarded-for']) || first(h['x-real-ip']);
  return ip ? ip.slice(0, 64) : 'unknown';
}

// 数える単位。ログイン利用者は人ごと、アクセスコードは「どのコードか × IP」ごと
// コードのラベルを鍵に入れるのは、漏れたコードを api_quota の行から突き止められるようにするため
// （usage_logs の列定義がリポジトリに無く、列を足さずに入れられるか確かめられないので、ラベルはここにだけ残す）
function quotaKey(auth, req) {
  if (auth && auth.userId) return `user:${auth.userId}`;
  return `code:${(auth && auth.label) || 'default'}:${clientIp(req)}`;
}

// 環境変数の上限（正の整数でなければ既定値）
function limitFrom(env, name) {
  const n = Number.parseInt(env[name], 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_LIMITS[name];
}

function dailyLimit(auth, env = process.env) {
  return limitFrom(env, auth && auth.userId ? 'API_DAILY_LIMIT_USER' : 'API_DAILY_LIMIT_CODE');
}

// key の今日（日本時間）の回数を amount だけ増やし、上限内なら true を返す。amount = 0 は数えずに確かめるだけ
// 失敗時は「開ける」（true を返す）：SQL の適用前や Supabase の障害でサービス全体を止めないため。
// その間は上限が効かないので、console.error に残して Vercel のログで気づけるようにする。
// 課金の青天井を防ぐ最後の砦は Anthropic 管理画面の月の上限で、こちらは利用者ごとの偏りを抑えるためのもの。
async function bumpQuota(key, limit, { fetch: fetchImpl = fetch, env = process.env, amount = 1 } = {}) {
  const url = env.SUPABASE_URL;
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) {
    console.error('[quota] SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY が未設定のため回数上限を確かめずに通す');
    return true;
  }
  try {
    const r = await fetchImpl(`${url}/rest/v1/rpc/bump_api_quota`, {
      method: 'POST',
      headers: {
        'apikey':        serviceKey,
        'Authorization': `Bearer ${serviceKey}`,
        'Content-Type':  'application/json',
      },
      body: JSON.stringify({ p_key: key, p_limit: limit, p_amount: amount }),
    });
    if (!r.ok) {
      const detail = await r.text().catch(() => '');
      console.error(`[quota] bump_api_quota が失敗したため通す（${r.status}）`, detail.slice(0, 300));
      return true;
    }
    const within = await r.json();
    if (typeof within !== 'boolean') {
      console.error('[quota] bump_api_quota の戻り値が真偽値でないため通す', within);
      return true;
    }
    return within;
  } catch (err) {
    console.error('[quota] bump_api_quota に接続できないため通す', err && err.message);
    return true;
  }
}

// 有料 API を呼ぶ直前に 1 回数える。返り値 { ok: true } / { ok: false, status: 429, error }
async function enforceQuota(req, auth, deps = {}) {
  const env = deps.env || process.env;
  const within = await bumpQuota(quotaKey(auth, req), dailyLimit(auth, env), { ...deps, env });
  return within ? { ok: true } : { ok: false, status: 429, error: MESSAGES.quota };
}

// ── 利用者に返すエラー ──────────────────────────────────────

// 上流（Anthropic）の失敗。状態コードや上流のエラー文は返さず、詳細はログにだけ残す
async function failUpstream(res, where, upstreamRes) {
  const detail = await upstreamRes.text().catch(() => '');
  console.error(`[${where}] Anthropic API エラー ${upstreamRes.status}`, detail.slice(0, 500));
  return res.status(502).json({ error: MESSAGES.upstream });
}

// 予期しない例外
function failInternal(res, where, err) {
  console.error(`[${where}] 予期しないエラー`, err);
  return res.status(500).json({ error: MESSAGES.internal });
}

module.exports = {
  MODEL, MAX, MESSAGES, DEFAULT_LIMITS,
  bodyOf, checkText, checkId, checkIdList, checkCharacter,
  clientIp, quotaKey, limitFrom, dailyLimit, bumpQuota, enforceQuota,
  failUpstream, failInternal,
};
