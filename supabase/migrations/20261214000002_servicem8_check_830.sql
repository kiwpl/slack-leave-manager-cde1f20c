-- The ServiceM8 check moves from 9:00 AM to 8:30 AM Toronto (Phil, 2026-12-14).
-- Safe to run more than once.
--
-- Every 15 minutes from 12:00 to 15:45 UTC, Monday to Friday: 8:30 AM Toronto
-- is 12:30 UTC in summer and 13:30 UTC in winter. The function still runs the
-- check once a day, at or after 8:30 AM Toronto, only when an admin has turned
-- it on, and never on a stat holiday.
DO $$
BEGIN
  PERFORM cron.unschedule('servicem8-check');
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;

SELECT cron.schedule(
  'servicem8-check',
  '*/15 12-15 * * 1-5',
  $$
  SELECT net.http_post(
    url := 'https://siuseznwkuehyfvnsija.supabase.co/functions/v1/servicem8-check',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{}'::jsonb
  ) AS request_id;
  $$
);
