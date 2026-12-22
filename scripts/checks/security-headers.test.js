// vercel.json のセキュリティヘッダーと、index.html / admin.html が読み込む外部の資源・接続先を突き合わせる。
// これが無いと、CDN のスクリプトを足したり版を変えたりしても integrity が無いまま・CSP に許可が無いまま出荷され、
// 前者は CDN の改ざんに無防備になり、後者は本番のブラウザで読み込みが止まるまで誰も気づかない。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const config = JSON.parse(read('vercel.json'));
const allRoutes = (config.headers || []).find((h) => h.source === '/(.*)');
const header = (key) => ((allRoutes && allRoutes.headers) || []).find((h) => h.key === key)?.value;

// CSP を { ディレクティブ: [値...] } にする
function parseCsp(value) {
  return Object.fromEntries(String(value || '').split(';').map((d) => d.trim().split(/\s+/)).filter((d) => d[0]).map(([k, ...v]) => [k, v]));
}
const csp = parseCsp(header('Content-Security-Policy'));

test('全ルートにセキュリティヘッダーが付く', () => {
  for (const key of ['Content-Security-Policy', 'X-Frame-Options', 'X-Content-Type-Options', 'Referrer-Policy',
    'Strict-Transport-Security', 'Permissions-Policy']) {
    assert.ok(header(key), `${key} が vercel.json の "/(.*)" に無い`);
  }
  assert.deepStrictEqual(csp['frame-ancestors'], ["'none'"]);
});

for (const page of ['index.html', 'admin.html']) {
  test(`${page} の外部スクリプトは版を固定し integrity を持ち、CSP の script-src で許されている`, () => {
    const tags = [...read(page).matchAll(/<script\b[^>]*\bsrc="(https?:\/\/[^"]+)"[^>]*>/g)];
    assert.ok(tags.length > 0, '外部スクリプトが見つからない（検査が素通りしていない）');
    for (const [tag, src] of tags) {
      assert.match(tag, /integrity="sha(256|384|512)-[A-Za-z0-9+/=]+"/, `${src} に integrity が無い`);
      assert.match(tag, /crossorigin="anonymous"/, `${src} に crossorigin が無い`);
      assert.doesNotMatch(src, /@\d+\//, `${src} の版が固定されていない（@2 のような範囲指定）`);
      assert.ok(csp['script-src'].includes(new URL(src).origin), `${new URL(src).origin} が script-src に無い`);
    }
  });
}

test('ナレーターの接続先として許す VOICEVOX が、CSP の connect-src にすべてある', () => {
  const m = read('index.html').match(/const NARR_ENGINE_ALLOWED = \[([^\]]*)\]/);
  assert.ok(m, 'index.html に NARR_ENGINE_ALLOWED が無い');
  const origins = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  assert.ok(origins.length > 0);
  assert.deepStrictEqual(origins.filter((o) => !csp['connect-src'].includes(o)), []);
});
