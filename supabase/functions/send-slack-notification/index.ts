// v8 – a sick day of several days shows its whole range ("2026-11-09 → 2026-11-11"),
//      not only its first day
// v7 – part-of-the-day requests show their times and hours, and are left out of
//      "Also off those days"
// v6 – a recorded sick day also tells managers and admins, in their app chat
// v5 – vacation approval requests and reminders list who else is off those days
// v4 – include morning off (end_day_portion "am") in all notification messages
// v3 – spell out flexible time make-up plans in working hours, and retire the
//      Approve/Reject buttons in Slack when a decision is made inside the app.
// v2 – include half-day (start_day_portion) in all notification messages
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

interface NotificationPayload {
  request_id: string;
  notification_type:
    | "submission_confirmation"
    | "approval_request"
    | "approval_notification"
    | "rejection_notification"
    | "edit_notification"
    | "cancellation_notification"
    | "cancel_request_notification"
    | "auto_approved_notification"
    | "approval_reminder"
    | "flexible_time_request"
    | "flexible_time_approved"
    | "flexible_time_rejected"
    | "flexible_time_incomplete"
    | "flexible_time_reminder";
  extra?: Record<string, string>;
  flexible_time?: boolean;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const SLACK_BOT_TOKEN = Deno.env.get("SLACK_BOT_TOKEN");
  if (!SLACK_BOT_TOKEN) {
    return new Response(JSON.stringify({ error: "SLACK_BOT_TOKEN not configured" }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const supabase = createClient(supabaseUrl, serviceRoleKey);

  try {
    const payload: NotificationPayload = await req.json();
    const { request_id, notification_type, extra, flexible_time } = payload;

    // Check test mode
    const { data: testModeSetting } = await supabase
      .from("app_settings")
      .select("value")
      .eq("key", "slack_test_mode")
      .single();
    const testMode = testModeSetting?.value === "true";

    // Fetch request - either time_off or flexible_time
    let request: any = null;
    let employee: any = null;
    let dateRange = "";
    let typeLabel = "";
    let specialApprovalNote = "";
    let isHalfDayPm = false;
    let halfDayLabel = "";
    let makeupPlanText = "";
    let makeupTotalHours = 0;

    if (flexible_time) {
      const { data: flexReq, error: flexError } = await supabase
        .from("flexible_time_requests")
        .select("*")
        .eq("id", request_id)
        .single();
      if (flexError || !flexReq) throw new Error(`Flexible request not found: ${request_id}`);
      request = flexReq;

      const { data: emp } = await supabase.from("profiles").select("*").eq("id", request.employee_id).single();
      if (!emp) throw new Error("Employee profile not found");
      employee = emp;

      // The stored makeup_plan string is a snapshot taken at submission time.
      // The entries table is what completion tracking actually runs on, so read
      // the plan from there and show its real total in working hours.
      const { data: makeupEntries } = await supabase
        .from("flexible_time_makeup_entries")
        .select("makeup_date, start_time, end_time, hours")
        .eq("request_id", request_id)
        .order("makeup_date");

      makeupPlanText = formatMakeupPlan(makeupEntries, request.makeup_plan);
      makeupTotalHours = (makeupEntries ?? []).reduce((sum: number, e: any) => sum + Number(e.hours ?? 0), 0);

      dateRange =
        `${request.date_off} ${request.start_time?.slice(0, 5)} – ${request.end_time?.slice(0, 5)}` +
        ` (${fmtHours(request.total_hours)} of working time` +
        `${lunchOverlapHours(request.start_time, request.end_time) > 0 ? ", lunch break excluded" : ""})`;
      typeLabel = "⏰ Flexible Time";
    } else {
      const { data: reqData, error: reqError } = await supabase
        .from("time_off_requests")
        .select("*")
        .eq("id", request_id)
        .single();
      if (reqError || !reqData) throw new Error(`Request not found: ${request_id}`);
      request = reqData;

      const { data: emp } = await supabase.from("profiles").select("*").eq("id", request.employee_id).single();
      if (!emp) throw new Error("Employee profile not found");
      employee = emp;

      isHalfDayPm = request.start_day_portion === "pm";
      const isHalfDayAm = request.end_day_portion === "am";
      halfDayLabel =
        isHalfDayPm && isHalfDayAm
          ? "Afternoon off first day, Morning off last day"
          : isHalfDayPm
            ? "Afternoon off"
            : isHalfDayAm
              ? "Morning off"
              : "";
      const halfDaySuffix =
        isHalfDayPm && isHalfDayAm ? ` (${halfDayLabel})` : halfDayLabel ? ` (${halfDayLabel} - Half Day)` : "";
      // A sick day of several days shows them all, like vacation. Older sick
      // days only have sick_date.
      const sickFrom = request.start_date || request.sick_date;
      const sickTo = request.end_date || sickFrom;
      dateRange =
        partOfDay(request) ||
        (request.request_type === "vacation"
          ? `${request.start_date} → ${request.end_date}${halfDaySuffix}`
          : (sickFrom ? (sickTo !== sickFrom ? `${sickFrom} → ${sickTo}` : sickFrom) : "N/A") + halfDaySuffix);
      typeLabel = request.request_type === "vacation" ? "🏖️ Vacation" : "🤒 Sick Day";
      specialApprovalNote = request.requires_special_approval
        ? "\n⚠️ _(Requires special approval: within 30 days)_"
        : "";
    }
    // Who made the call, for the message that replaces the buttons in Slack.
    const deciderId = request.approved_by_user_id || request.rejected_by_user_id;
    let deciderName = "a manager";
    if (deciderId) {
      const { data: decider } = await supabase.from("profiles").select("full_name").eq("id", deciderId).maybeSingle();
      if (decider?.full_name) deciderName = decider.full_name;
    }

    let messages: Array<{
      slackUserId: string;
      text: string;
      blocks?: unknown[];
      messageType: string;
      sickDayNotice?: boolean;
    }> = [];

    switch (notification_type) {
      case "submission_confirmation": {
        if (employee.slack_user_id) {
          messages.push({
            slackUserId: employee.slack_user_id,
            text: `Your ${typeLabel} request has been submitted! Date(s): ${dateRange}`,
            messageType: "submission_confirmation",
          });
        }
        break;
      }

      case "approval_request": {
        const alsoOff = await alsoOffText(supabase, request);
        // Send to all managers
        const { data: managerRoles } = await supabase
          .from("user_roles")
          .select("user_id")
          .in("role", ["manager", "admin", "superadmin"]);

        if (managerRoles) {
          const managerIds = [...new Set(managerRoles.map((r) => r.user_id))];
          const { data: managers } = await supabase
            .from("profiles")
            .select("id, slack_user_id, full_name")
            .in("id", managerIds)
            .eq("status", "active");

          const projectId = Deno.env.get("SUPABASE_URL")?.match(/https:\/\/([^.]+)\./)?.[1];

          for (const mgr of managers || []) {
            if (!mgr.slack_user_id) continue;
            messages.push({
              slackUserId: mgr.slack_user_id,
              text: `New ${typeLabel} request from ${employee.full_name}. Date(s): ${dateRange}${request.requires_special_approval ? " (Requires special approval: within 30 days)" : ""}`,
              blocks: [
                {
                  type: "section",
                  text: {
                    type: "mrkdwn",
                    text: `*New ${typeLabel} Request*\n*From:* ${employee.full_name}\n*Date(s):* ${dateRange}${halfDayLabel ? `\n*Half Day:* ${halfDayLabel}` : ""}${request.note ? `\n*Note:* ${request.note}` : ""}${specialApprovalNote}${alsoOff}`,
                  },
                },
                {
                  type: "actions",
                  block_id: `approval_${request_id}`,
                  elements: [
                    {
                      type: "button",
                      text: { type: "plain_text", text: "✅ Approve" },
                      style: "primary",
                      action_id: "approve_request",
                      value: request_id,
                    },
                    {
                      type: "button",
                      text: { type: "plain_text", text: "❌ Reject" },
                      style: "danger",
                      action_id: "reject_request",
                      value: request_id,
                    },
                  ],
                },
              ],
              messageType: "approval_request",
            });
          }
        }
        break;
      }

      case "approval_notification": {
        if (employee.slack_user_id) {
          messages.push({
            slackUserId: employee.slack_user_id,
            text: `*Your ${typeLabel} Has Been Approved!* ✅\nDate(s): ${dateRange}${request.requires_special_approval ? "\n_This request required special approval._" : ""}`,
            messageType: "approval_notification",
          });
        }

        // A sick day a manager records for someone is approved on the spot,
        // so this is where the other managers and admins hear about it.
        if (request.request_type === "sick" && request.approval_source === "system_auto_approved") {
          messages.push(...(await sickDayNoticeMessages(supabase, request, employee)));
        }

        // The request is decided, so the Approve/Reject buttons still sitting
        // in every manager's DM have to go — otherwise a second manager can
        // press them on a request that is already settled.
        await resolveApprovalMessages(
          supabase,
          SLACK_BOT_TOKEN,
          request_id,
          employee.full_name,
          typeLabel,
          dateRange,
          true,
          deciderName,
          testMode,
        );
        break;
      }

      case "rejection_notification": {
        if (employee.slack_user_id) {
          const reason = extra?.rejection_reason || request.rejection_reason || "No reason provided";
          messages.push({
            slackUserId: employee.slack_user_id,
            text: `*Your ${typeLabel} Request Was Rejected* ❌\nDate(s): ${dateRange}\nReason: ${reason}${request.requires_special_approval ? "\n_This request required special approval._" : ""}`,
            messageType: "rejection_notification",
          });
        }

        // The request is decided, so the Approve/Reject buttons still sitting
        // in every manager's DM have to go — otherwise a second manager can
        // press them on a request that is already settled.
        await resolveApprovalMessages(
          supabase,
          SLACK_BOT_TOKEN,
          request_id,
          employee.full_name,
          typeLabel,
          dateRange,
          false,
          deciderName,
          testMode,
        );
        break;
      }

      case "edit_notification": {
        // Notify managers about edit
        const { data: managerRoles } = await supabase
          .from("user_roles")
          .select("user_id")
          .in("role", ["manager", "admin", "superadmin"]);

        if (managerRoles) {
          const managerIds = [...new Set(managerRoles.map((r) => r.user_id))];
          const { data: managers } = await supabase
            .from("profiles")
            .select("id, slack_user_id")
            .in("id", managerIds)
            .eq("status", "active");

          for (const mgr of managers || []) {
            if (!mgr.slack_user_id) continue;
            messages.push({
              slackUserId: mgr.slack_user_id,
              text: `📝 ${employee.full_name} edited their ${typeLabel} request. New date(s): ${dateRange}`,
              messageType: "edit_notification",
            });
          }
        }
        break;
      }

      case "cancellation_notification": {
        const { data: managerRoles } = await supabase
          .from("user_roles")
          .select("user_id")
          .in("role", ["manager", "admin", "superadmin"]);

        if (managerRoles) {
          const managerIds = [...new Set(managerRoles.map((r) => r.user_id))];
          const { data: managers } = await supabase
            .from("profiles")
            .select("id, slack_user_id")
            .in("id", managerIds)
            .eq("status", "active");

          for (const mgr of managers || []) {
            if (!mgr.slack_user_id) continue;
            messages.push({
              slackUserId: mgr.slack_user_id,
              text: `🚫 ${employee.full_name} cancelled their ${typeLabel} request (${dateRange}).${request.cancellation_reason ? ` Reason: ${request.cancellation_reason}` : ""}`,
              messageType: "cancellation_notification",
            });
          }
        }

        // Also update any active approval messages to "cancelled"
        const { data: activeMessages } = await supabase
          .from("slack_message_tracking")
          .select("*")
          .eq("request_id", request_id)
          .eq("message_type", "approval_request")
          .eq("current_state", "active");

        for (const msg of activeMessages || []) {
          if (msg.slack_message_ts && msg.slack_channel_or_dm_id) {
            await updateSlackMessage(
              SLACK_BOT_TOKEN,
              msg.slack_channel_or_dm_id,
              msg.slack_message_ts,
              `~${employee.full_name}'s ${typeLabel} request (${dateRange})~ — *Cancelled*`,
              testMode,
            );
            await supabase.from("slack_message_tracking").update({ current_state: "cancelled" }).eq("id", msg.id);
          }
        }
        break;
      }

      case "auto_approved_notification": {
        if (employee.slack_user_id) {
          messages.push({
            slackUserId: employee.slack_user_id,
            text: `✅ Your ${typeLabel} (${dateRange}) has been auto-approved.`,
            messageType: "auto_approved_notification",
          });
        }

        // Nobody is asked to approve a sick day, so managers and admins are
        // told here, the moment it is recorded.
        if (request.request_type === "sick") {
          messages.push(...(await sickDayNoticeMessages(supabase, request, employee)));
        }
        break;
      }

      case "approval_reminder": {
        const reminderAlsoOff = await alsoOffText(supabase, request);
        // Send reminder to all managers with approve/reject buttons
        const { data: reminderManagerRoles } = await supabase
          .from("user_roles")
          .select("user_id")
          .in("role", ["manager", "admin", "superadmin"]);

        if (reminderManagerRoles) {
          const reminderManagerIds = [...new Set(reminderManagerRoles.map((r) => r.user_id))];
          const { data: reminderManagers } = await supabase
            .from("profiles")
            .select("id, slack_user_id")
            .in("id", reminderManagerIds)
            .eq("status", "active");

          for (const mgr of reminderManagers || []) {
            if (!mgr.slack_user_id) continue;
            messages.push({
              slackUserId: mgr.slack_user_id,
              text: `🔔 *Reminder:* ${employee.full_name}'s ${typeLabel} request (${dateRange}) is still pending your approval.${request.requires_special_approval ? " (Requires special approval: within 30 days)" : ""}`,
              blocks: [
                {
                  type: "section",
                  text: {
                    type: "mrkdwn",
                    text: `🔔 *Reminder: Pending ${typeLabel} Request*\n*From:* ${employee.full_name}\n*Date(s):* ${dateRange}${halfDayLabel ? `\n*Half Day:* ${halfDayLabel}` : ""}${request.note ? `\n*Note:* ${request.note}` : ""}${specialApprovalNote}${reminderAlsoOff}`,
                  },
                },
                {
                  type: "actions",
                  block_id: `approval_${request_id}`,
                  elements: [
                    {
                      type: "button",
                      text: { type: "plain_text", text: "✅ Approve" },
                      style: "primary",
                      action_id: "approve_request",
                      value: request_id,
                    },
                    {
                      type: "button",
                      text: { type: "plain_text", text: "❌ Reject" },
                      style: "danger",
                      action_id: "reject_request",
                      value: request_id,
                    },
                  ],
                },
              ],
              messageType: "approval_request",
            });
          }
        }
        break;
      }

      case "flexible_time_request": {
        const { data: managerRoles } = await supabase
          .from("user_roles")
          .select("user_id")
          .in("role", ["manager", "admin", "superadmin"]);
        if (managerRoles) {
          const managerIds = [...new Set(managerRoles.map((r) => r.user_id))];
          const { data: managers } = await supabase
            .from("profiles")
            .select("id, slack_user_id")
            .in("id", managerIds)
            .eq("status", "active");
          for (const mgr of managers || []) {
            if (!mgr.slack_user_id) continue;
            messages.push({
              slackUserId: mgr.slack_user_id,
              text: `New ${typeLabel} request from ${employee.full_name}. ${dateRange}`,
              blocks: [
                {
                  type: "section",
                  text: {
                    type: "mrkdwn",
                    text:
                      `*📋 Action Required: ${typeLabel} Request*\n` +
                      `*From:* ${employee.full_name}\n` +
                      `*Time Off:* ${dateRange}\n` +
                      `*Make-up Plan:* ${fmtHours(makeupTotalHours)} total\n${makeupPlanText}` +
                      `${
                        Math.abs(makeupTotalHours - Number(request.total_hours)) > 0.01
                          ? `\n⚠️ _Make-up time does not match the ${fmtHours(request.total_hours)} being taken off. Check before approving._`
                          : ""
                      }`,
                  },
                },
                {
                  type: "actions",
                  block_id: `flex_approval_${request_id}`,
                  elements: [
                    {
                      type: "button",
                      text: { type: "plain_text", text: "✅ Approve" },
                      style: "primary",
                      action_id: "approve_flex_request",
                      value: request_id,
                    },
                    {
                      type: "button",
                      text: { type: "plain_text", text: "❌ Reject" },
                      style: "danger",
                      action_id: "reject_flex_request",
                      value: request_id,
                    },
                  ],
                },
              ],
              messageType: "approval_request",
            });
          }
        }
        break;
      }

      case "flexible_time_approved": {
        if (employee.slack_user_id) {
          messages.push({
            slackUserId: employee.slack_user_id,
            text: `✅ Your ${typeLabel} request (${dateRange}) has been approved!`,
            messageType: "approval_notification",
          });
        }

        // The request is decided, so the Approve/Reject buttons still sitting
        // in every manager's DM have to go — otherwise a second manager can
        // press them on a request that is already settled.
        await resolveApprovalMessages(
          supabase,
          SLACK_BOT_TOKEN,
          request_id,
          employee.full_name,
          typeLabel,
          dateRange,
          true,
          deciderName,
          testMode,
        );
        break;
      }

      case "flexible_time_rejected": {
        if (employee.slack_user_id) {
          const reason = extra?.rejection_reason || request.rejection_reason || "No reason provided";
          messages.push({
            slackUserId: employee.slack_user_id,
            text: `❌ Your ${typeLabel} request (${dateRange}) was rejected. Reason: ${reason}`,
            messageType: "rejection_notification",
          });
        }

        // The request is decided, so the Approve/Reject buttons still sitting
        // in every manager's DM have to go — otherwise a second manager can
        // press them on a request that is already settled.
        await resolveApprovalMessages(
          supabase,
          SLACK_BOT_TOKEN,
          request_id,
          employee.full_name,
          typeLabel,
          dateRange,
          false,
          deciderName,
          testMode,
        );
        break;
      }

      case "flexible_time_incomplete": {
        const { data: managerRoles } = await supabase
          .from("user_roles")
          .select("user_id")
          .in("role", ["manager", "admin", "superadmin"]);
        if (managerRoles) {
          const mgrIds = [...new Set(managerRoles.map((r) => r.user_id))];
          const { data: managers } = await supabase
            .from("profiles")
            .select("id, slack_user_id")
            .in("id", mgrIds)
            .eq("status", "active");
          for (const mgr of managers || []) {
            if (!mgr.slack_user_id) continue;
            messages.push({
              slackUserId: mgr.slack_user_id,
              text: `⚠️ *Incomplete Make-Up Time:* ${employee.full_name}'s flexible time request (${dateRange}) has incomplete make-up hours. Payroll adjustment may be needed.`,
              messageType: "cancellation_notification",
            });
          }
        }
        break;
      }

      case "flexible_time_reminder": {
        const { data: managerRoles } = await supabase
          .from("user_roles")
          .select("user_id")
          .in("role", ["manager", "admin", "superadmin"]);
        if (managerRoles) {
          const mgrIds = [...new Set(managerRoles.map((r) => r.user_id))];
          const { data: managers } = await supabase
            .from("profiles")
            .select("id, slack_user_id")
            .in("id", mgrIds)
            .eq("status", "active");
          for (const mgr of managers || []) {
            if (!mgr.slack_user_id) continue;
            messages.push({
              slackUserId: mgr.slack_user_id,
              text: `🔔 *Reminder:* ${employee.full_name} has pending make-up hours for their flexible time request (${dateRange}). Pay period ends ${request.pay_period_end}.`,
              messageType: "edit_notification",
            });
          }
        }
        break;
      }

      case "cancel_request_notification": {
        // Notify all managers — they must approve or deny the cancellation via Slack buttons
        console.log(
          `[cancel-notify] Starting cancel_request_notification for request ${request_id} flexible=${flexible_time}`,
        );

        const { data: managerRoles, error: rolesError } = await supabase
          .from("user_roles")
          .select("user_id")
          .in("role", ["manager", "admin", "superadmin"]);

        if (rolesError) {
          console.error("[cancel-notify] Error fetching manager roles:", rolesError);
        }

        if (managerRoles) {
          const managerIds = [...new Set(managerRoles.map((r: any) => r.user_id))];
          console.log(`[cancel-notify] Found ${managerIds.length} manager(s)`);

          const { data: managers } = await supabase
            .from("profiles")
            .select("id, slack_user_id, full_name")
            .in("id", managerIds)
            .eq("status", "active");

          const managersWithSlack = (managers || []).filter((m: any) => m.slack_user_id);
          console.log(
            `[cancel-notify] Managers with Slack IDs: ${managersWithSlack.length} / ${(managers || []).length}`,
          );

          if (managersWithSlack.length === 0) {
            console.warn(
              "[cancel-notify] WARNING: No active managers have a Slack user ID configured. Notification cannot be sent.",
            );
          }

          // Look up approver name if request was previously approved
          let approvalLine = "";
          if (request.approved_by_user_id && request.approved_at) {
            const { data: approver } = await supabase
              .from("profiles")
              .select("full_name")
              .eq("id", request.approved_by_user_id)
              .single();
            if (approver) {
              const approvedDate = new Date(request.approved_at).toLocaleDateString("en-US", {
                month: "short",
                day: "numeric",
                year: "numeric",
              });
              approvalLine = `\n*Original Approval:* Approved by ${approver.full_name} on ${approvedDate}`;
            }
          }

          const cancelReason = extra?.cancellation_reason || request.cancellation_reason || "";
          const reasonLine = cancelReason ? `\n*Reason:* ${cancelReason}` : "";

          const approveActionId = flexible_time ? "approve_flex_cancellation" : "approve_cancellation";
          const denyActionId = flexible_time ? "deny_flex_cancellation" : "deny_cancellation";

          console.log(`[cancel-notify] Using action IDs: approve=${approveActionId} deny=${denyActionId}`);

          for (const mgr of managersWithSlack) {
            messages.push({
              slackUserId: mgr.slack_user_id,
              text: `📋 Action Required: 🚫 Cancellation Request — ${employee.full_name} wants to cancel their ${typeLabel} (${dateRange})`,
              blocks: [
                {
                  type: "section",
                  text: {
                    type: "mrkdwn",
                    text: `*📋 Action Required: 🚫 Cancellation Request*\n*From:* ${employee.full_name}\n*Type:* ${typeLabel}\n*Dates:* ${dateRange}${approvalLine}${reasonLine}`,
                  },
                },
                {
                  type: "actions",
                  block_id: `cancel_${request_id}`,
                  elements: [
                    {
                      type: "button",
                      text: { type: "plain_text", text: "✅ Approve Cancellation", emoji: true },
                      style: "primary",
                      action_id: approveActionId,
                      value: request_id,
                    },
                    {
                      type: "button",
                      text: { type: "plain_text", text: "❌ Deny Cancellation", emoji: true },
                      style: "danger",
                      action_id: denyActionId,
                      value: request_id,
                    },
                  ],
                },
              ],
              messageType: "cancellation_request",
            });
          }
          console.log(`[cancel-notify] Queued ${messages.length} message(s) to send`);
        }
        break;
      }
    }

    // Send all messages
    const results = [];
    let sickDayNoticeSent = false;
    for (const msg of messages) {
      if (testMode) {
        console.log(`[TEST MODE] Would send to ${msg.slackUserId}: ${msg.text}`);
        results.push({ slackUserId: msg.slackUserId, testMode: true });
        if (msg.sickDayNotice) sickDayNoticeSent = true;
        continue;
      }

      const slackPayload: Record<string, unknown> = {
        channel: msg.slackUserId,
        text: msg.text,
      };
      if (msg.blocks) {
        slackPayload.blocks = msg.blocks;
      }

      const slackRes = await fetch("https://slack.com/api/chat.postMessage", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${SLACK_BOT_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(slackPayload),
      });

      const slackData = await slackRes.json();

      if (!slackData.ok) {
        console.error(
          `[slack-notify] Slack API returned error for ${msg.slackUserId}:`,
          slackData.error,
          JSON.stringify(slackData),
        );
      } else {
        console.log(`[slack-notify] Message sent to ${msg.slackUserId} ts=${slackData.ts}`);
        if (msg.sickDayNotice) sickDayNoticeSent = true;
      }

      // Track the message (only when Slack accepted it — state must be 'active' or 'handled')
      if (slackData.ok) {
        const { error: trackError } = await supabase.from("slack_message_tracking").insert({
          request_id,
          message_type: msg.messageType as any,
          slack_message_ts: slackData.ts || null,
          slack_channel_or_dm_id: slackData.channel || msg.slackUserId,
          slack_recipient_user_id: msg.slackUserId,
          current_state: "active",
        });
        if (trackError) {
          console.error(
            "[slack-notify] Could not track message — its buttons cannot be " + "retired automatically later:",
            trackError,
          );
        }
      }

      results.push({ slackUserId: msg.slackUserId, ok: slackData.ok, error: slackData.error || null });
    }

    // Managers have been told, so the morning check must not list it again.
    if (sickDayNoticeSent) await rememberSickDayListed(supabase, request_id);

    return new Response(JSON.stringify({ success: true, results }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error) {
    console.error("Error sending Slack notification:", error);
    return new Response(JSON.stringify({ error: error instanceof Error ? error.message : "Unknown error" }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  }
});

async function updateSlackMessage(token: string, channel: string, ts: string, text: string, testMode: boolean) {
  if (testMode) {
    console.log(`[TEST MODE] Would update message ${ts} in ${channel}`);
    return;
  }
  await fetch("https://slack.com/api/chat.update", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ channel, ts, text, blocks: [] }),
  });
}

// ── Who else is off ─────────────────────────────────────────────────
// Managers decide a vacation request with the team's coverage in front of
// them: everyone else with approved or pending vacation on those days, and the
// busiest day if this one is approved. Mirrors src/components/WhoElseIsOff.tsx.

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-12-22" → "Dec 22" (no time zone involved). */
function shortDay(iso: string): string {
  const [, m, d] = iso.split("-").map(Number);
  return `${MONTHS_SHORT[m - 1]} ${d}`;
}

/** Working days (Mon–Fri, not a stat holiday) from start to end, inclusive, as "YYYY-MM-DD". */
function weekdaysBetween(start: string, end: string): string[] {
  const out: string[] = [];
  const d = new Date(`${start}T00:00:00Z`);
  const last = new Date(`${end}T00:00:00Z`);
  while (d <= last) {
    const w = d.getUTCDay();
    const day = d.toISOString().slice(0, 10);
    if (w !== 0 && w !== 6 && !ontarioHolidayDates(d.getUTCFullYear()).has(day)) out.push(day);
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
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

function joinAnd(list: string[]): string {
  if (list.length <= 1) return list.join("");
  return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
}

async function alsoOffText(supabase: any, request: any): Promise<string> {
  if (request?.request_type !== "vacation" || !request.start_date || !request.end_date) return "";
  // Part of the day: nobody is away for the day, so coverage isn't shown.
  if (request.start_time) return "";

  const { data: others, error } = await supabase
    .from("time_off_requests")
    .select("employee_id, start_date, end_date, status")
    .eq("request_type", "vacation")
    .in("status", ["approved", "pending_approval", "cancel_requested"])
    .is("start_time", null)
    .neq("id", request.id)
    .neq("employee_id", request.employee_id)
    .lte("start_date", request.end_date)
    .gte("end_date", request.start_date)
    .order("start_date");

  if (error) {
    console.error("[slack-notify] Could not look up who else is off:", error);
    return "";
  }
  if (!others || others.length === 0) return "\n\n*Also off those days:* No one else.";

  const ids = [...new Set(others.map((o: any) => o.employee_id))];
  const { data: people } = await supabase.from("profiles").select("id, full_name").in("id", ids);
  const nameOf = (id: string) =>
    people?.find((p: any) => p.id === id)?.full_name || `Unknown employee (id ${id.slice(0, 8)})`;

  // A person with two identical requests (same dates, same status) is listed once.
  const seenKeys = new Set<string>();
  const lines = others
    .filter((o: any) => o.start_date && o.end_date)
    .filter((o: any) => {
      const key = `${o.employee_id}|${o.start_date}|${o.end_date}|${o.status}`;
      if (seenKeys.has(key)) return false;
      seenKeys.add(key);
      return true;
    })
    .map(
      (o: any) =>
        `• ${nameOf(o.employee_id)}: Vacation, ${o.status === "pending_approval" ? "pending" : "approved"} (${shortDay(o.start_date)} → ${shortDay(o.end_date)})`,
    );

  // Busiest weekday, counting this request and one entry per person.
  let most = 0;
  let busiest: string[] = [];
  for (const day of weekdaysBetween(request.start_date, request.end_date)) {
    const off = new Set<string>([request.employee_id]);
    for (const o of others) if (o.start_date <= day && o.end_date >= day) off.add(o.employee_id);
    if (off.size > most) {
      most = off.size;
      busiest = [shortDay(day)];
    } else if (off.size === most) busiest.push(shortDay(day));
  }

  const { count: teamSize } = await supabase
    .from("profiles")
    .select("id", { count: "exact", head: true })
    .eq("status", "active");

  const busiestLine =
    most > 0
      ? `\n_Busiest: ${most}${teamSize ? ` of ${teamSize}` : ""} ${most === 1 ? "person" : "people"} off on ${joinAnd(busiest)}${request.status === "pending_approval" ? " if you approve" : ""}._`
      : "";

  return `\n\n*Also off those days:*\n${lines.join("\n")}${busiestLine}`;
}

// ── A sick day was recorded ─────────────────────────────────────────
// Nobody is asked to approve a sick day, so the only message used to go to the
// person who was sick. Managers and admins now get the short "New this week"
// message the morning check sends (supabase/functions/post-out-today), in
// their Time Off Manager app chat, the moment the sick day is recorded.

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS_LONG = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** Today in Toronto as "YYYY-MM-DD". */
function torontoToday(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Toronto",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function weekdayOf(iso: string): number {
  return new Date(`${iso}T12:00:00Z`).getUTCDay();
}

function addDaysIso(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** The Monday of the week a day falls in. */
function mondayOf(iso: string): string {
  return addDaysIso(iso, -((weekdayOf(iso) + 6) % 7));
}

/** "2026-12-01" → "Tuesday, December 1" */
function longDay(iso: string): string {
  const d = new Date(`${iso}T12:00:00Z`);
  return `${WEEKDAYS[d.getUTCDay()]}, ${MONTHS_LONG[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

/**
 * "*New this week · Tuesday, December 1*\n• Sam Patel: Sick day, today"
 * A half day reads "this morning" or "this afternoon". A sick day recorded for
 * an earlier day names the day: "Monday" this week, "Friday, November 27"
 * before that. Returns "" when the request has no date.
 */
function sickDayNoticeText(request: any, employeeName: string, today: string): string {
  const start: string = request.start_date || request.sick_date || "";
  const end: string = request.end_date || start;
  if (!start) return "";

  const monday = mondayOf(today);
  const sunday = addDaysIso(monday, 6);
  const label = (iso: string, part: "" | "am" | "pm") => {
    if (iso === today) return part === "am" ? "this morning" : part === "pm" ? "this afternoon" : "today";
    const base = iso >= monday && iso <= sunday ? WEEKDAYS[weekdayOf(iso)] : longDay(iso);
    return part === "am" ? `${base} morning` : part === "pm" ? `${base} afternoon` : base;
  };
  const startPart = request.start_day_portion === "pm" ? "pm" : "";
  const endPart = request.end_day_portion === "am" ? "am" : "";
  // Part of the day: "Sick day, today, 14:00–14:30 (0.5h)"
  const times =
    request.start_time && request.end_time
      ? `, ${request.start_time.slice(0, 5)}–${request.end_time.slice(0, 5)} (${fmtHours(request.hours)})`
      : "";
  const days =
    start === end
      ? `Sick day, ${label(start, startPart || endPart)}${times}`
      : `Sick days from ${label(start, startPart)} until ${label(end, endPart)}`;

  return `*New this week · ${longDay(today)}*\n• ${employeeName}: ${days}`;
}

/** One message for every active manager and admin with a Slack ID. */
async function sickDayNoticeMessages(
  supabase: any,
  request: any,
  employee: any,
): Promise<Array<{ slackUserId: string; text: string; messageType: string; sickDayNotice: boolean }>> {
  const text = sickDayNoticeText(request, employee.full_name || employee.email || "Someone", torontoToday());
  if (!text) return [];

  const { data: roleRows } = await supabase
    .from("user_roles")
    .select("user_id")
    .in("role", ["manager", "admin", "superadmin"]);
  const ids = [...new Set((roleRows ?? []).map((r: any) => r.user_id))];
  if (ids.length === 0) return [];

  const { data: people } = await supabase.from("profiles").select("slack_user_id").in("id", ids).eq("status", "active");
  const slackIds = [...new Set((people ?? []).map((p: any) => p.slack_user_id).filter(Boolean))] as string[];

  return slackIds.map((slackUserId) => ({
    slackUserId,
    text,
    messageType: "auto_approved_notification",
    sickDayNotice: true,
  }));
}

/**
 * The morning check keeps a list of who this week's messages already named
 * (app_settings.out_today_week, written by post-out-today). Add this sick day
 * to it so the next morning check does not announce it a second time.
 *
 * Only when this week's list has been started. Before Monday's "Off this
 * week" message the list still belongs to last week, and starting a new one
 * here would stop that message from going out.
 */
async function rememberSickDayListed(supabase: any, requestId: string): Promise<void> {
  const { data: row } = await supabase.from("app_settings").select("value").eq("key", "out_today_week").maybeSingle();

  let state: { week: string; sent: string[] } | null = null;
  try {
    const saved = JSON.parse(row?.value || "{}");
    if (saved && typeof saved.week === "string" && Array.isArray(saved.sent)) state = saved;
  } catch {
    // Unreadable value: leave it to the morning check.
  }
  if (!state || state.week !== mondayOf(torontoToday())) return;

  const key = `t:${requestId}`;
  if (state.sent.includes(key)) return;

  const { error } = await supabase.from("app_settings").upsert(
    [
      {
        key: "out_today_week",
        value: JSON.stringify({ week: state.week, sent: [...state.sent, key] }),
        updated_at: new Date().toISOString(),
      },
    ],
    { onConflict: "key" },
  );
  if (error) {
    console.error("[slack-notify] Could not note the sick day for the morning check:", error);
  }
}

// ── Working-hours helpers ───────────────────────────────────────────
// The office lunch break (12:00–13:00) is unpaid, so a block of time that
// crosses it is worth an hour less than the clock says. Mirrors
// public.calculate_working_hours() and src/lib/workingHours.ts.

const LUNCH_START_MINUTES = 12 * 60;
const LUNCH_END_MINUTES = 13 * 60;

function toMinutes(t: string): number {
  const [h, m] = (t ?? "").split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
}

function lunchOverlapHours(start: string, end: string): number {
  if (!start || !end) return 0;
  const overlap = Math.min(toMinutes(end), LUNCH_END_MINUTES) - Math.max(toMinutes(start), LUNCH_START_MINUTES);
  return Math.max(0, overlap) / 60;
}

/** "4h" / "3.5h" — no trailing zeros. */
function fmtHours(hours: unknown): string {
  return `${Number(Number(hours ?? 0).toFixed(2))}h`;
}

/** "2026-11-11 · 14:00–14:30 (0.5h)" for a part-of-the-day request, otherwise "". */
function partOfDay(request: any): string {
  if (!request?.start_time || !request?.end_time) return "";
  return `${request.start_date} · ${request.start_time.slice(0, 5)}–${request.end_time.slice(0, 5)} (${fmtHours(request.hours)})`;
}

/**
 * One line per make-up block, each with its own working hours, so a manager can
 * see what they are agreeing to instead of a single run-on string.
 */
function formatMakeupPlan(entries: any[] | null, fallback: string | null): string {
  if (!entries || entries.length === 0) {
    return fallback ? `> ${fallback}` : "> _No make-up entries recorded._";
  }
  return entries
    .map((e) => {
      const start = e.start_time?.slice(0, 5);
      const end = e.end_time?.slice(0, 5);
      const lunch = lunchOverlapHours(e.start_time, e.end_time);
      const lunchNote = lunch > 0 ? ` _(excl. ${fmtHours(lunch)} lunch)_` : "";
      return `> • ${e.makeup_date}  ${start}–${end}  —  ${fmtHours(e.hours)}${lunchNote}`;
    })
    .join("\n");
}

/**
 * Retire the Approve/Reject buttons sitting in every manager's Slack DM once a
 * request has been decided — whichever side the decision came from. Without
 * this, a decision made in the app leaves live buttons in Slack that other
 * managers can still press.
 */
async function resolveApprovalMessages(
  supabase: any,
  token: string,
  requestId: string,
  employeeName: string,
  typeLabel: string,
  dateRange: string,
  approved: boolean,
  deciderName: string,
  testMode: boolean,
): Promise<void> {
  const { data: tracked, error } = await supabase
    .from("slack_message_tracking")
    .select("*")
    .eq("request_id", requestId)
    .eq("message_type", "approval_request")
    .eq("current_state", "active");

  if (error) {
    console.error("[slack-notify] Could not load tracked approval messages:", error);
    return;
  }
  if (!tracked || tracked.length === 0) return;

  const emoji = approved ? "✅" : "❌";
  const statusText = approved ? "Approved" : "Rejected";
  const text = `${employeeName}'s ${typeLabel} request (${dateRange}) — ${emoji} ${statusText} by ${deciderName}`;
  const blocks = [
    {
      type: "section",
      text: { type: "mrkdwn", text: `*${typeLabel} Request — ${employeeName}*` },
    },
    {
      type: "section",
      fields: [
        { type: "mrkdwn", text: `*Date/Time:*\n${dateRange}` },
        { type: "mrkdwn", text: `*Status:*\n${emoji} *${statusText}*` },
        { type: "mrkdwn", text: `*${statusText} by:*\n${deciderName}` },
        {
          type: "mrkdwn",
          text: `*At:*\n${new Date().toLocaleString("en-US", { timeZone: "America/New_York" })}`,
        },
      ],
    },
    { type: "divider" },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: `${emoji} Decided in the app. No further action needed.`,
        },
      ],
    },
  ];

  for (const msg of tracked) {
    if (!msg.slack_message_ts || !msg.slack_channel_or_dm_id) continue;
    if (testMode) {
      console.log(`[TEST MODE] Would close out message ${msg.slack_message_ts}`);
    } else {
      const res = await fetch("https://slack.com/api/chat.update", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          channel: msg.slack_channel_or_dm_id,
          ts: msg.slack_message_ts,
          text,
          blocks,
        }),
      });
      const data = await res.json();
      if (!data.ok) {
        console.error("[slack-notify] chat.update failed:", data.error);
        continue;
      }
    }
    await supabase.from("slack_message_tracking").update({ current_state: "handled" }).eq("id", msg.id);
  }
}
