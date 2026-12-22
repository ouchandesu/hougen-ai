// 共有認証ヘルパー
// Supabaseセッショントークン（Authorization: Bearer）とアクセスコードの両方を検証する
// どちらか一方が有効なら認証成功。返り値:
//   成功 { ok: true, userId, method, label }（label はアクセスコードのラベル。ログインなら null）
//   失敗 { ok: false, status, error }（401 / 403 / 429 / 500。error は利用者に見せてよい日本語の文）

const crypto = require('crypto');
const { MAX, MESSAGES, bodyOf, clientIp, limitFrom, bumpQuota } = require('./_limits');

const MSG_UNAUTHORIZED = 'アクセスコードが正しくないか、ログインが必要です';
const MSG_INACTIVE     = '契約が有効になっていません。管理者にお問い合わせください';
const MSG_SERVER       = 'サーバーの設定に問題があります。管理者にお問い合わせください。';

// アクセスコードの一覧を環境変数から読む
//   ACCESS_CODES = "label1:code1,label2:code2"（配布先ごとにコードを分け、漏れたときに元を辿れるようにする）
//   ACCESS_CODE  = 1 つだけのコード（従来の設定。ラベルは default）
// コードに ":" を含めてよい（最初の ":" までをラベルとする）。"," は区切りなのでコードに使えない
function parseAccessCodes(env = process.env) {
  const codes = [];
  for (const part of String(env.ACCESS_CODES || '').split(',')) {
    const i = part.indexOf(':');
    if (i <= 0) continue;
    const label = part.slice(0, i).trim();
    const code  = part.slice(i + 1).trim();
    if (label && code) codes.push({ label, code });
  }
  const legacy = String(env.ACCESS_CODE || '').trim();
  if (legacy && !codes.some((c) => c.label === 'default')) codes.push({ label: 'default', code: legacy });
  return codes;
}

// 入力と一致したコードのラベルを返す（無ければ null）
// 文字列の比較は一致する長さで時間が変わるので、両方を SHA-256 にして同じ長さの値を timingSafeEqual で比べる。
// 途中で抜けずに全部のコードと比べ、どれと一致したかで時間が変わらないようにする
function matchAccessCode(input, codes) {
  if (typeof input !== 'string' || !input) return null;
  const digest = (s) => crypto.createHash('sha256').update(s, 'utf8').digest();
  const given = digest(input);
  let found = null;
  for (const { label, code } of codes) {
    if (crypto.timingSafeEqual(given, digest(code)) && found === null) found = label;
  }
  return found;
}

// deps: テスト用に fetch と env を差し替えられる（既定は本物）
async function verifyAuth(req, deps = {}) {
  const env       = deps.env || process.env;
  const fetchImpl = deps.fetch || fetch;
  const body      = bodyOf(req);
  const rawCode   = typeof body.accessCode === 'string' ? body.accessCode.trim() : '';
  const authHeader = req.headers?.authorization || req.headers?.Authorization || '';

  // ── 1. アクセスコード認証（企業デモ・共有アクセス用） ──────────
  const codes = parseAccessCodes(env);
  const triedCode = !!rawCode && codes.length > 0;
  const failKey   = `fail:${clientIp(req)}`;
  const failLimit = limitFrom(env, 'API_DAILY_LIMIT_FAIL');
  let failBlocked = false;
  if (triedCode) {
    // 同じ IP からの失敗が上限を超えていれば、照合せずに打ち切る（正しいコードでも通さない。総当たりで当たりを見分けさせない）
    // ここは数えずに確かめるだけ（amount: 0）。数えるのは最後に認証が全部通らなかったとき
    failBlocked = !(await bumpQuota(failKey, failLimit, { fetch: fetchImpl, env, amount: 0 }));
    const label = !failBlocked && rawCode.length <= MAX.accessCode ? matchAccessCode(rawCode, codes) : null;
    if (label) return { ok: true, userId: null, method: 'access_code', label };
  }

  // ── 2. Supabaseセッショントークン認証 ────────────────────────
  // アクセスコードが外れても、ログインしていればここで通す（ブラウザに古いコードが残っている利用者のため）
  let bearerFailure = null;   // ログインは確かめられたが通せなかったとき（契約が無効など）の返り値
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const result = await verifyBearer(authHeader.slice(7), env, fetchImpl);
    if (result.ok) return result;
    if (result.status !== 401) bearerFailure = result;
  }

  // ── 3. どちらも通らなかった ─────────────────────────────────
  if (triedCode) {
    if (failBlocked) return { ok: false, status: 429, error: MESSAGES.authFail };
    // 外れたアクセスコードを失敗として数える。上限を超えたらこの回から 429
    const within = await bumpQuota(failKey, failLimit, { fetch: fetchImpl, env, amount: 1 });
    if (!within) return { ok: false, status: 429, error: MESSAGES.authFail };
  }
  return bearerFailure || { ok: false, status: 401, error: MSG_UNAUTHORIZED };
}

// Bearer トークンから利用者を特定し、契約が有効か（profiles.is_active）を確かめる。管理者（is_admin）は契約に関係なく通す
// 返り値は verifyAuth と同じ形
async function verifyBearer(token, env, fetchImpl) {
  const supabaseUrl = env.SUPABASE_URL;
  const anonKey     = env.SUPABASE_ANON_KEY;
  const serviceKey  = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !anonKey) return { ok: false, status: 401, error: MSG_UNAUTHORIZED };

  let userId;
  try {
    // Supabase の /auth/v1/user エンドポイントでトークンを検証する
    // SDKは使わず fetch のみで完結させるため npm 依存不要（ADR 0002）
    const r = await fetchImpl(`${supabaseUrl}/auth/v1/user`, {
      headers: { 'Authorization': `Bearer ${token}`, 'apikey': anonKey },
    });
    if (!r.ok) return { ok: false, status: 401, error: MSG_UNAUTHORIZED };
    const user = await r.json();
    if (!user?.id) return { ok: false, status: 401, error: MSG_UNAUTHORIZED };
    userId = user.id;
  } catch (err) {
    console.error('[auth] Supabase の利用者確認に接続できない', err && err.message);
    return { ok: false, status: 401, error: MSG_UNAUTHORIZED };
  }

  // 契約の確認は service_role で読む（RLS や本人の書き換えに左右されないように）
  // 確かめられないときは通さない（fail closed）。profiles.is_active が無い（docs/sql/profiles-active.sql の適用前）もここに来る
  if (!serviceKey) {
    console.error('[auth] SUPABASE_SERVICE_ROLE_KEY が未設定のため契約を確かめられない');
    return { ok: false, status: 500, error: MSG_SERVER };
  }
  try {
    const pr = await fetchImpl(
      `${supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=is_admin,is_active`,
      { headers: { 'apikey': serviceKey, 'Authorization': `Bearer ${serviceKey}` } }
    );
    if (!pr.ok) {
      const detail = await pr.text().catch(() => '');
      console.error(`[auth] profiles の読み出しに失敗（${pr.status}）`, detail.slice(0, 300));
      return { ok: false, status: 500, error: MSG_SERVER };
    }
    const rows = await pr.json();
    const p = Array.isArray(rows) ? rows[0] : null;
    if (!p || (p.is_active !== true && p.is_admin !== true)) {
      return { ok: false, status: 403, error: MSG_INACTIVE };
    }
  } catch (err) {
    console.error('[auth] profiles の読み出し中にエラー', err && err.message);
    return { ok: false, status: 500, error: MSG_SERVER };
  }

  return { ok: true, userId, method: 'supabase', label: null };
}

// 管理者の確認（管理画面の API 用。ADR 0001 決定 3）
// アクセスコードは受け付けない。Bearer トークンからユーザーを特定し、profiles.is_admin を service_role でサーバー側から確かめる
// 返り値: { ok: true, userId, serviceKey } / { ok: false, status, error }
async function verifyAdmin(req) {
  const supabaseUrl = process.env.SUPABASE_URL;
  const anonKey     = process.env.SUPABASE_ANON_KEY;
  const serviceKey  = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !anonKey || !serviceKey) {
    return { ok: false, status: 500, error: 'サーバー設定エラー：Supabase 環境変数が未設定です（SUPABASE_URL / SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY）' };
  }

  // ── Step 1: JWT 検証でユーザー特定 ─────────────────────────
  const authHeader = req.headers?.authorization || req.headers?.Authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    return { ok: false, status: 401, error: 'ログインが必要です（管理画面はアカウントログインのみ）' };
  }
  const token = authHeader.slice(7);

  let userId;
  try {
    const r = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: { 'Authorization': `Bearer ${token}`, 'apikey': anonKey },
    });
    if (!r.ok) return { ok: false, status: 401, error: '認証トークンが無効です' };
    const u = await r.json();
    if (!u?.id) return { ok: false, status: 401, error: '認証トークンが無効です' };
    userId = u.id;
  } catch {
    return { ok: false, status: 401, error: '認証エラー：Supabase に接続できません' };
  }

  // ── Step 2: is_admin チェック（service_role でRLSをバイパス） ──
  // anon key ではなく service_role key を使うことで RLS に依存せず確実に取得する
  try {
    const pr = await fetch(
      `${supabaseUrl}/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=is_admin`,
      { headers: { 'apikey': serviceKey, 'Authorization': `Bearer ${serviceKey}` } }
    );
    if (!pr.ok) return { ok: false, status: 500, error: '権限チェックに失敗しました' };
    const rows = await pr.json();
    // profiles 行が存在しない or is_admin が false の場合は 403
    if (!Array.isArray(rows) || rows.length === 0 || !rows[0].is_admin) {
      return { ok: false, status: 403, error: '管理者権限が必要です' };
    }
  } catch {
    return { ok: false, status: 500, error: '権限チェック中にエラーが発生しました' };
  }

  return { ok: true, userId, serviceKey };
}

module.exports = { verifyAuth, verifyAdmin, parseAccessCodes, matchAccessCode };
