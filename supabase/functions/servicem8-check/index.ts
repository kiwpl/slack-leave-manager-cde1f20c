// v5 – regular days off: someone who is always off on a weekday (say every
//      Friday) isn't asked about it. Days already flagged come off the list at
//      the next check.
// v4 – sick days in a row join (mockup round 13, approved): Sick day on a missing
//      day right next to a full sick day already logged stretches that sick day
//      instead of making a new one. Its Slack messages are deleted and sent again
//      with the whole range, and its calendar event is replaced. Taps for one
//      person are handled one at a time, so taps that arrive together still join.
// v3 – Slack buttons work: a press passed on by slack-approval-handler is
//      accepted when the x-time-off-key header holds the service key. The
//      Authorization header reaches this function changed, so every press was
//      refused before (403) and nothing was saved.
// v2 – the check runs at 8:30 AM Toronto instead of 9:00 AM.
// v1 – the ServiceM8 clock-on check (mockup round 12, approved).
//
// Every working morning at 8:30 AM Toronto it reads the clock-ons of the last
// working day from ServiceM8 (read only). A checked person with no clock-on that
// day and nothing logged in Time Off Manager gets a "missing day". They get a
// Slack alert, then a reminder every working morning until they answer. Managers
// get no list: missing days show on the Manager View in the app, and managers
// only get a Slack message when someone says they were at work.
//
// Called five ways (body.action):
//   (none) / "run"  pg_cron every 15 minutes on weekday mornings. Runs once a
//                   day, at or after 8:30 AM, on working days, when an admin has
//                   turned the check on (app_settings.servicem8_check_enabled).
//   "people"        Admin Settings (admin sign-in): who is checked and who isn't
//                   found in ServiceM8. Also tries the clock-on query, so a
//                   problem with the key shows up before the check is turned on.
//   "answer"        Time Off page (the person's sign-in): { id, answer: "sick" | "work" }.
//   "sync_mine"     Time Off page (the person's sign-in) after a request is sent:
//                   any of their missing days it covers come off the list.
//   "slack"         slack-approval-handler (service key in the x-time-off-key
//                   header) when a button in one of
//                   these Slack messages is pressed.
//
// Secrets: SERVICEM8_API_KEY (a ServiceM8 API key with read access), plus the
// usual SLACK_BOT_TOKEN, SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.
//
// Settings in app_settings:
//   servicem8_check_enabled  "true" | "false" (off until an admin turns it on)
//   servicem8_last_run       "YYYY-MM-DD" (written here: today is done)
//   app_url                  the app's address, for the Slack Vacation button
//                            (saved by Admin Settings when the check is turned on)
//   regular_days_off         {"<profile id>": ["Friday"]}: weekdays a person is
//                            always off (set with SQL; no row = nobody)
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const TZ = "America/Toronto";
const M8_BASE = "https://api.servicem8.com/api_1.0";
// Who gets the "says they were at work" message (same as the other manager messages).
const MANAGER_ROLES = ["manager", "admin", "superadmin"];
// Who may answer it (same as the Approve/Reject buttons).
const DECIDER_ROLES = ["manager", "office_manager", "admin", "superadmin"];
// A request with one of these statuses covers the day.
const ACTIVE = ["approved", "pending_approval", "cancel_requested"];
// Still missing (shown in the app).
const MISSING = ["open", "claim", "off"];
// Waiting for the person (gets reminders).
const WAITING = ["open", "off"];

const EVERY_MORNING = "You'll get this every working morning until you answer.";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

class Problem extends Error {}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, serviceKey);

  try {
    const body = await req.json().catch(() => ({}));
    const action = body?.action || "run";
    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const ctx = await context(supabase);

    if (action === "run") return json(await dailyRun(ctx));

    if (action === "slack") {
      // Only slack-approval-handler may pass on a button press. It sends the
      // service key in x-time-off-key, because the Authorization header
      // arrives changed.
      const internalKey = req.headers.get("x-time-off-key") || "";
      const allowed = (!!internalKey && internalKey === serviceKey) || (!!token && token === serviceKey);
      if (!allowed) return json({ ok: false, error: "Not allowed." }, 403);
      return json(await slackAction(ctx, body));
    }

    // The rest need the person to be signed in.
    const { data: userData } = await supabase.auth.getUser(token);
    const userId = userData?.user?.id;
    if (!userId) return json({ ok: false, error: "Please sign in again." }, 401);

    if (action === "people") {
      if (!(await hasRole(supabase, userId, ["admin", "superadmin"]))) {
        return json({ ok: false, error: "Only admins can see this." }, 403);
      }
      return json(await people(ctx));
    }
    if (action === "answer") {
      const { data: row } = await supabase.from("missing_days").select("*").eq("id", body.id).maybeSingle();
      if (!row || row.employee_id !== userId) return json({ ok: false, error: "That missing day wasn't found." }, 404);
      if (body.answer === "sick") return json(await answerSick(ctx, row, "app"));
      if (body.answer === "work") return json(await answerWork(ctx, row));
      return json({ ok: false, error: "Unknown answer." }, 400);
    }
    if (action === "sync_mine") return json(await syncLogged(ctx, userId));

    return json({ ok: false, error: "Unknown action." }, 400);
  } catch (error) {
    console.error("[servicem8-check] Failed:", error);
    const message = error instanceof Problem ? error.message : error instanceof Error ? error.message : "Unknown error";
    return json({ ok: false, error: message }, error instanceof Problem ? 200 : 500);
  }
});

// ── Settings and shared context ─────────────────────────────────────

interface Ctx {
  supabase: any;
  settings: Map<string, string>;
  testMode: boolean;
  appUrl: string;
  now: TorontoNow;
}

async function context(supabase: any): Promise<Ctx> {
  const { data } = await supabase.from("app_settings").select("key, value");
  const settings = new Map<string, string>((data ?? []).map((r: any) => [r.key, r.value]));
  return {
    supabase,
    settings,
    testMode: settings.get("slack_test_mode") === "true",
    appUrl: (settings.get("app_url") || "").replace(/\/+$/, ""),
    now: torontoNow(),
  };
}

async function hasRole(supabase: any, userId: string, roles: string[]): Promise<boolean> {
  const { data } = await supabase.from("user_roles").select("role").eq("user_id", userId).in("role", roles);
  return !!data && data.length > 0;
}

// ── ServiceM8 (read only) ───────────────────────────────────────────

/** All records of a ServiceM8 list, page by page (x-next-cursor). */
async function m8List(path: string, filter: string): Promise<any[]> {
  const key = Deno.env.get("SERVICEM8_API_KEY");
  if (!key) throw new Problem("The ServiceM8 API key isn't set yet. Add SERVICEM8_API_KEY to the edge function secrets.");
  const out: any[] = [];
  let cursor = "-1";
  for (let page = 0; page < 50; page++) {
    const url = new URL(`${M8_BASE}/${path}`);
    url.searchParams.set("$filter", filter);
    url.searchParams.set("cursor", cursor);
    const res = await fetch(url, { headers: { "X-Api-Key": key, Accept: "application/json" } });
    if (res.status === 401 || res.status === 403) throw new Problem("ServiceM8 didn't accept the API key.");
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).slice(0, 200);
      throw new Problem(`ServiceM8 answered ${res.status}${text ? `: ${text}` : ""}.`);
    }
    const rows = await res.json();
    if (Array.isArray(rows)) out.push(...rows);
    const next = res.headers.get("x-next-cursor");
    if (!next || next === cursor) break;
    cursor = next;
  }
  return out;
}

interface Person {
  id: string;
  name: string;
  email: string;
  slack_user_id: string | null;
  m8: string[]; // ServiceM8 staff uuids with the same email
}

/** Active app users, split into those whose email is also an active ServiceM8 staff member and the rest. */
async function matchPeople(supabase: any): Promise<{ checked: Person[]; notFound: Person[] }> {
  const staff = await m8List("staff.json", "active eq 1");
  const byEmail = new Map<string, string[]>();
  for (const s of staff) {
    if (Number(s.active) === 0 || !s.email || !s.uuid) continue;
    const email = String(s.email).trim().toLowerCase();
    byEmail.set(email, [...(byEmail.get(email) ?? []), s.uuid]);
  }
  const { data: profiles } = await supabase
    .from("profiles")
    .select("id, full_name, email, slack_user_id")
    .eq("status", "active");
  const checked: Person[] = [];
  const notFound: Person[] = [];
  for (const p of profiles ?? []) {
    const email = String(p.email || "").trim().toLowerCase();
    const person = { id: p.id, name: p.full_name || p.email || "Someone", email, slack_user_id: p.slack_user_id, m8: byEmail.get(email) ?? [] };
    (person.m8.length ? checked : notFound).push(person);
  }
  const byName = (a: Person, b: Person) => a.name.localeCompare(b.name);
  return { checked: checked.sort(byName), notFound: notFound.sort(byName) };
}

/**
 * ServiceM8 staff uuids that clocked on during `day`. Timestamps are in the
 * ServiceM8 account's time zone as "YYYY-MM-DD HH:MM:SS", so the day is
 * compared as text. The filter asks for a little more than the day (gt/lt are
 * the only range operators) and the exact day is picked here.
 */
async function clockedOn(day: string): Promise<Set<string>> {
  const filter = `event_name eq 'CLOCK_ON' and timestamp gt '${addDaysIso(day, -1)}' and timestamp lt '${addDaysIso(day, 1)}'`;
  const events = await m8List("stafftimeevent.json", filter);
  const out = new Set<string>();
  for (const e of events) {
    if (Number(e.active) === 0 || e.event_name !== "CLOCK_ON") continue;
    if (String(e.timestamp || "").slice(0, 10) === day && e.staff_uuid) out.add(e.staff_uuid);
  }
  return out;
}

// ── Admin Settings: who is checked ──────────────────────────────────

async function people(ctx: Ctx) {
  const { checked, notFound } = await matchPeople(ctx.supabase);
  // Try the clock-on query too, so a problem shows up before the check is turned on.
  await clockedOn(lastWorkingDayBefore(ctx.now.date));
  return { ok: true, checked: checked.map((p) => p.name), notFound: notFound.map((p) => p.name) };
}

// ── The daily check ─────────────────────────────────────────────────

async function dailyRun(ctx: Ctx) {
  const { supabase, settings, now } = ctx;
  if (settings.get("servicem8_check_enabled") !== "true") return { ok: true, skipped: "turned off" };
  if (!isWorkingDay(now.date)) return { ok: true, skipped: "not a working day" };
  if (now.time < "08:30") return { ok: true, skipped: "too early" };
  if (settings.get("servicem8_last_run") === now.date) return { ok: true, skipped: "already done today" };

  const day = lastWorkingDayBefore(now.date);
  const { checked } = await matchPeople(supabase);
  const onClock = await clockedOn(day);

  // Nobody at all clocked on: the office was closed, or ServiceM8 sent nothing.
  // Flagging everyone would be wrong, so nothing new is flagged.
  let found = 0;
  if (onClock.size === 0) {
    console.warn(`[servicem8-check] No clock-ons at all on ${day}; nothing flagged.`);
  } else {
    const noClockOn = checked.filter((p) => !p.m8.some((u) => onClock.has(u)) && !isRegularDayOff(ctx, p.id, day));
    if (noClockOn.length) {
      const reqs = await coveringRequests(supabase, noClockOn.map((p) => p.id), day, day);
      const rows = noClockOn
        .filter((p) => !coverFor(reqs, p.id, day))
        .map((p) => ({ employee_id: p.id, day }));
      if (rows.length) {
        const { error } = await supabase
          .from("missing_days")
          .upsert(rows, { onConflict: "employee_id,day", ignoreDuplicates: true });
        if (error) throw new Error(`Could not save missing days: ${error.message}`);
        found = rows.length;
      }
    }
  }

  const { reminded, logged } = await remindAll(ctx);

  await supabase
    .from("app_settings")
    .upsert([{ key: "servicem8_last_run", value: now.date, updated_at: new Date().toISOString() }], { onConflict: "key" });

  return { ok: true, day, found, reminded, logged, testMode: ctx.testMode };
}

/** Everyone still missing a day: off the list if it is logged now, otherwise a Slack alert or reminder. */
async function remindAll(ctx: Ctx): Promise<{ reminded: number; logged: number }> {
  const { supabase, now } = ctx;
  const { data: rows } = await supabase.from("missing_days").select("*").in("status", MISSING).order("day");
  if (!rows || rows.length === 0) return { reminded: 0, logged: 0 };

  const ids = [...new Set(rows.map((r: any) => r.employee_id))] as string[];
  const days = rows.map((r: any) => r.day).sort();
  const reqs = await coveringRequests(supabase, ids, days[0], days[days.length - 1]);
  const names = await profilesById(supabase, ids);

  let reminded = 0;
  let logged = 0;
  for (const row of rows) {
    const cover = coverFor(reqs, row.employee_id, row.day);
    if (cover) {
      await markLogged(ctx, row, names.get(row.employee_id), loggedLine(cover));
      logged++;
      continue;
    }
    // Flagged before their regular day off was saved: nothing to answer. If they
    // said they were at work, a manager still confirms it.
    if (WAITING.includes(row.status) && isRegularDayOff(ctx, row.employee_id, row.day)) {
      await markLogged(ctx, row, names.get(row.employee_id), "📅 Regular day off. Nothing to log.");
      logged++;
      continue;
    }
    if (!WAITING.includes(row.status) || row.last_reminded_on === now.date) continue;
    const person = names.get(row.employee_id);
    if (!person?.slack_user_id || !person.active) continue;

    const first = row.reminders === 0 && row.status === "open";
    const kind = first ? "alert" : "reminder";
    const posted = await postPersonMessage(ctx, person.slack_user_id, row, kind, "");
    const update: Record<string, unknown> = { reminders: row.reminders + 1, last_reminded_on: now.date };
    if (posted) update.person_messages = [...(row.person_messages ?? []), posted];
    await supabase.from("missing_days").update(update).eq("id", row.id);
    reminded++;
  }
  return { reminded, logged };
}

/** Is `day` a weekday this person is always off (app_settings.regular_days_off)? */
function isRegularDayOff(ctx: Ctx, employeeId: string, day: string): boolean {
  try {
    const daysOff = JSON.parse(ctx.settings.get("regular_days_off") || "{}")[employeeId];
    return Array.isArray(daysOff) && daysOff.includes(longDay(day).split(",")[0]);
  } catch {
    console.error("[servicem8-check] app_settings.regular_days_off isn't valid JSON, so it was ignored.");
    return false;
  }
}

// ── Covered by a request? ───────────────────────────────────────────

async function coveringRequests(supabase: any, employeeIds: string[], from: string, to: string): Promise<any[]> {
  if (employeeIds.length === 0) return [];
  const { data, error } = await supabase
    .from("time_off_requests")
    .select("id, employee_id, request_type, status, start_date, end_date, sick_date")
    .in("employee_id", employeeIds)
    .in("status", ACTIVE)
    .or(`and(start_date.lte.${to},end_date.gte.${from}),and(sick_date.gte.${from},sick_date.lte.${to})`);
  if (error) throw new Error(`Could not read requests: ${error.message}`);
  return data ?? [];
}

function coverFor(reqs: any[], employeeId: string, day: string): any | undefined {
  return reqs.find((r) => {
    if (r.employee_id !== employeeId) return false;
    const start = r.start_date || r.sick_date;
    const end = r.end_date || start;
    return !!start && start <= day && end >= day;
  });
}

function loggedLine(cover: any): string {
  return cover.request_type === "vacation" && cover.status === "pending_approval"
    ? "🏖️ Vacation request sent · waiting for approval"
    : "✅ Logged in Time Off Manager";
}

/** The person's missing days that a request now covers come off the list. */
async function syncLogged(ctx: Ctx, userId: string) {
  const { supabase } = ctx;
  const { data: rows } = await supabase.from("missing_days").select("*").eq("employee_id", userId).in("status", MISSING);
  if (!rows || rows.length === 0) return { ok: true, logged: [] };
  const days = rows.map((r: any) => r.day).sort();
  const reqs = await coveringRequests(supabase, [userId], days[0], days[days.length - 1]);
  const names = await profilesById(supabase, [userId]);
  const done: string[] = [];
  for (const row of rows) {
    const cover = coverFor(reqs, userId, row.day);
    if (!cover) continue;
    await markLogged(ctx, row, names.get(userId), loggedLine(cover));
    done.push(row.day);
  }
  return { ok: true, logged: done };
}

async function markLogged(ctx: Ctx, row: any, person: any, line: string, clicked?: SlackRef) {
  await ctx.supabase
    .from("missing_days")
    .update({ status: "logged", logged_at: new Date().toISOString() })
    .eq("id", row.id);
  await updatePersonMessages(ctx, row, line, clicked);
  // Managers' Yes/No buttons are still live only while a manager hasn't answered.
  if (row.status === "claim") {
    await updateManagerMessages(ctx, row, person?.name || "Someone", () => "✅ Logged in Time Off Manager");
  }
}

// ── The person's answers ────────────────────────────────────────────

/**
 * "Sick day": records a sick day for that day, like one sent from the app. A
 * day right next to a full sick day already logged stretches that sick day
 * instead (round 13).
 */
async function answerSick(ctx: Ctx, row: any, via: "app" | "slack", clicked?: SlackRef) {
  const { supabase } = ctx;
  const names = await profilesById(supabase, [row.employee_id]);
  const person = names.get(row.employee_id);

  if (!MISSING.includes(row.status)) {
    await updatePersonMessages(ctx, row, answeredLine(row), clicked);
    return { ok: false, error: "This day is already answered." };
  }

  // Taps on several days in a row arrive together. One at a time, so each one
  // sees the sick day the one before it saved.
  return await oneAtATime(ctx, `sick_day_lock:${row.employee_id}`, async () => {
    // Read the day again: another tap may have answered it while this one waited.
    const { data: fresh } = await supabase.from("missing_days").select("*").eq("id", row.id).maybeSingle();
    if (!fresh || !MISSING.includes(fresh.status)) {
      if (fresh) await updatePersonMessages(ctx, fresh, answeredLine(fresh), clicked);
      return { ok: false, error: "This day is already answered." };
    }
    return await logSickDay(ctx, fresh, person, via, clicked);
  });
}

async function logSickDay(ctx: Ctx, row: any, person: any, via: "app" | "slack", clicked?: SlackRef) {
  const { supabase } = ctx;

  // Logged some other way in the meantime: nothing to add.
  const cover = coverFor(await coveringRequests(supabase, [row.employee_id], row.day, row.day), row.employee_id, row.day);
  if (cover) {
    await markLogged(ctx, row, person, loggedLine(cover), clicked);
    return { ok: true, already: true };
  }

  // Right next to a sick day already logged: that one stretches.
  const near = await sickDaysNextTo(supabase, row.employee_id, row.day);
  if (near.length) return await stretchSickDay(ctx, row, person, near, via, clicked);

  const nowIso = new Date().toISOString();
  const { data: created, error } = await supabase
    .from("time_off_requests")
    .insert({
      employee_id: row.employee_id,
      request_type: "sick",
      start_date: row.day,
      end_date: row.day,
      sick_date: row.day,
      note: null,
      status: "approved",
      day_portion: "full",
      start_day_portion: "full",
      end_day_portion: "full",
      approval_source: "system_auto_approved",
      approved_at: nowIso,
      requires_special_approval: false,
    })
    .select("id")
    .single();
  if (error || !created) throw new Error(`Could not record the sick day: ${error?.message ?? "no row"}`);

  const { error: auditError } = await supabase.from("audit_logs").insert({
    request_id: created.id,
    action_type: "sick_day_auto_approved",
    actor_type: "staff",
    actor_id: row.employee_id,
    details: { request_type: "sick", via },
  });
  if (auditError) console.error("[servicem8-check] Audit log insert failed:", auditError);

  // Same as a sick day sent from the app: the person is told, managers get the
  // sick day message, and the shared calendar gets the event.
  const { error: notifyError } = await supabase.functions.invoke("send-slack-notification", {
    body: { request_id: created.id, notification_type: "auto_approved_notification" },
  });
  if (notifyError) console.error("[servicem8-check] Sick day notification failed:", notifyError);
  const { error: calError } = await supabase.functions.invoke("sync-google-calendar", {
    body: { request_id: created.id, action: "create" },
  });
  if (calError) console.error("[servicem8-check] Calendar sync failed:", calError);

  await markLogged(ctx, row, person, `✅ Logged as a sick day · ${clockNow()}`, clicked);
  return { ok: true, request_id: created.id };
}

// ── Sick days in a row (round 13) ───────────────────────────────────

/**
 * The person's full-day sick days that end on the working day before `day` or
 * start on the working day after it, earliest first. Half days and part of the
 * day don't join.
 */
async function sickDaysNextTo(supabase: any, employeeId: string, day: string): Promise<any[]> {
  const before = lastWorkingDayBefore(day);
  const after = nextWorkingDayAfter(day);
  const { data, error } = await supabase
    .from("time_off_requests")
    .select("id, start_date, end_date, sick_date, note, day_portion, start_day_portion, end_day_portion, start_time")
    .eq("employee_id", employeeId)
    .eq("request_type", "sick")
    .eq("status", "approved")
    .or(`and(start_date.lte.${after},end_date.gte.${before}),and(sick_date.gte.${before},sick_date.lte.${after})`);
  if (error) throw new Error(`Could not read sick days: ${error.message}`);
  return (data ?? [])
    .filter((r: any) => {
      if (r.start_time || r.start_day_portion === "pm" || r.end_day_portion === "am") return false;
      if (r.day_portion && r.day_portion !== "full") return false;
      const start = r.start_date || r.sick_date;
      const end = r.end_date || start;
      return !!start && (end === before || start === after);
    })
    .sort((a: any, b: any) => String(a.start_date || a.sick_date).localeCompare(String(b.start_date || b.sick_date)));
}

/**
 * Stretches the sick day next to `row.day` to take it in. When the day fills
 * the gap between two sick days, the later one is folded into the earlier one.
 * The old Slack messages about them are deleted and sent again with the whole
 * range, and the calendar event is replaced, so one of each is left.
 */
async function stretchSickDay(ctx: Ctx, row: any, person: any, near: any[], via: "app" | "slack", clicked?: SlackRef) {
  const { supabase } = ctx;
  const keep = near[0];
  const folded = near.slice(1);
  const starts = [row.day, ...near.map((r) => r.start_date || r.sick_date)].sort();
  const ends = [row.day, ...near.map((r) => r.end_date || r.start_date || r.sick_date)].sort();
  const start = starts[0];
  const end = ends[ends.length - 1];

  // Slack: the person's "auto-approved" message and the managers' "New this
  // week" messages about these sick days go. New ones are sent below.
  await deleteSickDayMessages(ctx, near.map((r) => r.id));

  // Calendar: the old events go. The new one is made below.
  let calendarCleared = true;
  for (const r of near) {
    const { error } = await supabase.functions.invoke("sync-google-calendar", {
      body: { request_id: r.id, action: "delete" },
    });
    if (error) {
      console.error(`[servicem8-check] Calendar delete failed for ${r.id}:`, error);
      if (r.id === keep.id) calendarCleared = false;
    }
  }

  const { error: stretchError } = await supabase
    .from("time_off_requests")
    .update({ start_date: start, end_date: end, sick_date: start, note: keep.note || folded.find((r) => r.note)?.note || null })
    .eq("id", keep.id);
  if (stretchError) throw new Error(`Could not stretch the sick day: ${stretchError.message}`);

  // The sick day folded in: its history moves to the one kept, then it goes.
  for (const r of folded) {
    await supabase.from("audit_logs").update({ request_id: keep.id }).eq("request_id", r.id);
    const { error } = await supabase.from("time_off_requests").delete().eq("id", r.id);
    if (error) throw new Error(`Could not join the sick days: ${error.message}`);
  }

  const { error: auditError } = await supabase.from("audit_logs").insert({
    request_id: keep.id,
    action_type: "request_edited",
    actor_type: "staff",
    actor_id: row.employee_id,
    details: { request_type: "sick", via, change: `Sick day stretched to ${start} → ${end} (${row.day} added)` },
  });
  if (auditError) console.error("[servicem8-check] Audit log insert failed:", auditError);

  // Same as a new sick day: the person and managers are told, now with the
  // whole range, and the calendar gets one event.
  const { error: notifyError } = await supabase.functions.invoke("send-slack-notification", {
    body: { request_id: keep.id, notification_type: "auto_approved_notification" },
  });
  if (notifyError) console.error("[servicem8-check] Sick day notification failed:", notifyError);
  if (calendarCleared) {
    const { error: calError } = await supabase.functions.invoke("sync-google-calendar", {
      body: { request_id: keep.id, action: "create" },
    });
    if (calError) console.error("[servicem8-check] Calendar sync failed:", calError);
  } else {
    console.error(`[servicem8-check] The old calendar event of ${keep.id} is still there, so no second one was added.`);
  }

  await markLogged(ctx, row, person, `✅ Logged as a sick day · ${clockNow()}`, clicked);
  return { ok: true, request_id: keep.id, joined: true };
}

/** Deletes the "auto-approved" and "New this week" Slack messages sent about these sick days. */
async function deleteSickDayMessages(ctx: Ctx, requestIds: string[]) {
  const { data: tracked, error } = await ctx.supabase
    .from("slack_message_tracking")
    .select("id, slack_channel_or_dm_id, slack_message_ts")
    .in("request_id", requestIds)
    .eq("message_type", "auto_approved_notification");
  if (error) {
    console.error("[servicem8-check] Could not read the sick day messages:", error);
    return;
  }
  if (!tracked || tracked.length === 0) return;
  for (const m of tracked) {
    if (!m.slack_channel_or_dm_id || !m.slack_message_ts) continue;
    await slack(ctx, "chat.delete", { channel: m.slack_channel_or_dm_id, ts: m.slack_message_ts });
  }
  await ctx.supabase.from("slack_message_tracking").delete().in("id", tracked.map((m: any) => m.id));
}

/**
 * Runs `work` while holding a lock row in app_settings, so two taps for the
 * same person run one after the other. A lock left behind (the function
 * stopped half way) is taken over after two minutes.
 */
async function oneAtATime<T>(ctx: Ctx, key: string, work: () => Promise<T>): Promise<T> {
  const { supabase } = ctx;
  for (let attempt = 0; attempt < 90; attempt++) {
    const stamp = new Date().toISOString();
    const { error } = await supabase.from("app_settings").insert({ key, value: stamp, updated_at: stamp });
    if (!error) {
      try {
        return await work();
      } finally {
        await supabase.from("app_settings").delete().eq("key", key).eq("value", stamp);
      }
    }
    if (error.code !== "23505") throw new Error(`Could not start: ${error.message}`);
    const { data: held } = await supabase.from("app_settings").select("value").eq("key", key).maybeSingle();
    if (held && Date.now() - Date.parse(held.value) > 120_000) {
      await supabase.from("app_settings").delete().eq("key", key).eq("value", held.value);
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Problem("Another sick day of yours is still being saved. Try again in a minute.");
}

/** "I was at work": a manager confirms it in Slack. */
async function answerWork(ctx: Ctx, row: any, clicked?: SlackRef) {
  const { supabase } = ctx;
  if (row.status !== "open") {
    await updatePersonMessages(ctx, row, answeredLine(row), clicked);
    return {
      ok: false,
      error: row.status === "off" ? "A manager already said you were off that day. Log it as a sick day or vacation." : "This day is already answered.",
    };
  }
  const names = await profilesById(supabase, [row.employee_id]);
  const person = names.get(row.employee_id);
  const personName = person?.name || "Someone";

  const { error } = await supabase
    .from("missing_days")
    .update({ status: "claim", claimed_at: new Date().toISOString() })
    .eq("id", row.id)
    .eq("status", "open");
  if (error) throw new Error(`Could not save the answer: ${error.message}`);

  await updatePersonMessages(ctx, row, `👷 You said you were at work · ${clockNow()}. A manager will confirm it.`, clicked);

  // Every active manager and admin with a Slack ID, except the person.
  const { data: roleRows } = await supabase.from("user_roles").select("user_id").in("role", MANAGER_ROLES);
  const ids = [...new Set((roleRows ?? []).map((r: any) => r.user_id))].filter((id) => id !== row.employee_id);
  const sent: SlackRef[] = [];
  if (ids.length) {
    const { data: managers } = await supabase
      .from("profiles")
      .select("id, slack_user_id")
      .in("id", ids)
      .eq("status", "active");
    for (const m of managers ?? []) {
      if (!m.slack_user_id) continue;
      const res = await slack(ctx, "chat.postMessage", {
        channel: m.slack_user_id,
        text: `${personName} says they were at work on ${longDay(row.day)}. ServiceM8 has no clock-on that day. Were they at work?`,
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: managerText(personName, row.day) } },
          {
            type: "actions",
            block_id: `m8_confirm_${row.id}`,
            elements: [
              { type: "button", text: { type: "plain_text", text: "✅ Yes, they worked", emoji: true }, style: "primary", action_id: "m8_yes", value: row.id },
              { type: "button", text: { type: "plain_text", text: "❌ No, they were off", emoji: true }, style: "danger", action_id: "m8_no", value: row.id },
            ],
          },
        ],
      });
      if (res?.ok && res.ts) sent.push({ channel: res.channel || m.slack_user_id, ts: res.ts, slack_user_id: m.slack_user_id });
    }
  }
  if (sent.length) {
    await supabase.from("missing_days").update({ manager_messages: [...(row.manager_messages ?? []), ...sent] }).eq("id", row.id);
  }
  return { ok: true };
}

/** A manager's answer to "says they were at work". */
async function managerDecide(ctx: Ctx, row: any, worked: boolean, manager: any, clicked: SlackRef) {
  const { supabase } = ctx;
  const names = await profilesById(supabase, [row.employee_id]);
  const person = names.get(row.employee_id);
  const personName = person?.name || "Someone";

  if (row.employee_id === manager.id) {
    await slackNotice(ctx, clicked, managerText(personName, row.day), "⚠️ You can't confirm your own day. Another manager has to.");
    return { ok: false, error: "Own day." };
  }
  if (row.status !== "claim") {
    const line =
      row.status === "worked" ? "✅ Already confirmed as a work day."
      : row.status === "off" ? "❌ Already answered: they were off."
      : row.status === "logged" ? "✅ Logged in Time Off Manager"
      : "Already answered.";
    await slackNotice(ctx, clicked, managerText(personName, row.day), line);
    return { ok: false, error: "Already answered." };
  }

  const { data: changed, error } = await supabase
    .from("missing_days")
    .update({
      status: worked ? "worked" : "off",
      decided_by_user_id: manager.id,
      decided_by_name: manager.full_name || null,
      decided_at: new Date().toISOString(),
    })
    .eq("id", row.id)
    .eq("status", "claim")
    .select("id");
  if (error) throw new Error(`Could not save the answer: ${error.message}`);
  if (!changed || changed.length === 0) {
    await slackNotice(ctx, clicked, managerText(personName, row.day), "Already answered by another manager.");
    return { ok: false, error: "Already answered." };
  }

  const at = clockNow();
  const mgr = manager.full_name || "A manager";
  await updateManagerMessages(ctx, row, personName, (ref) => {
    const me = ref.ts === clicked.ts;
    return worked
      ? `✅ ${me ? "You" : mgr} confirmed they worked · ${at}`
      : `❌ ${me ? "You said" : `${mgr} said`} they were off · ${at}. ${personName} was asked to log it as a sick day or vacation.`;
  }, clicked);

  if (person?.slack_user_id) {
    if (worked) {
      await slack(ctx, "chat.postMessage", {
        channel: person.slack_user_id,
        text: `✅ *${mgr} confirmed you were at work on ${longDay(row.day)}.* Nothing else to do.`,
      });
    } else {
      const posted = await postPersonMessage(ctx, person.slack_user_id, row, "off", mgr);
      if (posted) {
        await supabase.from("missing_days").update({ person_messages: [...(row.person_messages ?? []), posted] }).eq("id", row.id);
      }
    }
  }
  return { ok: true };
}

/** A button in one of these Slack messages, passed on by slack-approval-handler. */
async function slackAction(ctx: Ctx, body: any) {
  const { supabase } = ctx;
  const clicked: SlackRef = { channel: body.channel || "", ts: body.ts || "" };
  const { data: row } = await supabase.from("missing_days").select("*").eq("id", body.value).maybeSingle();
  const { data: me } = await supabase
    .from("profiles")
    .select("id, full_name, slack_user_id")
    .eq("slack_user_id", body.slack_user_id)
    .maybeSingle();

  if (!row) {
    await slackNotice(ctx, clicked, "", "⚠️ This missing day wasn't found. It may have been removed.");
    return { ok: false, error: "Not found." };
  }
  if (!me) {
    await slackNotice(ctx, clicked, "", "⚠️ Your Slack account is not linked to Time Off Manager. Contact an admin.");
    return { ok: false, error: "Not linked." };
  }

  if (body.action_id === "m8_yes" || body.action_id === "m8_no") {
    if (!(await hasRole(supabase, me.id, DECIDER_ROLES))) {
      const names = await profilesById(supabase, [row.employee_id]);
      await slackNotice(ctx, clicked, managerText(names.get(row.employee_id)?.name || "Someone", row.day), "⚠️ Only managers can confirm this.");
      return { ok: false, error: "Not a manager." };
    }
    return await managerDecide(ctx, row, body.action_id === "m8_yes", me, clicked);
  }

  if (row.employee_id !== me.id) {
    await slackNotice(ctx, clicked, "", "⚠️ This message is for someone else.");
    return { ok: false, error: "Not theirs." };
  }
  if (body.action_id === "m8_sick") return await answerSick(ctx, row, "slack", clicked);
  if (body.action_id === "m8_work") return await answerWork(ctx, row, clicked);
  if (body.action_id === "m8_vac") {
    // Only when the app's address isn't saved yet (normally the button opens the app).
    await slack(ctx, "chat.postMessage", {
      channel: me.slack_user_id,
      text: `To log vacation for ${longDay(row.day)}, open Time Off Manager and tap New Request. Vacation needs a reason.`,
    });
    return { ok: true };
  }
  return { ok: false, error: "Unknown button." };
}

// ── Slack messages ──────────────────────────────────────────────────

interface SlackRef {
  channel: string;
  ts: string;
  kind?: "alert" | "reminder" | "off";
  by?: string;
  slack_user_id?: string;
}

async function slack(ctx: Ctx, method: string, payload: Record<string, unknown>): Promise<any> {
  if (ctx.testMode) {
    console.log(`[TEST MODE] Would call ${method}: ${String(payload.text ?? "").slice(0, 300)}`);
    return { ok: true, testMode: true };
  }
  const token = Deno.env.get("SLACK_BOT_TOKEN");
  if (!token) throw new Error("SLACK_BOT_TOKEN not configured");
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ unfurl_links: false, unfurl_media: false, ...payload }),
  });
  const data = await res.json();
  if (!data.ok) console.error(`[servicem8-check] Slack ${method} failed:`, data.error);
  return data;
}

/** The text of a message to the person, by kind. */
function personText(row: any, kind: SlackRef["kind"], by: string, today: string): string {
  if (kind === "off") return `*${by} says you were off on ${longDay(row.day)}.*\nPlease log it as a sick day or vacation.`;
  if (kind === "reminder") return `*Reminder: no clock-on on ${longDay(row.day)}*\nStill nothing logged. What was it?`;
  const when = row.day === addDaysIso(today, -1) ? "yesterday · " : "· ";
  return `*No clock-on ${when}${longDay(row.day)}*\nServiceM8 has no clock-on for you that day, and nothing is logged in Time Off Manager.\n\nWhat was it?`;
}

function managerText(personName: string, day: string): string {
  return `*${personName} says they were at work on ${longDay(day)}*\nServiceM8 has no clock-on that day. Were they at work?`;
}

function personButtons(ctx: Ctx, row: any, withWork: boolean): unknown[] {
  const vacation: Record<string, unknown> = {
    type: "button",
    text: { type: "plain_text", text: "🏖️ Vacation", emoji: true },
    action_id: "m8_vac",
    value: row.id,
  };
  // Vacation needs a reason, so it opens New Request in the app with the day filled in.
  if (ctx.appUrl) vacation.url = `${ctx.appUrl}/?vacation=${row.day}`;
  const buttons: unknown[] = [
    { type: "button", text: { type: "plain_text", text: "🤒 Sick day", emoji: true }, style: "primary", action_id: "m8_sick", value: row.id },
    vacation,
  ];
  if (withWork) {
    buttons.push({ type: "button", text: { type: "plain_text", text: "👷 I was at work", emoji: true }, action_id: "m8_work", value: row.id });
  }
  return buttons;
}

/** Posts an alert, reminder or "says you were off" message with its buttons. Returns where it went. */
async function postPersonMessage(ctx: Ctx, slackUserId: string, row: any, kind: "alert" | "reminder" | "off", by: string): Promise<SlackRef | null> {
  const text = personText(row, kind, by, ctx.now.date);
  const withWork = kind !== "off" && row.status !== "off";
  const res = await slack(ctx, "chat.postMessage", {
    channel: slackUserId,
    text: text.replace(/\*/g, ""),
    blocks: [
      { type: "section", text: { type: "mrkdwn", text } },
      { type: "actions", block_id: `m8_${row.id}`, elements: personButtons(ctx, row, withWork) },
      { type: "context", elements: [{ type: "mrkdwn", text: EVERY_MORNING }] },
    ],
  });
  if (!res?.ok || !res.ts) return null;
  return { channel: res.channel || slackUserId, ts: res.ts, kind, by: by || undefined };
}

/** Replaces the buttons on every message sent to the person with one grey line. */
async function updatePersonMessages(ctx: Ctx, row: any, line: string, clicked?: SlackRef) {
  const refs: SlackRef[] = [...(row.person_messages ?? [])];
  if (clicked?.ts && !refs.some((r) => r.ts === clicked.ts)) refs.push({ ...clicked, kind: "alert" });
  for (const ref of refs) {
    if (!ref.channel || !ref.ts) continue;
    const text = personText(row, ref.kind ?? "alert", ref.by ?? "A manager", ctx.now.date);
    await slack(ctx, "chat.update", {
      channel: ref.channel,
      ts: ref.ts,
      text: `${text.replace(/\*/g, "")} ${line}`,
      blocks: [
        { type: "section", text: { type: "mrkdwn", text } },
        { type: "context", elements: [{ type: "mrkdwn", text: line }] },
      ],
    });
  }
}

/** Replaces the buttons on every "says they were at work" message with one grey line. */
async function updateManagerMessages(ctx: Ctx, row: any, personName: string, lineFor: (ref: SlackRef) => string, clicked?: SlackRef) {
  const refs: SlackRef[] = [...(row.manager_messages ?? [])];
  if (clicked?.ts && !refs.some((r) => r.ts === clicked.ts)) refs.push(clicked);
  const text = managerText(personName, row.day);
  for (const ref of refs) {
    if (!ref.channel || !ref.ts) continue;
    const line = lineFor(ref);
    await slack(ctx, "chat.update", {
      channel: ref.channel,
      ts: ref.ts,
      text: `${text.replace(/\*/g, "")} ${line}`,
      blocks: [
        { type: "section", text: { type: "mrkdwn", text } },
        { type: "context", elements: [{ type: "mrkdwn", text: line }] },
      ],
    });
  }
}

/** Puts a message back with a line under it (Slack showed "Processing..." meanwhile). */
async function slackNotice(ctx: Ctx, ref: SlackRef, text: string, line: string) {
  if (!ref.channel || !ref.ts) return;
  const blocks: unknown[] = [];
  if (text) blocks.push({ type: "section", text: { type: "mrkdwn", text } });
  blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: line }] });
  await slack(ctx, "chat.update", { channel: ref.channel, ts: ref.ts, text: `${text.replace(/\*/g, "")} ${line}`.trim(), blocks });
}

/** How a day was answered, for a button pressed after the fact. */
function answeredLine(row: any): string {
  if (row.status === "claim") return "👷 You said you were at work. A manager will confirm it.";
  if (row.status === "worked") return "✅ A manager confirmed you were at work. Nothing else to do.";
  if (row.status === "logged") return "✅ Logged in Time Off Manager";
  if (row.status === "off") return "A manager says you were off. Log it as a sick day or vacation.";
  return "Already answered.";
}

async function profilesById(
  supabase: any,
  ids: string[],
): Promise<Map<string, { name: string; slack_user_id: string | null; active: boolean }>> {
  const out = new Map<string, { name: string; slack_user_id: string | null; active: boolean }>();
  if (ids.length === 0) return out;
  const { data } = await supabase.from("profiles").select("id, full_name, email, slack_user_id, status").in("id", ids);
  for (const p of data ?? []) {
    out.set(p.id, { name: p.full_name || p.email || "Someone", slack_user_id: p.slack_user_id, active: p.status === "active" });
  }
  return out;
}

// ── Dates and times (Toronto) ───────────────────────────────────────

interface TorontoNow {
  date: string; // YYYY-MM-DD
  time: string; // HH:MM, 24h
}

function torontoNow(): TorontoNow {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  const hour = get("hour") === "24" ? "00" : get("hour");
  return { date: `${get("year")}-${get("month")}-${get("day")}`, time: `${hour}:${get("minute")}` };
}

/** "10:05 AM" in Toronto. */
function clockNow(): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" }).format(new Date());
}

function addDaysIso(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Monday to Friday and not an Ontario stat holiday. */
function isWorkingDay(iso: string): boolean {
  const w = new Date(`${iso}T12:00:00Z`).getUTCDay();
  return w !== 0 && w !== 6 && !ontarioHolidayDates(Number(iso.slice(0, 4))).has(iso);
}

/** The working day before `iso` (Friday on a Monday; skips stat holidays). */
function lastWorkingDayBefore(iso: string): string {
  let d = addDaysIso(iso, -1);
  while (!isWorkingDay(d)) d = addDaysIso(d, -1);
  return d;
}

/** The working day after `iso` (Monday after a Friday; skips stat holidays). */
function nextWorkingDayAfter(iso: string): string {
  let d = addDaysIso(iso, 1);
  while (!isWorkingDay(d)) d = addDaysIso(d, 1);
  return d;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "2026-11-10" → "Tuesday, November 10" */
function longDay(iso: string): string {
  const d = new Date(`${iso}T12:00:00Z`);
  return `${WEEKDAYS[d.getUTCDay()]}, ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

// Ontario stat holidays (observed dates). Mirrors src/lib/holidays.ts.
const holidayCache = new Map<number, Set<string>>();
function ontarioHolidayDates(year: number): Set<string> {
  const hit = holidayCache.get(year);
  if (hit) return hit;
  const utc = (m: number, d: number) => new Date(Date.UTC(year, m, d));
  const nthMonday = (m: number, n: number) => {
    const first = utc(m, 1);
    return utc(m, 1 + ((8 - first.getUTCDay()) % 7) + (n - 1) * 7);
  };
  // Easter Sunday (anonymous Gregorian algorithm)
  const a = year % 19,
    b = Math.floor(year / 100),
    c = year % 100;
  const dd = Math.floor(b / 4),
    e = b % 4,
    f = Math.floor((b + 8) / 25),
    g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - dd - g + 15) % 30,
    i = Math.floor(c / 4),
    k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7,
    m = Math.floor((a + 11 * h + 22 * l) / 451);
  const easter = utc(Math.floor((h + l - 7 * m + 114) / 31) - 1, ((h + l - 7 * m + 114) % 31) + 1);
  const goodFriday = new Date(easter.getTime() - 2 * 86400000);
  const victoria = utc(4, 24);
  while (victoria.getUTCDay() !== 1) victoria.setUTCDate(victoria.getUTCDate() - 1);
  const actual = [
    utc(0, 1),
    nthMonday(1, 3),
    goodFriday,
    victoria,
    utc(6, 1),
    nthMonday(8, 1),
    nthMonday(9, 2),
    utc(11, 25),
    utc(11, 26),
  ];
  const isWknd = (x: Date) => x.getUTCDay() === 0 || x.getUTCDay() === 6;
  const key = (x: Date) => x.toISOString().slice(0, 10);
  const taken = new Set<string>();
  for (const x of actual) if (!isWknd(x)) taken.add(key(x));
  for (const x of actual) {
    if (!isWknd(x)) continue;
    const y = new Date(x.getTime());
    do {
      y.setUTCDate(y.getUTCDate() + 1);
    } while (isWknd(y) || taken.has(key(y)));
    taken.add(key(y));
  }
  holidayCache.set(year, taken);
  return taken;
}
