// プライバシーポリシー・利用規約のページと、そこへの導線・新規登録の同意確認を見る。
// これが無いと、フッターのリンクや同意のチェックを消しても、同意確認の if を落としても何も赤くならず、
// 同意を取らないまま登録を受け付けたり、下書きの〔案〕や【】・未確認のメモが公開の文に残ったまま出荷される。
// 仮置き（data-pending）の値が台帳から消えて、誰も埋めないまま忘れられるのも防ぐ。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const PAGES = { privacy: 'privacy.html', terms: 'terms.html' };
// 公開の文（HTML コメントを除いた部分）。保守者向けのメモはコメントに置く約束
const visible = (html) => html.replace(/<!--[\s\S]*?-->/g, '');

test('プライバシーポリシーと利用規約のページがある', () => {
  for (const f of Object.values(PAGES)) assert.ok(fs.existsSync(path.join(root, f)), `${f} が無い`);
});

for (const page of ['index.html', 'admin.html', 'privacy.html', 'terms.html']) {
  test(`${page} のフッターから両方のページへリンクしている`, () => {
    const footer = (visible(read(page)).match(/<footer>([\s\S]*?)<\/footer>/) || [])[1];
    assert.ok(footer, `${page} に <footer> が無い`);
    for (const f of Object.values(PAGES)) assert.match(footer, new RegExp(`href="/${f.replace('.', '\\.')}"`), `${page} のフッターに /${f} が無い`);
  });
}

test('新規登録の画面に同意のチェック欄があり、両方のページへリンクしている', () => {
  const html = visible(read('index.html'));
  const form = (html.match(/<div id="auth-signup-form"[\s\S]*?<button id="auth-signup-btn"/) || [])[0];
  assert.ok(form, '新規登録のフォームが見つからない');
  assert.match(form, /<input type="checkbox" id="auth-signup-consent"/);
  for (const f of Object.values(PAGES)) assert.match(form, new RegExp(`href="/${f.replace('.', '\\.')}"`));
  assert.match(form.replace(/<[^>]+>/g, ''), /利用規約とプライバシーポリシーに同意する/);
});

test('doSignup は同意のチェックを確かめてから signUp を呼ぶ', () => {
  const body = (read('index.html').match(/async function doSignup\(\) \{([\s\S]*?)\n    \}/) || [])[1];
  assert.ok(body, 'doSignup が見つからない');
  const check = body.search(/if \(!document\.getElementById\('auth-signup-consent'\)\.checked\) \{[^}]*return;/);
  const call = body.indexOf('.signUp(');
  assert.ok(check >= 0, '同意を確かめて return する if が無い');
  assert.ok(call > check, '同意の確認が signUp の呼び出しより後にある');
});

for (const f of Object.values(PAGES)) {
  test(`${f} に下書きの印やメモが残っていない`, () => {
    const html = read(f);
    // 〔案〕と【】はコメントの中にも残さない。未確認・メモは公開の文に出さない（コメントには書いてよい）
    assert.deepStrictEqual(html.match(/〔案〕|【|】/g), null);
    assert.deepStrictEqual(visible(html).match(/未確認|メモ：|メモ:/g), null);
  });

  test(`${f} の仮置き（data-pending）は台帳の行が引いている`, () => {
    const pending = [...read(f).matchAll(/data-pending="([^"]+)"/g)].map((m) => m[1]);
    if (pending.length === 0) return;
    const ledger = read('docs/adr/未対応実装/フロントエンド.md');
    const rows = ledger.split('\n').filter((l) => l.includes('data-pending') && l.includes(`\`${f}\``));
    assert.ok(rows.length > 0, `${f} に仮置き（${pending.join(', ')}）があるのに、台帳に data-pending と ${f} を引く行が無い`);
  });
}
