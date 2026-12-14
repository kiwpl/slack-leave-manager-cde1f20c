# Round 12 spec: missing days and part of the day

Built from the approved mockup (mockups/round-12.html). UI wording is locked in DESIGN.md under 2026-12-14.

## Main flow

**Part of the day (Kelvin's problem 2)**
1. New Request, one day only: tick "Part of the day", pick From and To (15-minute steps).
2. Hours = To minus From, without the 12:00–13:00 lunch break, rounded to 2 decimals.
3. Vacation goes to managers to approve (no 30-day special approval). Sick is approved right away.
4. Shown in hours on My Requests, Request Details, Manager View, Slack and the export's "Hours off" column.

**I'm off today (problem 1, part 1)**
1. Time Off page > I'm off today. Pick Sick Day or Vacation, and Full day, Morning, Afternoon or Part of the day.
2. Send saves a request for today exactly like New Request. Sick: approved, managers get the sick day message. Vacation: goes to managers with Approve and Reject (special approval unless part of the day).

**ServiceM8 check (problem 1, part 2)**
1. pg_cron calls the `servicem8-check` edge function every 15 minutes from 13:00 to 15:45 UTC on weekdays. It runs once a day, at or after 9:00 AM Toronto, on working days only, when an admin has turned the check on.
2. It reads ServiceM8 staff (staff.json) and matches active app users by email. It reads CLOCK_ON events (stafftimeevent.json) for the last working day before today.
3. A checked person with no clock-on that day and no approved, pending or cancel-requested vacation or sick request covering it gets a missing day.
4. Every run, each unanswered missing day gets a Slack alert (first time) or reminder (after that). A day that is now covered by a request is marked logged and its Slack messages updated.
5. Answers (Slack buttons or the Time Off page card):
   - Sick day: a sick day request is recorded for that day (same as a normal sick day, so managers get the existing sick day message).
   - Vacation: opens New Request in the app with the day filled in. Submitting it takes the day off the list.
   - I was at work: every manager and admin gets a confirm message. Yes = worked (done). No = the person is asked to log it, and keeps getting reminders.

## UI states
- Time Off missing-day card: open, said at work (waiting), manager said off, vacation form open, thank-you (once).
- Manager View Missing days card: check off, none, list with count.
- Admin ServiceM8 card: loading, lists, error (e.g. no API key).
- I'm off today: errors for times, reason, already logged today, policy.

## Data
- `time_off_requests`: new `start_time`, `end_time` (time) and `hours` (numeric). Set only on a part-of-the-day request.
- New table `missing_days`: one row per person per day. `status` open / claim / worked / off / logged, `reminders`, Slack message references for the person and for managers.
- `app_settings`: `servicem8_check_enabled`, `servicem8_last_run`, `app_url` (saved when an admin turns the check on, for the Slack Vacation link).
- `people_off_per_day` (team limits) no longer counts part-of-the-day vacation.
- Secret `SERVICEM8_API_KEY` (read only key from ServiceM8 > Settings > API Keys).

## Edge cases
- ServiceM8 unreachable or key missing: nothing is flagged; the run tries again 15 minutes later.
- Nobody at all clocked on that day (office closed): nothing is flagged.
- Someone not in ServiceM8, or with a different email there: not checked.
- A person without a Slack ID still gets the missing day in the app; reminders stay at 0.
- Pressing an old alert's button after the day was answered just shows how it was answered.
- Editing a part-of-the-day request so it is no longer one plain day clears its times.
- Not covered by this round: Google Calendar events and the weekly "Off this week" message show a part-of-the-day request like a full day.
