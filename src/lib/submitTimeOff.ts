import { supabase } from "@/integrations/supabase/client";
import { isWithin30Days } from "@/lib/specialApproval";
import type { TablesInsert } from "@/integrations/supabase/types";

/**
 * Saves a vacation or sick day request the way the Time Off page always has:
 * sick days are approved right away, vacation goes to managers to approve.
 * Used by New Request and by the "I'm off today" pop-up so both work the same.
 */

export interface NewTimeOff {
  userId: string;
  type: "vacation" | "sick";
  startDate: string;
  endDate: string;
  startPortion: "full" | "pm";
  endPortion: "full" | "am";
  /** Part of the day: "HH:MM" (one-day requests only). */
  startTime?: string;
  endTime?: string;
  note: string;
}

export async function submitTimeOff(r: NewTimeOff): Promise<{ error?: string }> {
  const isSickDay = r.type === "sick";
  const partOfDay = !!r.startTime && !!r.endTime;

  const row: TablesInsert<"time_off_requests"> = {
    employee_id: r.userId,
    request_type: r.type,
    start_date: r.startDate,
    end_date: r.endDate,
    sick_date: isSickDay ? r.startDate : null,
    note: r.note || null,
    status: isSickDay ? "approved" : "pending_approval",
    day_portion: "full",
    start_day_portion: r.startPortion,
    end_day_portion: r.endPortion,
    approval_source: isSickDay ? "system_auto_approved" : null,
    approved_at: isSickDay ? new Date().toISOString() : null,
    // Part of the day goes to managers like any vacation, without special approval.
    requires_special_approval: !isSickDay && !partOfDay && isWithin30Days(r.startDate),
  };
  if (partOfDay) {
    // The database works out the hours (lunch break not counted).
    row.start_time = r.startTime;
    row.end_time = r.endTime;
  }

  const { data, error } = await supabase
    .from("time_off_requests")
    .insert(row)
    .select()
    .single();
  if (error || !data) return { error: error?.message ?? "Nothing was saved." };

  await supabase.from("audit_logs").insert({
    request_id: data.id,
    action_type: isSickDay ? "sick_day_auto_approved" : "request_submitted",
    actor_type: "staff",
    actor_id: r.userId,
    details: { request_type: r.type },
  });

  if (isSickDay) {
    supabase.functions.invoke("send-slack-notification", {
      body: { request_id: data.id, notification_type: "auto_approved_notification" },
    });
    supabase.functions.invoke("sync-google-calendar", {
      body: { request_id: data.id, action: "create" },
    });
  } else {
    supabase.functions.invoke("send-slack-notification", {
      body: { request_id: data.id, notification_type: "submission_confirmation" },
    });
    supabase.functions.invoke("send-slack-notification", {
      body: { request_id: data.id, notification_type: "approval_request" },
    });
  }

  return {};
}
