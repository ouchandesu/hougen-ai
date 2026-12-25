// Vercelサーバーレス関数：方言調査
// 認証：Supabaseトークン or ACCESS_CODE

const { verifyAuth } = require('./_auth');
const { logUsage }   = require('./_log');
const { TARGET_REGION, purityRule, jsonOnlyRule } = require('./_dialect'); // 対象地域と共通ルールを読み込む
const { publicEntry } = require('./_vocab');                                  // 画面に返す語の形（研修と同じ）
const { loadPublishedEntries, loadBroadcastExamples, findByWord, vocabRule } = require('./_dictionary'); // 辞書（ADR 0004）
const { MODEL, MAX, bodyOf, checkText, enforceQuota, failUpstream, failInternal } = require('./_limits');       // 入力の確認・回数上限・返すエラー文

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  // ── 認証 ──────────────────────────────────────────────────
  const auth = await verifyAuth(req);
  if (!auth.ok) {
    return res.status(auth.status).json({ error: auth.error });
  }

  // ── 入力の確認（文字列か・長さの上限） ─────────────────────
  const body = bodyOf(req);
  const dialectIn = checkText(body.dialect, { label: '調べる言葉', max: MAX.lookupWord, required: true, emptyError: '方言または単語を入力してください' });
  const regionIn  = checkText(body.region,  { label: '地域', max: MAX.region });
  const bad = [dialectIn, regionIn].find((r) => !r.ok);
  if (bad) return res.status(400).json({ error: bad.error });
  const dialect = dialectIn.value;
  const region  = regionIn.value;

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('[lookup] ANTHROPIC_API_KEY が設定されていません');
    return res.status(500).json({ error: 'サーバーの設定に問題があります。管理者にお問い合わせください。' });
  }

  // ── 1 日の回数上限（有料 API を呼ぶ直前に数える） ───────────
  const quota = await enforceQuota(req, auth);
  if (!quota.ok) return res.status(quota.status).json({ error: quota.error });

  // ── 辞書との照合 ───────────────────────────────────────────
  // 辞書（公開済みの語）にあれば、資料の意味を正としてモデルに渡し、画面にも資料と放送の用例を返す
  const { entries } = await loadPublishedEntries();
  const entry = findByWord(entries, dialect);
  const broadcastExamples = entry ? await loadBroadcastExamples(entry.id) : [];

  // ── プロンプト構築 ─────────────────────────────────────────
  // 対象方言に完全特化した指示文（共通ルールは _dialect.js に集約）
  const R = TARGET_REGION;
  const prompt = `あなたは${R.prefecture}の${R.dialect}の専門家です。
以下の言葉について、アナウンサーが学習するために必要な情報を教えてください。

${entry ? vocabRule(entry, R) : ''}

${purityRule()}

「使われる主な地域」の欄には${R.prefecture}内の地域名のみを記載してください。
入力された言葉が${R.dialect}ではない場合は、${R.dialect}での類似表現を提案してください。

${jsonOnlyRule()}

言葉：「${dialect.trim()}」

{
  "region": "使われる主な地域（${R.prefecture}内の地域名など）",
  "reading": "単語・表現のひらがなでの読み方（ふりがな）",
  "meaning": "標準語での意味（わかりやすく説明）",
  "nuance": "使われる場面やニュアンス（感情、丁寧さ、使用シーンなど）",
  "examples": [
    { "dialect": "${R.dialect}を使った例文", "standard": "標準語訳" },
    { "dialect": "${R.dialect}を使った別の例文", "standard": "標準語訳" }
  ],
  "announcer_points": {
    "broadcast_use": "放送での使用可否（使える場面・使えない場面・使う際の注意事項を含めて説明）",
    "interview_response": "取材先でこの言葉を聞いた時の対応（意味の確認方法・視聴者への伝え方など）",
    "pronunciation": "発音の注意点（アクセント・イントネーション・標準語との違いなど）"
  }
}

もし入力された言葉が${R.dialect}ではない場合は、meaning に${R.dialect}での類似表現の提案を入力してください。`;

  // ── Anthropic API 呼び出し ─────────────────────────────────
  try {
    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key':        apiKey,
        'anthropic-version': '2023-06-01',
        'content-type':      'application/json',
      },
      body: JSON.stringify({
        model:      MODEL,                  // 使用モデル（api/_limits.js の MODEL）
        max_tokens: 2048,
        messages:   [{ role: 'user', content: prompt }],
      }),
    });

    if (!anthropicRes.ok) {
      return failUpstream(res, 'lookup', anthropicRes);   // 詳細はログにだけ残し、502 と固定の文を返す
    }

    const data    = await anthropicRes.json();
    const rawText = data.content?.[0]?.text || '';

    let cleaned = rawText.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
    if (!cleaned.startsWith('{')) {
      const match = cleaned.match(/\{[\s\S]*\}/);
      cleaned = match ? match[0] : cleaned;
    }
    const result = JSON.parse(cleaned);
    if (entry) {
      result.vocab = publicEntry(entry);            // 資料の情報はモデルでなく辞書から返す
      result.broadcastExamples = broadcastExamples; // 放送での用例（放送日の新しい順）
    }

    // ── 利用ログを記録してからレスポンスを返す ──────────────
    // logUsage は失敗しても例外を外に出さないため安全に await できる
    await logUsage({
      userId:     auth.userId,
      authMethod: auth.method,
      action:     'lookup',
      region:     region || null,
    });

    return res.status(200).json(result);

  } catch (err) {
    return failInternal(res, 'lookup', err);             // 内部のエラー文は返さない
  }
};
