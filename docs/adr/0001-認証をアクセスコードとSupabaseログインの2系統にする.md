# 0001: 認証をアクセスコードとSupabaseログインの2系統にする

- ステータス: Accepted
- 実装状況: 実装済み（api/_auth.js, api/_limits.js, api/admin.js, index.html）。契約の列と回数上限の SQL は未適用（DB-853）
- 決定: 利用 API はアクセスコードか Supabase ログインのどちらかで通し、管理画面は Supabase ログインとサーバー側の is_admin 確認に限る

## コンテキスト

Anthropic API の鍵はサーバー側（Vercel 環境変数）に置いているので、API を叩ける人を絞らないと課金が誰にでも開く。
一方で、企業デモや研修の場ではアカウント作成なしにすぐ使わせたい。
個人の学習記録を端末をまたいで残すには、利用者を識別する必要がある。

## 決定

1. `api/lookup.js` / `api/convert.js` / `api/quiz.js` は `verifyAuth` を通す。
   リクエスト本文の `accessCode` が環境変数 `ACCESS_CODES` / `ACCESS_CODE` のどれかと一致するか、
   `Authorization: Bearer` のトークンを Supabase の `/auth/v1/user` が受け付け、かつ `profiles.is_active`（または `is_admin`）が
   true なら通す。
2. アクセスコードで入った利用者は匿名扱い（利用ログの `user_id` は null）で、学習記録はブラウザの localStorage に置く。
   Supabase でログインした利用者の学習記録は `training_records` に置き、初回ログイン時に localStorage の記録を移す。
3. 管理画面の API（`api/admin.js`）はアクセスコードを受け付けない。
   トークンからユーザーを特定し、`profiles.is_admin` を service_role key でサーバー側から確かめてからデータを返す。
   フロント側の判定には頼らない。

## 帰結

- アクセスコードは配布先ごとに分けられる（`ACCESS_CODES` に `ラベル:コード` を並べる。従来の `ACCESS_CODE` はラベル default）。
  照合は定時間で行い、同じ IP からの失敗が 1 日の上限を超えたら正しいコードでも止める。
  漏れたら、そのラベルのコードだけを Vercel 環境変数から外して再デプロイする。
- アクセスコード利用者は利用ログで個人を区別できない。どのコードで入ったかは回数上限の台帳（`api_quota` の key）にだけ残る
  （`usage_logs` の列定義がリポジトリに無く、列を足さずに入れられるか確かめられないため）。
- Supabase でログインした利用者は、`profiles.is_active` が true（または管理者）でなければ有料 API を使えない（契約の確認）。
  新規登録の画面は `ALLOW_SIGNUP` が true のときだけ出す。登録そのものを止めるのは Supabase の設定で行う。
- 有料 API は、ログイン利用者は人ごと、アクセスコードはラベル × IP ごとに 1 日の回数上限がある（`api/_limits.js`）。
- 認証の判定に npm の SDK を使わず fetch で済ませている（ADR 0002）。
- Supabase が未設定でもアクセスコードだけで動く（`api/config.js` が空値を返し、フロントがアクセスコードのみのモードになる）。

## 却下案

- アクセスコードのみ: 端末をまたいだ個人の学習記録が残せない。
- Supabase ログインのみ: デモや研修の場で、その場で使い始められない。
