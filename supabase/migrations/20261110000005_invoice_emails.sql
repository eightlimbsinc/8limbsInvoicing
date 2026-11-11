-- A record of every invoice email sent from the app (by the send-invoice
-- Edge Function), so the invoice page can show when and to whom it went.

create table public.invoice_emails (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default public.current_workspace() references auth.users (id) on delete cascade,
  invoice_id uuid not null references public.invoices (id) on delete cascade,
  sent_to text not null,
  cc text not null default '',
  subject text not null,
  sent_by_email text not null default '',
  provider_id text not null default '',
  created_at timestamptz not null default now()
);
create index invoice_emails_invoice_idx on public.invoice_emails (invoice_id, created_at desc);

-- Everyone in the workspace can see the history; only the function (service
-- role) writes to it.
alter table public.invoice_emails enable row level security;
create policy "workspace reads invoice emails" on public.invoice_emails for select to authenticated
  using (user_id = public.current_workspace());
