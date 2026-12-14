import { useEffect, useState } from "react";
import { format, parseISO } from "date-fns";
import { CheckCircle2 } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";

/**
 * Manager View: working days with no clock-on in ServiceM8 and nothing logged
 * (the servicem8-check edge function finds them every working morning). The
 * person gets the Slack reminders; this card only shows who still owes an answer.
 */

interface MissingRow {
  id: string;
  name: string;
  day: string;
  status: string;
  reminders: number;
}

// A request with one of these statuses covers the day.
const ACTIVE = ["approved", "pending_approval", "cancel_requested"] as const;

function initials(name: string): string {
  return name
    .split(" ")
    .filter(Boolean)
    .map((w) => w[0])
    .join("")
    .slice(0, 3)
    .toUpperCase();
}

export default function MissingDaysCard() {
  const [checkOn, setCheckOn] = useState<boolean | null>(null);
  const [rows, setRows] = useState<MissingRow[] | null>(null);
  const [loadError, setLoadError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      const { data: setting } = await supabase
        .from("app_settings")
        .select("value")
        .eq("key", "servicem8_check_enabled")
        .maybeSingle();
      const on = setting?.value === "true";
      if (cancelled) return;
      setCheckOn(on);
      if (!on) return;

      const { data: missing, error } = await supabase
        .from("missing_days")
        .select("id, employee_id, day, status, reminders")
        .in("status", ["open", "claim", "off"])
        .order("day");
      if (error) {
        console.error("Missing days: lookup failed", error);
        if (!cancelled) setLoadError(true);
        return;
      }
      const list = missing ?? [];
      const ids = [...new Set(list.map((m) => m.employee_id))];
      const names = new Map<string, string>();
      let covering: { employee_id: string; start_date: string | null; end_date: string | null; sick_date: string | null }[] = [];
      if (ids.length) {
        const from = list[0].day;
        const to = list[list.length - 1].day;
        const [profilesRes, requestsRes] = await Promise.all([
          supabase.from("profiles").select("id, full_name, email").in("id", ids),
          supabase
            .from("time_off_requests")
            .select("employee_id, start_date, end_date, sick_date")
            .in("employee_id", ids)
            .in("status", [...ACTIVE])
            .or(`and(start_date.lte.${to},end_date.gte.${from}),and(sick_date.gte.${from},sick_date.lte.${to})`),
        ]);
        for (const p of profilesRes.data ?? []) names.set(p.id, p.full_name || p.email);
        covering = requestsRes.data ?? [];
      }
      // Logged since the last check: not missing any more.
      const isCovered = (employeeId: string, day: string) =>
        covering.some((r) => {
          const start = r.start_date || r.sick_date;
          const end = r.end_date || start;
          return r.employee_id === employeeId && !!start && start <= day && !!end && end >= day;
        });
      if (cancelled) return;
      setRows(
        list
          .filter((m) => !isCovered(m.employee_id, m.day))
          .map((m) => ({
            id: m.id,
            name: names.get(m.employee_id) || `Unknown employee (id ${m.employee_id.slice(0, 8)})`,
            day: m.day,
            status: m.status,
            reminders: m.reminders,
          }))
      );
    };
    load();
    return () => { cancelled = true; };
  }, []);

  let body: React.ReactNode;
  if (checkOn === null || (checkOn && rows === null && !loadError)) {
    body = <p className="text-sm text-muted-foreground">Loading...</p>;
  } else if (!checkOn) {
    body = <p className="text-sm text-muted-foreground">The ServiceM8 check is off in Admin Settings.</p>;
  } else if (loadError || !rows) {
    body = <p className="text-sm text-destructive">Could not load missing days. Please refresh to try again.</p>;
  } else if (rows.length === 0) {
    body = (
      <p className="text-sm text-foreground flex items-center gap-2">
        <CheckCircle2 className="h-4 w-4 text-success" />
        No missing days. Everyone who didn't clock on has logged it.
      </p>
    );
  } else {
    body = (
      <>
        <p className="text-sm text-muted-foreground tabular-nums">
          <span className="text-4xl font-bold leading-none tracking-tight text-foreground">{rows.length}</span>{" "}
          missing day{rows.length === 1 ? "" : "s"}
        </p>
        <div className="ui-list">
          {rows.map((r) => {
            const claim = r.status === "claim";
            return (
              <div key={r.id} className="ui-row flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <span
                    title={r.name}
                    className={cn(
                      "h-6 w-6 shrink-0 rounded-full inline-flex items-center justify-center text-[10px] font-semibold",
                      claim ? "bg-muted text-muted-foreground" : "who-dot is-wait"
                    )}
                  >
                    {initials(r.name)}
                  </span>
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-foreground">
                      {r.name} · {format(parseISO(r.day), "EEE, MMM d")}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {claim
                        ? "Says they were at work · confirm in Slack"
                        : `${r.reminders} reminder${r.reminders === 1 ? "" : "s"} so far`}
                    </p>
                  </div>
                </div>
                <Badge variant="outline" className={cn("ui-badge shrink-0", claim ? "is-mute" : "is-wait")}>
                  {claim ? "Says at work" : "Not logged"}
                </Badge>
              </div>
            );
          })}
        </div>
      </>
    );
  }

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">Missing days</CardTitle>
        <CardDescription>
          Working days with no clock-on in ServiceM8 and nothing logged. Each person gets a Slack reminder every
          working morning until they answer, so there's nothing for you to do.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">{body}</CardContent>
    </Card>
  );
}
