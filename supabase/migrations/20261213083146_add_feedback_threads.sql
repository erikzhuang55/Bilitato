create table public.feedback_messages (
  id uuid primary key default gen_random_uuid(),
  feedback_id uuid not null references public.feedback(id) on delete cascade,
  author text not null check (author in ('user', 'admin')),
  content text not null check (char_length(content) between 1 and 3000),
  reply_to uuid references public.feedback_messages(id) on delete set null,
  created_at timestamptz not null default now()
);
create index feedback_messages_timeline_idx on public.feedback_messages(feedback_id, created_at, id);

create table public.feedback_attachments (
  id uuid primary key default gen_random_uuid(),
  feedback_id uuid not null references public.feedback(id) on delete restrict,
  message_id uuid references public.feedback_messages(id) on delete restrict,
  size_bytes integer not null check (size_bytes between 1 and 204800),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '30 days'),
  state text not null default 'pending' check (state in ('pending', 'ready', 'expired'))
);
create index feedback_attachments_feedback_idx on public.feedback_attachments(feedback_id);
create index feedback_attachments_cleanup_idx on public.feedback_attachments(state, expires_at);

alter table public.feedback_messages enable row level security;
alter table public.feedback_attachments enable row level security;
revoke all on public.feedback_messages, public.feedback_attachments from public, anon, authenticated;
grant select, insert, update, delete on public.feedback_messages, public.feedback_attachments to service_role;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('feedback-attachments', 'feedback-attachments', false, 204800, array['image/webp']);

insert into public.feedback_messages (feedback_id, author, content, created_at)
select id, 'admin', left(reply, 3000), updated_at
from public.feedback where nullif(btrim(reply), '') is not null;

create function public.record_feedback_admin_reply()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.reply is distinct from old.reply and nullif(btrim(new.reply), '') is not null then
    insert into public.feedback_messages (feedback_id, author, content, created_at)
    values (new.id, 'admin', left(new.reply, 3000), new.updated_at);
  end if;
  return new;
end;
$$;

revoke all on function public.record_feedback_admin_reply() from public, anon, authenticated;
create trigger feedback_record_admin_reply
after update of reply on public.feedback
for each row execute function public.record_feedback_admin_reply();

create function public.add_feedback_followup(p_feedback uuid, p_client text, p_message uuid, p_content text, p_reply_to uuid)
returns uuid language plpgsql set search_path = '' as $$
begin
  perform 1 from public.feedback where id = p_feedback and client_id = p_client for update;
  if not found then raise exception '反馈不存在'; end if;
  if exists(select 1 from public.feedback_messages where id = p_message and feedback_id = p_feedback and author = 'user') then
    return p_message;
  end if;
  if p_reply_to is not null and not exists (
    select 1 from public.feedback_messages where id = p_reply_to and feedback_id = p_feedback and author = 'admin'
  ) then raise exception '原回复不存在'; end if;
  if (select count(*) from public.feedback_messages
      where feedback_id = p_feedback and author = 'user' and created_at > now() - interval '1 day') >= 20
    then raise exception '今天的跟进次数已达上限'; end if;

  insert into public.feedback_messages (id, feedback_id, author, content, reply_to)
  values (p_message, p_feedback, 'user', p_content, p_reply_to);
  update public.feedback
  set status = case when status in ('need_more_info', 'fixed') then 'investigating' else status end,
      resolved_at = case when status = 'fixed' then null else resolved_at end,
      updated_at = now(), seen_at = now()
  where id = p_feedback;
  return p_message;
end;
$$;

create function public.reserve_feedback_images(p_feedback uuid, p_message uuid, p_sizes integer[])
returns setof public.feedback_attachments language plpgsql set search_path = '' as $$
declare
  image_count integer := coalesce(cardinality(p_sizes), 0);
begin
  if image_count < 1 or image_count > 3
    or exists (select 1 from unnest(p_sizes) as size where size is null or size not between 1 and 204800)
    then raise exception '每条消息最多 3 张图片，每张最多 200 KB'; end if;
  perform pg_advisory_xact_lock(81763431);
  if p_message is not null and not exists (
    select 1 from public.feedback_messages where id = p_message and feedback_id = p_feedback and author = 'user'
  ) then raise exception '跟进消息不存在'; end if;
  if (select count(*) from public.feedback_attachments where feedback_id = p_feedback and message_id is not distinct from p_message and state <> 'expired') + image_count > 3
    then raise exception '每条消息最多 3 张图片'; end if;
  if (select count(*) from public.feedback_attachments where feedback_id = p_feedback and state <> 'expired') + image_count > 10
    then raise exception '每条反馈最多保留 10 张图片'; end if;
  if (select coalesce(sum(size_bytes), 0) from public.feedback_attachments where state <> 'expired')
   + (select sum(size) from unnest(p_sizes) as size) > 25000000
    then raise exception '附件空间暂满，可以继续发送文字'; end if;
  return query insert into public.feedback_attachments (feedback_id, message_id, size_bytes)
    select p_feedback, p_message, size from unnest(p_sizes) as size returning *;
end;
$$;

revoke all on function public.add_feedback_followup(uuid, text, uuid, text, uuid) from public, anon, authenticated;
revoke all on function public.reserve_feedback_images(uuid, uuid, integer[]) from public, anon, authenticated;
grant execute on function public.add_feedback_followup(uuid, text, uuid, text, uuid) to service_role;
grant execute on function public.reserve_feedback_images(uuid, uuid, integer[]) to service_role;

select cron.schedule('feedback-attachments-cleanup', '17 2 * * *', $cleanup$
  select net.http_post(
    url := endpoint.decrypted_secret,
    body := '{"action":"cleanup"}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-feedback-cleanup-secret', token.decrypted_secret),
    timeout_milliseconds := 30000
  )
  from vault.decrypted_secrets endpoint cross join vault.decrypted_secrets token
  where endpoint.name = 'feedback_cleanup_url' and token.name = 'feedback_cleanup_secret';
$cleanup$);
