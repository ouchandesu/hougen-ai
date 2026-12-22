-- 有料 API（Anthropic）の 1 日の回数上限（api/_limits.js の bumpQuota が呼ぶ）
-- Supabase の SQL Editor で人間が適用する。何度流しても同じ結果になるように書いてある。
-- 適用前は api/_limits.js が「上限を確かめずに通す」（Vercel のログに [quota] が出る）。

-- 回数の台帳。key は 'user:<利用者 id>' / 'code:<コードのラベル>:<IP>' / 'fail:<IP>'、day は日本時間の日付
create table if not exists public.api_quota (
  key        text        not null,
  day        date        not null,
  count      integer     not null default 0,
  updated_at timestamptz not null default now(),
  primary key (key, day)
);

-- ブラウザ（anon / authenticated）からは読み書きさせない。RLS を有効にしてポリシーは作らない
alter table public.api_quota enable row level security;
revoke all on table public.api_quota from public, anon, authenticated;

-- key の今日の回数を p_amount だけ増やし、増やした後の回数が p_limit 以内なら true を返す。
-- p_amount = 0 は数えずに確かめるだけ（アクセスコードの照合前に失敗回数を見るのに使う）。
-- insert ... on conflict で 1 文にしているので、同時に呼ばれても数え漏れない。
create or replace function public.bump_api_quota(p_key text, p_limit integer, p_amount integer default 1)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_day   date := (now() at time zone 'Asia/Tokyo')::date;
  v_count integer;
begin
  if p_key is null or length(p_key) = 0 or length(p_key) > 300 then
    raise exception 'invalid key';
  end if;
  if p_limit is null or p_amount is null or p_amount < 0 then
    raise exception 'invalid limit or amount';
  end if;

  insert into public.api_quota as q (key, day, count)
  values (p_key, v_day, p_amount)
  on conflict (key, day)
  do update set count = q.count + excluded.count, updated_at = now()
  returning q.count into v_count;

  return v_count <= p_limit;
end;
$$;

-- 呼べるのはサーバー（service_role）だけ。Supabase は新しい関数を anon / authenticated にも実行させるので明示的に外す
revoke execute on function public.bump_api_quota(text, integer, integer) from public, anon, authenticated;
grant  execute on function public.bump_api_quota(text, integer, integer) to service_role;

-- 古い行の掃除（任意。必要になったら手で流すか、pg_cron に登録する）
-- delete from public.api_quota where day < (now() at time zone 'Asia/Tokyo')::date - 90;

-- 漏れたアクセスコードの調べ方（例）：ラベルごと・IP ごとの今日の回数
-- select key, count from public.api_quota where day = (now() at time zone 'Asia/Tokyo')::date order by count desc;
