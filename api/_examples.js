// 変換モードに渡す「放送で実際に使われた伊予弁」の用例（Supabase の broadcast_examples）
// 標準語訳が付いた用例から、入力の標準語に近いものを選んでプロンプトに添える（AI だけで作らせない）
// 読み取りは anon key と RLS。失敗・未設定なら用例なしで変換を続ける

const CACHE_MS = 5 * 60 * 1000;   // 関数インスタンス内で用例を持ち回る時間
const MAX_ROWS = 2000;            // 一度に読む上限
let cache = null;                 // { examples, at }

// 標準語訳が付いた用例をすべて返す（{ transcript, standard, program, airedOn }）
async function loadConvertExamples({ fetchImpl = fetch, env = process.env, now = Date.now } = {}) {
  if (cache && now() - cache.at < CACHE_MS) return cache.examples;
  if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) return [];
  try {
    const res = await fetchImpl(
      `${env.SUPABASE_URL}/rest/v1/broadcast_examples?standard=neq.&select=transcript,standard,program,aired_on&limit=${MAX_ROWS}`,
      { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${env.SUPABASE_ANON_KEY}` } }
    );
    if (!res.ok) throw new Error(`broadcast_examples: ${res.status}`);
    const rows = await res.json();
    const examples = (Array.isArray(rows) ? rows : [])
      .filter((r) => r && typeof r.transcript === 'string' && r.transcript.trim() && typeof r.standard === 'string' && r.standard.trim())
      .map((r) => ({ transcript: r.transcript.trim(), standard: r.standard.trim(), program: r.program || '', airedOn: r.aired_on || '' }));
    cache = { examples, at: now() };
    return examples;
  } catch {
    cache = { examples: [], at: now() };   // 障害中に毎回問い合わせない
    return [];
  }
}

// 句読点・空白を除いた文字の 2 文字組
function bigrams(s) {
  const t = String(s || '').replace(/[\s、。，．,.!?！？「」『』…・〜~]/g, '');
  const out = new Set();
  for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
  return out;
}

// 入力の標準語と、用例の標準語訳の重なり（2 文字組の一致数）が多い順に最大 k 件
function pickSimilar(examples, text, k = 5) {
  const q = bigrams(text);
  if (!q.size) return [];
  return examples
    .map((x) => {
      let hit = 0;
      for (const b of bigrams(x.standard)) if (q.has(b)) hit++;
      return { x, hit };
    })
    .filter((s) => s.hit >= 2)
    .sort((a, b) => b.hit - a.hit)
    .slice(0, k)
    .map((s) => s.x);
}

// プロンプトに添える節。用例が無ければ空文字
function examplesRule(examples, R) {
  if (!examples.length) return '';
  const lines = examples.map((x) => `- 標準語「${x.standard}」→ ${R.dialect}「${x.transcript}」`).join('\n');
  return `【放送で実際に話された${R.dialect}（参考）】
${lines}
- 上は${R.prefecture}の放送で話者が実際に使った言い方です。同じ意味の箇所では、この言い回し（語尾・活用）を優先してください。
- 用例の内容（話題・固有名詞）は変換結果に持ち込まないでください。`;
}

function clearExamplesCache() {
  cache = null;
}

module.exports = { loadConvertExamples, pickSimilar, examplesRule, clearExamplesCache };
