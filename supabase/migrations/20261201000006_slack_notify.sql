-- Send new invoices to a Slack DM as a PDF.
--
-- When an invoice is created, a trigger calls the notify-slack Edge Function
-- (through pg_net, so the insert never waits on Slack or fails because of it).
-- Settings choose who gets the DM and which invoices: every new invoice
-- (default, whether created in the app or by a recurring schedule), recurring
-- only, or none.
--
-- The trigger needs two Vault secrets (see the README, "Slack notifications"):
--   project_url            https://<project-ref>.supabase.co
--   invoice_notify_secret  any long random string; also set as NOTIFY_SECRET
--                          in the function's secrets
-- Until both exist it does nothing.

alter table public.settings
  add column slack_notify text not null default 'all' check (slack_notify in ('off', 'recurring', 'all')),
  add column slack_dm_email text not null default '';

create extension if not exists pg_net;

create function public.notify_invoice_created() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  s public.settings;
  url text;
  secret text;
begin
  select * into s from public.settings where user_id = new.user_id;
  if s is null or s.slack_dm_email = '' or s.slack_notify = 'off'
     or (s.slack_notify = 'recurring' and new.recurring_id is null)
     or new.status = 'void'
     -- Imported history and catch-up runs shouldn't flood the DM.
     or new.issue_date < current_date - 3 then
    return new;
  end if;

  select decrypted_secret into url from vault.decrypted_secrets where name = 'project_url';
  select decrypted_secret into secret from vault.decrypted_secrets where name = 'invoice_notify_secret';
  if url is null or secret is null then
    return new;
  end if;

  perform net.http_post(
    url := rtrim(url, '/') || '/functions/v1/notify-slack',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-notify-secret', secret),
    body := jsonb_build_object('invoice_id', new.id)
  );
  return new;
exception when others then
  -- A notification problem must never stop an invoice from being created.
  raise warning 'notify_invoice_created: %', sqlerrm;
  return new;
end $$;

create trigger invoices_notify_slack
  after insert on public.invoices
  for each row execute function public.notify_invoice_created();
