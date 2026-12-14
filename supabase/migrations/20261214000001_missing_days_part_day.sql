-- Round 12 (approved): part of the day, and missing days from the ServiceM8 check.
-- Safe to run more than once.

-- ── 1. Part of the day on a vacation or sick request ────────────────
-- A part-of-the-day request is one day with a From and To time. Hours are
-- worked out here from the times (lunch 12:00-13:00 does not count), using the
-- same function flexible time uses, so the app can't store a wrong number.
ALTER TABLE public.time_off_requests
  ADD COLUMN IF NOT EXISTS start_time time,
  ADD COLUMN IF NOT EXISTS end_time time,
  ADD COLUMN IF NOT EXISTS hours numeric(5,2);

CREATE OR REPLACE FUNCTION public.set_part_day_hours()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.start_time IS NOT NULL AND NEW.end_time IS NOT NULL THEN
    NEW.hours := public.calculate_working_hours(NEW.start_time, NEW.end_time);
  ELSE
    NEW.start_time := NULL;
    NEW.end_time := NULL;
    NEW.hours := NULL;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS time_off_requests_part_day_hours ON public.time_off_requests;
CREATE TRIGGER time_off_requests_part_day_hours
  BEFORE INSERT OR UPDATE ON public.time_off_requests
  FOR EACH ROW EXECUTE FUNCTION public.set_part_day_hours();

ALTER TABLE public.time_off_requests DROP CONSTRAINT IF EXISTS time_off_requests_part_day;
ALTER TABLE public.time_off_requests ADD CONSTRAINT time_off_requests_part_day CHECK (
  start_time IS NULL
  OR (hours > 0 AND start_date IS NOT NULL AND start_date = end_date)
);

-- ── 2. Team limits leave out part-of-the-day vacation ───────────────
-- Same as 20261111000002_team_limits.sql, plus "AND r.start_time IS NULL".
CREATE OR REPLACE FUNCTION public.people_off_per_day(_start date, _end date)
RETURNS TABLE (day date, people integer)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT d::date AS day,
         count(DISTINCT r.employee_id)::int AS people
  FROM generate_series(_start, _end, interval '1 day') AS d
  LEFT JOIN public.time_off_requests r
    ON r.request_type = 'vacation'
   AND r.status IN ('approved', 'pending_approval', 'cancel_requested')
   AND r.start_date <= d::date
   AND r.end_date >= d::date
   AND r.start_time IS NULL
   AND r.employee_id <> auth.uid()
  WHERE extract(isodow FROM d) < 6
    AND _end >= _start
    AND _end - _start <= 400
  GROUP BY d
  ORDER BY d;
$$;

REVOKE ALL ON FUNCTION public.people_off_per_day(date, date) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.people_off_per_day(date, date) TO authenticated;

-- ── 3. Missing days (ServiceM8 check) ───────────────────────────────
-- One row per person per working day with no clock-on in ServiceM8 and
-- nothing logged. Only the servicem8-check edge function writes here.
--   status: open   = waiting for the person
--           claim  = the person says they were at work, waiting for a manager
--           worked = a manager confirmed they were at work (done)
--           off    = a manager said they were off, waiting for the person
--           logged = a sick day or vacation now covers the day (done)
--   person_messages / manager_messages: the Slack messages to update when it
--   is answered, as [{"channel": "...", "ts": "...", ...}].
--   decided_by_name: the manager who answered "I was at work" (shown to the
--   person, who can not read other profiles).
CREATE TABLE IF NOT EXISTS public.missing_days (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  day date NOT NULL,
  status text NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'claim', 'worked', 'off', 'logged')),
  reminders integer NOT NULL DEFAULT 0,
  last_reminded_on date,
  person_messages jsonb NOT NULL DEFAULT '[]'::jsonb,
  manager_messages jsonb NOT NULL DEFAULT '[]'::jsonb,
  claimed_at timestamptz,
  decided_by_user_id uuid,
  decided_by_name text,
  decided_at timestamptz,
  logged_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT missing_days_one_per_day UNIQUE (employee_id, day)
);

DROP TRIGGER IF EXISTS missing_days_updated_at ON public.missing_days;
CREATE TRIGGER missing_days_updated_at
  BEFORE UPDATE ON public.missing_days
  FOR EACH ROW EXECUTE PROCEDURE public.update_updated_at();

ALTER TABLE public.missing_days ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Staff can view own missing days" ON public.missing_days;
CREATE POLICY "Staff can view own missing days"
  ON public.missing_days FOR SELECT
  TO authenticated
  USING (employee_id = auth.uid());

DROP POLICY IF EXISTS "Managers can view all missing days" ON public.missing_days;
CREATE POLICY "Managers can view all missing days"
  ON public.missing_days FOR SELECT
  TO authenticated
  USING (public.has_any_role(auth.uid(), ARRAY['manager'::app_role, 'office_manager'::app_role, 'admin'::app_role, 'superadmin'::app_role]));

-- ── 4. The 9:00 AM check ────────────────────────────────────────────
-- Every 15 minutes from 13:00 to 15:45 UTC, Monday to Friday: 9:00 AM Toronto
-- is 13:00 UTC in summer and 14:00 UTC in winter. The function runs the check
-- once a day, at or after 9:00 AM Toronto, only when an admin has turned it on,
-- and never on a stat holiday. Like post-out-today, the function is deployed
-- with verify_jwt = false (Lovable Cloud default), so no key is needed here.
CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;

DO $$
BEGIN
  PERFORM cron.unschedule('servicem8-check');
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;

SELECT cron.schedule(
  'servicem8-check',
  '*/15 13-15 * * 1-5',
  $$
  SELECT net.http_post(
    url := 'https://siuseznwkuehyfvnsija.supabase.co/functions/v1/servicem8-check',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{}'::jsonb
  ) AS request_id;
  $$
);
