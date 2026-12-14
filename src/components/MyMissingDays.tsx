import { useState } from "react";
import { format, parseISO } from "date-fns";
import { CheckCircle2, Info } from "lucide-react";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

/**
 * Time Off page: one card per missing day (a working day with no clock-on in
 * ServiceM8 and nothing logged), until it's answered. The same answers as the
 * buttons in the Slack alert; they go to the servicem8-check edge function.
 */

export interface MissingDay {
  id: string;
  day: string;
  status: string; // open | claim | off
  decided_by_name: string | null;
}

/** "Tuesday, November 10" */
export function dayLong(day: string): string {
  return format(parseISO(day), "EEEE, MMMM d");
}

interface MyMissingDaysProps {
  days: MissingDay[];
  /** The day New Request was opened for from a card or the Slack Vacation button. */
  vacFor: string;
  /** One-time thank-you after the last missing day is answered. */
  thanks: string;
  onVacation: (day: string) => void;
  onAnswered: (answer: "sick" | "work", day: string) => void;
}

export default function MyMissingDays({ days, vacFor, thanks, onVacation, onAnswered }: MyMissingDaysProps) {
  const [busy, setBusy] = useState("");

  const answer = async (row: MissingDay, kind: "sick" | "work") => {
    setBusy(row.id);
    const { data, error } = await supabase.functions.invoke("servicem8-check", {
      body: { action: "answer", id: row.id, answer: kind },
    });
    setBusy("");
    if (error || !data?.ok) {
      toast.error(data?.error || "Could not send your answer. Please try again.");
      return;
    }
    toast.success(kind === "sick" ? "Logged as a sick day. Your managers can see it." : "Sent to your managers to confirm.");
    onAnswered(kind, row.day);
  };

  if (days.length === 0) {
    if (!thanks) return null;
    return (
      <Card>
        <CardContent className="p-6 flex items-start gap-3">
          <CheckCircle2 className="h-5 w-5 shrink-0 text-success" />
          <p className="text-sm text-foreground">{thanks}</p>
        </CardContent>
      </Card>
    );
  }

  return (
    <>
      {days.map((row) => (
        <Card key={row.id}>
          <CardHeader className="pb-3">
            <CardTitle className="text-base">No clock-on on {dayLong(row.day)}</CardTitle>
            <CardDescription>ServiceM8 has no clock-on for you that day, and nothing is logged here.</CardDescription>
          </CardHeader>
          {row.status === "claim" ? (
            <CardContent>
              <p className="text-sm text-foreground">You said you were at work. A manager will confirm it.</p>
            </CardContent>
          ) : (
            <CardContent className="space-y-4">
              {vacFor === row.day ? (
                <Alert className="border-primary/30 bg-primary/5">
                  <Info className="h-4 w-4" />
                  <AlertDescription>
                    Add a reason in New Request below and tap <strong>Submit</strong>.
                  </AlertDescription>
                </Alert>
              ) : row.status === "off" ? (
                <Alert className="border-primary/30 bg-primary/5">
                  <Info className="h-4 w-4" />
                  <AlertDescription>
                    {row.decided_by_name || "A manager"} says you were off that day. Log it as a sick day or vacation.
                  </AlertDescription>
                </Alert>
              ) : (
                <p className="text-sm text-foreground">What was it?</p>
              )}
              <div className="flex flex-col sm:flex-row gap-2">
                <Button className="sm:flex-1" disabled={!!busy} onClick={() => answer(row, "sick")}>
                  Sick day
                </Button>
                <Button variant="outline" className="sm:flex-1" disabled={!!busy} onClick={() => onVacation(row.day)}>
                  Vacation
                </Button>
                {row.status !== "off" && (
                  <Button variant="outline" className="sm:flex-1" disabled={!!busy} onClick={() => answer(row, "work")}>
                    I was at work
                  </Button>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                You'll get a reminder in Slack every working morning until you answer.
              </p>
            </CardContent>
          )}
        </Card>
      ))}
    </>
  );
}
