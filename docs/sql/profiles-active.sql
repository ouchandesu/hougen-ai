-- 契約中の利用者だけに有料 API を使わせる（api/_auth.js の verifyBearer が profiles.is_active を読む）
-- Supabase の SQL Editor で人間が適用する。**api/_auth.js の変更をデプロイする前に**適用する
-- （列が無いと、ログイン利用者は全員「サーバーの設定に問題があります」で止まる。アクセスコード利用者は影響なし）。

-- 1. 契約の有無。新しく登録した人は無効から始まる（管理者が有効にするまで有料 API を使えない）
alter table public.profiles add column if not exists is_active boolean not null default false;

-- 2. いま契約している利用者を有効にする（対象を確かめてから、人間が id かメールを入れて流す）
-- update public.profiles set is_active = true where id in ('<利用者の id>', ...);
-- 管理者（is_admin = true）は is_active に関係なく通るので、ここに入れなくてよい

-- 3. 本人が自分の行の is_admin / is_active を書き換えられないようにする
--    ブラウザ（anon / authenticated）からの profiles の書き込みをテーブルごと取り上げる。
--    index.html / admin.html は profiles を書き込まない（読み書きは api/_auth.js が service_role で行う）。
--    profiles の行を auth.users のトリガー（security definer）で作っている場合、トリガーは影響を受けない。
revoke insert, update, delete on table public.profiles from anon, authenticated;
--    本人に書き換えさせたい安全な列（表示名など）がある場合だけ、列を指定して許す（例）
-- grant update (display_name) on table public.profiles to authenticated;

-- 4. 既存の RLS ポリシーを人間が見直す（列の権限を取り上げても、ポリシーの中身は残る）
--    「本人なら update / insert できる」ポリシーがあれば、上の revoke で効かなくなっているはず。
--    見直し用:
-- select policyname, cmd, roles, qual, with_check from pg_policies where schemaname = 'public' and tablename = 'profiles';
-- select grantee, privilege_type from information_schema.role_table_grants where table_schema = 'public' and table_name = 'profiles';
