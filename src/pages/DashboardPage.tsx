import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/contexts/AuthContext";
import AppLayout from "@/components/AppLayout";
import PolicyDisplay from "@/components/PolicyDisplay";
import StatusBadge from "@/components/StatusBadge";
import RequestSummary, { countBusinessDays, calcTotal } from "@/components/RequestSummary";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { toast } from "sonner";
import { format } from "date-fns";
import { AlertCircle, AlertTriangle, Plus, ChevronDown, ChevronUp, Clock, CalendarX } from "lucide-react";
import type { Tables } from "@/integrations/supabase/types";
import { isWithin30Days } from "@/lib/specialApproval";
import SpecialApprovalBadge from "@/components/SpecialApprovalBadge";
import TimeOffSummaryCard, { dayAmounts, fmtDays, yearTotals } from "@/components/TimeOffSummaryCard";
import TeamLimitsAlert, { useTeamLimitCheck } from "@/components/TeamLimitsAlert";
import PartDayTimes from "@/components/PartDayTimes";
import OffTodayDialog from "@/components/OffTodayDialog";
import MyMissingDays, { dayLong, type MissingDay } from "@/components/MyMissingDays";
import { submitTimeOff } from "@/lib/submitTimeOff";
import { calculateWorkingHours, formatHours } from "@/lib/workingHours";

type Request = Tables<"time_off_requests">;

interface FlexRequest {
  id: string;
  date_off: string;
  start_time: string;
  end_time: string;
  total_hours: number;
  status: string;
  submitted_at: string;
}

type DisplayItem = 
  | { kind: "time_off"; data: Request }
  | { kind: "flexible"; data: FlexRequest };

export default function DashboardPage() {
  const { user, profile, hasAnyRole } = useAuth();
  const [requests, setRequests] = useState<Request[]>([]);
  const [flexRequests, setFlexRequests] = useState<FlexRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [showAll, setShowAll] = useState(false);

  // Form state
  const [requestType, setRequestType] = useState<"vacation" | "sick" | "">("");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [note, setNote] = useState("");
  const [startHalfDay, setStartHalfDay] = useState(false);
  const [endHalfDay, setEndHalfDay] = useState(false);
  const [policyAcknowledged, setPolicyAcknowledged] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  // Part of the day (one-day requests only): From and To times.
  const [partDay, setPartDay] = useState(false);
  const [partStart, setPartStart] = useState("");
  const [partEnd, setPartEnd] = useState("");

  const [offTodayOpen, setOffTodayOpen] = useState(false);
  // ServiceM8 check: working days with no clock-on and nothing logged.
  const [missingDays, setMissingDays] = useState<MissingDay[]>([]);
  const [vacFor, setVacFor] = useState("");
  const [thanks, setThanks] = useState("");
  const [searchParams, setSearchParams] = useSearchParams();

  const today = format(new Date(), "yyyy-MM-dd");
  const hasSlackId = !!profile?.slack_user_id;
  const isOneDay = !!startDate && startDate === (endDate || startDate);

  // Blocked dates and how full the team is (vacation only).
  const limitCheck = useTeamLimitCheck(
    requestType === "vacation" ? startDate : "",
    requestType === "vacation" ? endDate : ""
  );

  // A single day can't be both a morning off and an afternoon off.
  useEffect(() => {
    if (isOneDay && startHalfDay && endHalfDay) setStartHalfDay(false);
  }, [startDate, endDate]);

  // Part of the day is only for a one-day request.
  useEffect(() => {
    if (!isOneDay && partDay) setPartDay(false);
  }, [isOneDay]);

  const fetchRequests = () => {
    if (!user) return;
    Promise.all([
      supabase
        .from("time_off_requests")
        .select("*")
        .eq("employee_id", user.id)
        .order("submitted_at", { ascending: false }),
      supabase
        .from("flexible_time_requests")
        .select("id, date_off, start_time, end_time, total_hours, status, submitted_at")
        .eq("employee_id", user.id)
        .order("submitted_at", { ascending: false }),
    ]).then(([timeOffRes, flexRes]) => {
      setRequests(timeOffRes.data || []);
      setFlexRequests((flexRes.data || []) as FlexRequest[]);
      setLoading(false);
    });
  };

  const fetchMissingDays = async () => {
    if (!user) return;
    const { data: setting } = await supabase
      .from("app_settings")
      .select("value")
      .eq("key", "servicem8_check_enabled")
      .maybeSingle();
    if (setting?.value !== "true") {
      setMissingDays([]);
      return;
    }
    const { data } = await supabase
      .from("missing_days")
      .select("id, day, status, decided_by_name")
      .eq("employee_id", user.id)
      .in("status", ["open", "claim", "off"])
      .order("day");
    setMissingDays((data ?? []) as MissingDay[]);
  };

  useEffect(() => { fetchRequests(); fetchMissingDays(); }, [user]);

  // Vacation for a missing day: New Request opens with that day filled in
  // (vacation needs a reason). From a card here, or the Slack alert's Vacation button.
  const openVacationFor = (day: string) => {
    setThanks("");
    setVacFor(day);
    setRequestType("vacation");
    setStartDate(day);
    setEndDate(day);
    setStartHalfDay(false);
    setEndHalfDay(false);
    setPartDay(false);
    setPartStart("");
    setPartEnd("");
    setNote("");
    setPolicyAcknowledged(false);
    setErrors({});
    setShowForm(true);
    setTimeout(() => document.getElementById("newRequestCard")?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
  };

  useEffect(() => {
    const day = searchParams.get("vacation");
    if (!day) return;
    if (/^\d{4}-\d{2}-\d{2}$/.test(day)) openVacationFor(day);
    setSearchParams({}, { replace: true });
  }, [searchParams]);

  const handleMissingAnswered = (answer: "sick" | "work", day: string) => {
    if (answer === "sick") {
      setThanks(`Logged ${dayLong(day)} as a sick day. Thanks.`);
      fetchRequests();
    } else {
      setThanks("");
    }
    fetchMissingDays();
  };

  // A missing day that a request now covers isn't missing any more.
  const coversDay = (day: string) =>
    requests.some((r) => {
      if (!["approved", "pending_approval", "cancel_requested"].includes(r.status as string)) return false;
      const start = r.start_date || r.sick_date;
      const end = r.end_date || start;
      return !!start && !!end && start <= day && end >= day;
    });
  const visibleMissing = missingDays.filter((m) => !coversDay(m.day));

  const validate = () => {
    const newErrors: Record<string, string> = {};
    if (!requestType) newErrors.requestType = "Please select a request type.";
    if (!startDate) newErrors.startDate = "Start date is required.";

    if (requestType === "vacation") {
      if (!endDate) newErrors.endDate = "End date is required.";
      if (startDate && endDate && startDate > endDate) {
        newErrors.endDate = "End date must be on or after start date.";
      }
      if (!note.trim()) newErrors.note = "Please provide a reason for your vacation request.";
      if (limitCheck.mode === "block" && limitCheck.hasIssues && !newErrors.endDate) {
        newErrors.endDate = "These dates are blocked or the team is full. Pick other dates.";
      }
    }

    if (requestType === "sick") {
      if (startDate && startDate > today) {
        newErrors.startDate = "Future sick days cannot be submitted. Please submit a vacation request or contact your manager.";
      }
      const effectiveEnd = endDate || startDate;
      if (effectiveEnd && effectiveEnd > today) {
        newErrors.endDate = "Sick day end date cannot be in the future.";
      }
    }

    if (partDay && isOneDay) {
      if (!partStart || !partEnd) newErrors.part = "Pick a start and end time.";
      else if (calculateWorkingHours(partStart, partEnd) <= 0) newErrors.part = "End time must be after start time.";
    }

    if (!policyAcknowledged) {
      newErrors.policy = "You must acknowledge the policy before submitting.";
    }
    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const resetForm = () => {
    setRequestType("");
    setStartDate("");
    setEndDate("");
    setNote("");
    setStartHalfDay(false);
    setEndHalfDay(false);
    setPartDay(false);
    setPartStart("");
    setPartEnd("");
    setPolicyAcknowledged(false);
    setErrors({});
    setShowForm(false);
    setVacFor("");
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!validate() || !user) return;

    setSubmitting(true);
    const isSickDay = requestType === "sick";
    const effectiveEnd = endDate || startDate;
    const partOfDay = partDay && isOneDay;

    const { error } = await submitTimeOff({
      userId: user.id,
      type: requestType as "vacation" | "sick",
      startDate,
      endDate: effectiveEnd,
      startPortion: startHalfDay ? "pm" : "full",
      endPortion: endHalfDay ? "am" : "full",
      startTime: partOfDay ? partStart : undefined,
      endTime: partOfDay ? partEnd : undefined,
      note,
    });

    if (error) {
      toast.error("Failed to submit: " + error);
      setSubmitting(false);
      return;
    }

    toast.success(isSickDay ? "Sick day recorded and auto-approved." : "Vacation request submitted for approval.");

    // A missing day this request covers comes off the list, and its Slack alert says so.
    const covered = visibleMissing.filter((m) => m.day >= startDate && m.day <= effectiveEnd);
    if (covered.length) {
      const d = dayLong(covered[0].day);
      setThanks(isSickDay ? `Logged ${d} as a sick day. Thanks.` : `Vacation request sent for ${d}. It's off your missing days.`);
      supabase.functions.invoke("servicem8-check", { body: { action: "sync_mine" } }).then(() => fetchMissingDays());
    }

    resetForm();
    fetchRequests();
    setSubmitting(false);
  };

  const startDayPortion = startHalfDay ? "pm" : "full";
  const endDayPortion = endHalfDay ? "am" : "full";

  // Merge time-off and flexible requests into a single sorted list
  const allItems: DisplayItem[] = [
    ...requests.map((r): DisplayItem => ({ kind: "time_off", data: r })),
    ...flexRequests.map((r): DisplayItem => ({ kind: "flexible", data: r })),
  ].sort((a, b) => {
    const aDate = a.kind === "time_off" ? a.data.submitted_at : a.data.submitted_at;
    const bDate = b.kind === "time_off" ? b.data.submitted_at : b.data.submitted_at;
    return new Date(bDate).getTime() - new Date(aDate).getTime();
  });

  const displayedItems = showAll ? allItems : allItems.slice(0, 5);

  const formatRequestDates = (req: Request) => {
    // Part of the day, like Flexible Time rows.
    if (req.start_time && req.end_time) {
      return `${req.start_date} · ${req.start_time.slice(0, 5)}–${req.end_time.slice(0, 5)} (${formatHours(Number(req.hours ?? 0))})`;
    }
    const startP = (req as any).start_day_portion || "full";
    const endP = req.end_day_portion || "full";
    const startSuffix = startP === "pm" ? " (afternoon)" : "";
    const endSuffix = endP === "am" ? " (morning)" : "";

    if (req.request_type === "vacation") {
      if (req.start_date === req.end_date || !req.end_date) {
        if (startP === "pm") return `Afternoon off · ${req.start_date}`;
        if (endP === "am") return `Morning off · ${req.start_date}`;
        return req.start_date;
      }
      return `${req.start_date}${startSuffix} → ${req.end_date}${endSuffix}`;
    }
    if (req.start_date && req.end_date && req.start_date !== req.end_date) {
      return `${req.start_date}${startSuffix} → ${req.end_date}${endSuffix}`;
    }
    if (startP === "pm") return `Afternoon · ${req.sick_date || req.start_date}`;
    if (endP === "am") return `Morning · ${req.sick_date || req.start_date}`;
    return req.sick_date || req.start_date;
  };

  const formatFlexDates = (req: FlexRequest) => {
    const st = req.start_time.replace(/:\d{2}$/, "");
    const et = req.end_time.replace(/:\d{2}$/, "");
    return `${req.date_off} · ${st}–${et} (${req.total_hours}h)`;
  };

  return (
    <AppLayout>
      <div className="max-w-2xl mx-auto space-y-6">
        {/* Slack ID warning */}
        {profile && !hasSlackId && (
          <Alert variant="destructive">
            <AlertCircle className="h-4 w-4" />
            <AlertDescription>
              Your Slack ID is not set up. Please contact your <strong>Office Manager</strong> to get this configured before submitting requests.
            </AlertDescription>
          </Alert>
        )}

        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-2xl font-bold text-foreground">Time Off</h1>
          <div className="flex flex-wrap gap-2">
            {hasSlackId && (
              <>
                <Button onClick={() => setOffTodayOpen(true)} variant="outline" size="sm">
                  <CalendarX className="h-4 w-4 mr-1" /> I'm off today
                </Button>
                <Button onClick={() => (showForm ? resetForm() : setShowForm(true))} variant={showForm ? "outline" : "default"} size="sm">
                  {showForm ? <>Cancel</> : <><Plus className="h-4 w-4 mr-1" /> New Request</>}
                </Button>
                <Button asChild variant="outline" size="sm">
                  <a href="/submit-flexible-time">
                    <Clock className="h-4 w-4 mr-1" /> Flexible Time
                  </a>
                </Button>
              </>
            )}
          </div>
        </div>

        {/* Vacation, sick days and flexible time this year */}
        {!loading && <TimeOffSummaryCard requests={requests} flexRequests={flexRequests} today={today} />}

        {/* Missing days from the ServiceM8 check, until answered */}
        {!loading && (
          <MyMissingDays
            days={visibleMissing}
            vacFor={vacFor}
            thanks={thanks}
            onVacation={openVacationFor}
            onAnswered={handleMissingAnswered}
          />
        )}

        {/* Submit form */}
        {showForm && (
          <>
            <PolicyDisplay />
            <Card id="newRequestCard">
              <CardHeader className="pb-3">
                <CardTitle className="text-base">New Request</CardTitle>
              </CardHeader>
              <CardContent>
                <form onSubmit={handleSubmit} className="space-y-4">
                  {/* Type */}
                  <div className="space-y-2">
                    <Label>Type</Label>
                    <Select value={requestType} onValueChange={(v) => setRequestType(v as any)}>
                      <SelectTrigger><SelectValue placeholder="Select type..." /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="vacation">Vacation</SelectItem>
                        <SelectItem value="sick">Sick Day</SelectItem>
                      </SelectContent>
                    </Select>
                    {errors.requestType && <p className="text-sm text-destructive">{errors.requestType}</p>}
                  </div>

                  {requestType && (
                    <>
                      {/* Dates */}
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                        <div className="space-y-2">
                          <Label>Start Date</Label>
                          <Input
                            type="date"
                            value={startDate}
                            onChange={(e) => {
                              setStartDate(e.target.value);
                              if (!endDate || endDate < e.target.value) setEndDate(e.target.value);
                            }}
                            max={requestType === "sick" ? today : undefined}
                          />
                          {errors.startDate && <p className="text-sm text-destructive">{errors.startDate}</p>}
                        </div>
                        <div className="space-y-2">
                          <Label>End Date</Label>
                          <Input
                            type="date"
                            value={endDate}
                            onChange={(e) => setEndDate(e.target.value)}
                            min={startDate || undefined}
                            max={requestType === "sick" ? today : undefined}
                          />
                          {errors.endDate && <p className="text-sm text-destructive">{errors.endDate}</p>}
                        </div>
                      </div>

                      {/* Half day toggles */}
                      <div className="space-y-3">
                        <div className="flex items-center gap-3">
                          <Checkbox id="startHalfDay" checked={startHalfDay} onCheckedChange={(c) => { setStartHalfDay(c === true); if (c === true) setPartDay(false); if (c === true && isOneDay) setEndHalfDay(false); }} />
                          <Label htmlFor="startHalfDay" className="text-sm cursor-pointer">Half day on first day (afternoon off)</Label>
                        </div>
                        <div className="flex items-center gap-3">
                          <Checkbox id="endHalfDay" checked={endHalfDay} onCheckedChange={(c) => { setEndHalfDay(c === true); if (c === true) setPartDay(false); if (c === true && isOneDay) setStartHalfDay(false); }} />
                          <Label htmlFor="endHalfDay" className="text-sm cursor-pointer">Half day on last day (morning off)</Label>
                        </div>
                        {isOneDay && (
                          <div className="flex items-center gap-3">
                            <Checkbox
                              id="partDay"
                              checked={partDay}
                              onCheckedChange={(c) => {
                                setPartDay(c === true);
                                if (c === true) { setStartHalfDay(false); setEndHalfDay(false); }
                                setErrors((e) => ({ ...e, part: "" }));
                              }}
                            />
                            <Label htmlFor="partDay" className="text-sm cursor-pointer">Part of the day (pick the times)</Label>
                          </div>
                        )}
                      </div>

                      {/* Part of the day: From and To */}
                      {partDay && isOneDay && (
                        <PartDayTimes
                          idPrefix="part"
                          from={partStart}
                          to={partEnd}
                          onFromChange={(v) => { setPartStart(v); setErrors((e) => ({ ...e, part: "" })); }}
                          onToChange={(v) => { setPartEnd(v); setErrors((e) => ({ ...e, part: "" })); }}
                          error={errors.part}
                        />
                      )}

                      {/* Summary */}
                      <RequestSummary
                        requestType={requestType}
                        startDate={startDate}
                        endDate={endDate}
                        startDayPortion={startDayPortion}
                        endDayPortion={endDayPortion}
                        partOfDay={partDay && isOneDay}
                        startTime={partStart}
                        endTime={partEnd}
                      />

                      {/* Running total for the year this request starts in */}
                      {requestType === "vacation" && !partDay && startDate && endDate && startDate <= endDate && (() => {
                        const year = Number(startDate.slice(0, 4));
                        const thisRequest = dayAmounts(startDate, endDate, startDayPortion, endDayPortion)
                          .filter((d) => d.date.startsWith(`${year}-`))
                          .reduce((sum, d) => sum + d.amount, 0);
                        if (!thisRequest) return null;
                        const t = yearTotals(requests, year, today);
                        const after = t.used + t.booked + t.waiting + thisRequest;
                        return (
                          <p className="text-sm text-muted-foreground">
                            With this request, your vacation in {year} comes to{" "}
                            <strong className="text-foreground">{fmtDays(after)} {after === 1 ? "day" : "days"}</strong>.
                          </p>
                        );
                      })()}

                      {/* Blocked dates / team limit */}
                      {requestType === "vacation" && <TeamLimitsAlert check={limitCheck} />}

                      {requestType === "vacation" && startDate && endDate && (() => {
                        const biz = countBusinessDays(startDate, endDate);
                        const total = calcTotal(biz, startDayPortion, endDayPortion, startDate === endDate);
                        return total > 10 ? (
                          <Alert className="border-yellow-500/50 bg-yellow-50 dark:bg-yellow-950/20">
                            <AlertTriangle className="h-4 w-4 text-yellow-600" />
                            <AlertDescription className="text-yellow-800 dark:text-yellow-200">
                              This request exceeds 10 business days and will require <strong>special approval</strong> from management.
                            </AlertDescription>
                          </Alert>
                        ) : null;
                      })()}

                      {requestType === "vacation" && !partDay && startDate && isWithin30Days(startDate) && (
                        <Alert className="border-yellow-500/50 bg-yellow-50 dark:bg-yellow-950/20">
                          <AlertTriangle className="h-4 w-4 text-yellow-600" />
                          <AlertDescription className="text-yellow-800 dark:text-yellow-200">
                            This vacation is within the next 30 days and requires special approval. It may be declined if coverage is limited.
                          </AlertDescription>
                        </Alert>
                      )}

                      {/* Note / Reason */}
                      <div className="space-y-2">
                        <Label>{requestType === "vacation" ? "Reason" : "Note (optional)"}</Label>
                        <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder={requestType === "vacation" ? "Please provide a reason for your request..." : "Any details..."} rows={2} />
                        {errors.note && <p className="text-sm text-destructive">{errors.note}</p>}
                      </div>

                      {/* Policy ack */}
                      <div className="ui-well flex items-start gap-3 p-3">
                        <Checkbox id="policyAck" checked={policyAcknowledged} onCheckedChange={(c) => setPolicyAcknowledged(c === true)} />
                        <Label htmlFor="policyAck" className="text-sm leading-snug cursor-pointer">
                          I have read and understand the policy
                        </Label>
                      </div>
                      {errors.policy && <p className="text-sm text-destructive">{errors.policy}</p>}

                      <Button type="submit" className="w-full" disabled={submitting}>
                        {submitting ? "Submitting..." : "Submit"}
                      </Button>
                    </>
                  )}
                </form>
              </CardContent>
            </Card>
          </>
        )}

        {/* Request list */}
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base">My Requests</CardTitle>
          </CardHeader>
          <CardContent>
            {loading ? (
              <p className="text-sm text-muted-foreground">Loading...</p>
            ) : allItems.length === 0 ? (
              <p className="text-sm text-muted-foreground">No requests yet.</p>
            ) : (
              <div className="ui-list">
                {displayedItems.map((item) => {
                  if (item.kind === "flexible") {
                    const req = item.data;
                    return (
                      <Link
                        key={req.id}
                        to={`/flexible-time/${req.id}`}
                        className="ui-row flex items-start md:items-center justify-between gap-3"
                      >
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mb-0.5">
                            <span className="font-medium text-sm text-foreground">
                              <Clock className="h-3.5 w-3.5 inline mr-1" />
                              Flexible Time
                            </span>
                            <StatusBadge status={req.status} />
                          </div>
                          <p className="text-xs text-muted-foreground">{formatFlexDates(req)}</p>
                        </div>
                        <span className="text-xs text-muted-foreground shrink-0">
                          {new Date(req.submitted_at).toLocaleDateString()}
                        </span>
                      </Link>
                    );
                  }
                  const req = item.data;
                  return (
                    <Link
                      key={req.id}
                      to={`/requests/${req.id}`}
                      className="ui-row flex items-start md:items-center justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mb-0.5">
                          <span className="font-medium text-sm text-foreground capitalize">
                            {req.request_type === "vacation" ? "Vacation" : "Sick Day"}
                          </span>
                          <StatusBadge status={req.status} approvalSource={req.approval_source} />
                          {(req as any).requires_special_approval && <SpecialApprovalBadge />}
                        </div>
                        <p className="text-xs text-muted-foreground">{formatRequestDates(req)}</p>
                      </div>
                      <span className="text-xs text-muted-foreground shrink-0">
                        {new Date(req.submitted_at).toLocaleDateString()}
                      </span>
                    </Link>
                  );
                })}
                {allItems.length > 5 && (
                  <Button variant="ghost" size="sm" className="w-full" onClick={() => setShowAll(!showAll)}>
                    {showAll ? <><ChevronUp className="h-4 w-4 mr-1" /> Show less</> : <><ChevronDown className="h-4 w-4 mr-1" /> Show all {allItems.length} requests</>}
                  </Button>
                )}
              </div>
            )}
          </CardContent>
        </Card>

        {user && (
          <OffTodayDialog
            open={offTodayOpen}
            onOpenChange={setOffTodayOpen}
            userId={user.id}
            requests={requests}
            onSent={fetchRequests}
          />
        )}
      </div>
    </AppLayout>
  );
}
