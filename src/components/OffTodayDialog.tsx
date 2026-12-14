import { useState } from "react";
import { format } from "date-fns";
import { CheckCircle2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import RequestSummary from "@/components/RequestSummary";
import PartDayTimes from "@/components/PartDayTimes";
import { calculateWorkingHours } from "@/lib/workingHours";
import { submitTimeOff } from "@/lib/submitTimeOff";
import type { Tables } from "@/integrations/supabase/types";

/**
 * "I'm off today": one short pop-up instead of a phone call. Saves a request for
 * today exactly like New Request (New Request is still there for other days).
 */

type Length = "full" | "am" | "pm" | "part";

const ACTIVE = ["approved", "pending_approval", "cancel_requested"];

interface OffTodayDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  userId: string;
  requests: Tables<"time_off_requests">[];
  onSent: () => void;
}

export default function OffTodayDialog({ open, onOpenChange, userId, requests, onSent }: OffTodayDialogProps) {
  const [type, setType] = useState<"sick" | "vacation">("sick");
  const [len, setLen] = useState<Length>("full");
  const [startTime, setStartTime] = useState("");
  const [endTime, setEndTime] = useState("");
  const [note, setNote] = useState("");
  const [ack, setAck] = useState(false);
  const [errors, setErrors] = useState<{ time?: string; note?: string; form?: string }>({});
  const [sending, setSending] = useState(false);

  const now = new Date();
  const today = format(now, "yyyy-MM-dd");
  const vac = type === "vacation";

  // Any change clears the errors, like the rest of the form.
  const change = <T,>(set: (v: T) => void) => (v: T) => {
    set(v);
    setErrors({});
  };

  const send = async () => {
    const errs: typeof errors = {};
    if (len === "part" && (!startTime || !endTime || calculateWorkingHours(startTime, endTime) <= 0)) {
      errs.time = "Pick a start time and a later end time.";
    }
    if (vac && !note.trim()) errs.note = "Please provide a reason for your vacation request.";
    const already = requests.some((r) => {
      if (!ACTIVE.includes(r.status as string)) return false;
      const start = r.start_date || r.sick_date;
      const end = r.end_date || start;
      return !!start && !!end && start <= today && end >= today;
    });
    if (already) errs.form = "You already have time off logged for today. Open it in My Requests to change it.";
    else if (!ack) errs.form = "You must acknowledge the policy before submitting.";
    setErrors(errs);
    if (Object.keys(errs).length) return;

    setSending(true);
    const { error } = await submitTimeOff({
      userId,
      type,
      startDate: today,
      endDate: today,
      startPortion: len === "pm" ? "pm" : "full",
      endPortion: len === "am" ? "am" : "full",
      startTime: len === "part" ? startTime : undefined,
      endTime: len === "part" ? endTime : undefined,
      note: note.trim(),
    });
    setSending(false);
    if (error) {
      toast.error("Failed to submit: " + error);
      return;
    }
    setType("sick");
    setLen("full");
    setStartTime("");
    setEndTime("");
    setNote("");
    setAck(false);
    onOpenChange(false);
    toast.success(vac ? "Sent to your managers to approve." : "Sick day recorded. Your managers were told in Slack.");
    onSent();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[calc(100%-2rem)] grid-cols-1 max-h-[calc(100dvh-2rem)] overflow-y-auto p-4 sm:p-6">
        <DialogHeader className="px-6 sm:px-0 sm:pr-6 min-w-0">
          <DialogTitle>I'm off today</DialogTitle>
          <DialogDescription>
            {format(now, "EEEE, MMMM d")}. Log it here instead of calling. Your managers get a Slack message right away.
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="space-y-2 min-w-0">
            <Label htmlFor="offType">Type</Label>
            <Select value={type} onValueChange={change((v: string) => setType(v as "sick" | "vacation"))}>
              <SelectTrigger id="offType"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="sick">Sick Day</SelectItem>
                <SelectItem value="vacation">Vacation</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-2 min-w-0">
            <Label htmlFor="offLen">How long</Label>
            <Select value={len} onValueChange={change((v: string) => setLen(v as Length))}>
              <SelectTrigger id="offLen"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="full">Full day</SelectItem>
                <SelectItem value="am">Morning</SelectItem>
                <SelectItem value="pm">Afternoon</SelectItem>
                <SelectItem value="part">Part of the day</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

        {len === "part" && (
          <PartDayTimes
            idPrefix="off"
            from={startTime}
            to={endTime}
            onFromChange={change(setStartTime)}
            onToChange={change(setEndTime)}
            error={errors.time}
          />
        )}

        <div className="space-y-2 min-w-0">
          <Label htmlFor="offNote">{vac ? "Reason" : "Note (optional)"}</Label>
          <Textarea
            id="offNote"
            rows={2}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={vac ? "Please provide a reason for your request..." : "Any details..."}
          />
          {errors.note && <p className="text-sm text-destructive">{errors.note}</p>}
        </div>

        <RequestSummary
          requestType={type}
          startDate={today}
          endDate={today}
          startDayPortion={len === "pm" ? "pm" : "full"}
          endDayPortion={len === "am" ? "am" : "full"}
          partOfDay={len === "part"}
          startTime={startTime}
          endTime={endTime}
        >
          <p className="text-xs text-muted-foreground mt-1">
            {vac
              ? "Goes to your managers to approve. They get it in Slack with Approve and Reject buttons."
              : "Recorded right away. Your managers get a Slack message, so there's no need to call."}
          </p>
        </RequestSummary>

        <div className="ui-well flex items-start gap-3 p-3">
          <Checkbox id="offAck" checked={ack} onCheckedChange={(c) => { setAck(c === true); setErrors((e) => ({ ...e, form: undefined })); }} />
          <Label htmlFor="offAck" className="text-sm leading-snug cursor-pointer">
            I have read and understand the policy
          </Label>
        </div>
        {errors.form && <p className="text-sm text-destructive">{errors.form}</p>}

        <DialogFooter className="gap-2">
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button onClick={send} disabled={sending}>
            <CheckCircle2 className="h-4 w-4 mr-2" />
            {sending ? "Sending..." : "Send"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
