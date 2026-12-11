update public.extension_remote_config
set payload = jsonb_set(
  payload,
  '{providers,modelscope,models}',
  (payload #> '{providers,modelscope,models}') || '["Qwen/Qwen4-35B-A3B"]'::jsonb,
  false
)
where config_key = 'production'
  and jsonb_typeof(payload #> '{providers,modelscope,models}') = 'array'
  and not ((payload #> '{providers,modelscope,models}') ? 'Qwen/Qwen4-35B-A3B');
