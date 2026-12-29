-- Dialysis Worldwide – Telegram secretary: every new email row wakes the "secretary" Edge Function.
-- Same server key as the mail-sync trigger. Only rows of collection 'emails' fire it. Re-runnable.
do $$ declare d text; begin
  drop trigger if exists run_secretary on public.records;
  select pg_get_triggerdef(t.oid) into d from pg_trigger t where t.tgname = 'run_mail_sync';
  if d is null then raise exception 'run_mail_sync trigger not found'; end if;
  d := replace(d, 'TRIGGER run_mail_sync', 'TRIGGER run_secretary');
  d := replace(d, 'ON public.mail_tick', 'ON public.records');
  d := replace(d, '/functions/v1/mail-sync', '/functions/v1/secretary');
  d := replace(d, 'FOR EACH ROW EXECUTE', 'FOR EACH ROW WHEN (new.collection = ''emails'') EXECUTE');
  if d not like '%ON public.records%' or d not like '%/functions/v1/secretary%' or d not like '%WHEN%' then raise exception 'unexpected trigger definition'; end if;
  execute d;
end $$;
select tgname from pg_trigger where tgname = 'run_secretary';
