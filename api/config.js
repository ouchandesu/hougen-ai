// フロントエンドに渡してよい公開設定値を返す
// SUPABASE_URL と SUPABASE_ANON_KEY は Supabase の設計上公開可能
// これらを直接 HTML に書かずここで返すことで、
// Vercel 環境変数を唯一の設定ソースに保てる

module.exports = function handler(req, res) {
  // GET 以外は拒否する
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const supabaseUrl     = process.env.SUPABASE_URL      || '';
  const supabaseAnonKey = process.env.SUPABASE_ANON_KEY || '';

  // 新規登録の画面を出すか（ALLOW_SIGNUP が 'true' のときだけ。既定は招待制で出さない）
  // これは画面の出し分けだけ。anon key で Supabase Auth の signUp を直接呼べば登録できてしまうので、
  // 登録を本当に止めるには Supabase ダッシュボードの Authentication 設定で新規登録を無効にする（人間がやる）。
  // 登録できても profiles.is_active が false の間は有料 API を使えない（api/_auth.js）
  const allowSignup = process.env.ALLOW_SIGNUP === 'true';

  // どちらかが未設定の場合は Supabase 未設定として空値を返す
  // フロントはこれを受けて「ACCESS_CODE のみモード」にフォールバックする
  return res.status(200).json({ supabaseUrl, supabaseAnonKey, allowSignup });
};
