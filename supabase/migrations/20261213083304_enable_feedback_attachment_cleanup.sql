do $$
begin
  if not exists (select 1 from vault.secrets where name = 'feedback_cleanup_secret') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'feedback_cleanup_secret');
  end if;
  if not exists (select 1 from vault.secrets where name = 'feedback_cleanup_url') then
    perform vault.create_secret(
      'https://qdksdauixnbgrgkilgac.supabase.co/functions/v1/feedback-thread',
      'feedback_cleanup_url'
    );
  end if;
end;
$$;

create function public.authorize_feedback_cleanup(p_secret text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from vault.decrypted_secrets
    where name = 'feedback_cleanup_secret' and decrypted_secret = p_secret
  );
$$;

revoke all on function public.authorize_feedback_cleanup(text) from public, anon, authenticated;
grant execute on function public.authorize_feedback_cleanup(text) to service_role;
