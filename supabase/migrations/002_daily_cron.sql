-- Runs the Slice Club emails once a day at 11:00 UTC (11am GMT / noon BST).
-- Before running: replace YOUR-PROJECT-REF and PASTE-THE-SAME-CRON-SECRET-YOU-SET-ON-THE-FUNCTION.

create extension if not exists pg_cron;
create extension if not exists pg_net;

select vault.create_secret('PASTE-THE-SAME-CRON-SECRET-YOU-SET-ON-THE-FUNCTION', 'pl_cron_secret');

select cron.schedule(
  'pl-slice-club-daily',
  '0 11 * * *',
  $$
  select net.http_post(
    url     := 'https://YOUR-PROJECT-REF.supabase.co/functions/v1/slice-club/daily',
    headers := jsonb_build_object(
                 'Content-Type', 'application/json',
                 'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'pl_cron_secret')
               ),
    body    := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
  $$
);
