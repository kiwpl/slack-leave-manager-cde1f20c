import { useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { Switch } from "@/components/ui/switch";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { toast } from "sonner";

/**
 * Admin Settings card for the ServiceM8 clock-on check. The servicem8-check edge
 * function does the work every working morning; this card turns it on or off and
 * shows who is checked (same email in ServiceM8 as in the app).
 */

function joinAnd(list: string[]): string {
  return list.length <= 1 ? list.join("") : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
}

export default function ServiceM8CheckCard() {
  const [enabled, setEnabled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [people, setPeople] = useState<{ checked: string[]; notFound: string[] } | null>(null);
  const [peopleError, setPeopleError] = useState("");

  useEffect(() => {
    supabase
      .from("app_settings")
      .select("value")
      .eq("key", "servicem8_check_enabled")
      .maybeSingle()
      .then(({ data }) => {
        setEnabled(data?.value === "true");
        setLoading(false);
      });
    supabase.functions.invoke("servicem8-check", { body: { action: "people" } }).then(({ data, error }) => {
      if (error) {
        setPeopleError("The ServiceM8 check isn't set up on the server yet. Ask Lovable to deploy the servicem8-check edge function.");
      } else if (!data?.ok) {
        setPeopleError(data?.error || "Could not reach ServiceM8.");
      } else {
        setPeople({ checked: data.checked ?? [], notFound: data.notFound ?? [] });
      }
    });
  }, []);

  const toggle = async (on: boolean) => {
    setEnabled(on);
    const now = new Date().toISOString();
    const rows = [{ key: "servicem8_check_enabled", value: String(on), updated_at: now }];
    // The Vacation button in the Slack alert opens the app at this address.
    if (on) rows.push({ key: "app_url", value: window.location.origin, updated_at: now });
    const { error } = await supabase.from("app_settings").upsert(rows, { onConflict: "key" });
    if (error) {
      setEnabled(!on);
      toast.error("Failed to save: " + error.message);
    } else {
      toast.success(on ? "ServiceM8 check is on." : "ServiceM8 check is off. Nobody gets missing-day alerts.");
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">ServiceM8 check</CardTitle>
        <CardDescription>
          Every working morning at 9:00 AM, find the day before's missing days: no clock-on in ServiceM8 and nothing logged here
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {loading ? (
          <p className="text-sm text-muted-foreground">Loading...</p>
        ) : (
          <>
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-sm font-medium text-foreground">Check ServiceM8 clock-ons</p>
                <p className="text-xs text-muted-foreground">
                  The person gets a Slack reminder every working morning until they answer. Managers and admins see
                  missing days on the Manager View. Weekends and stat holidays are skipped.
                </p>
              </div>
              <Switch checked={enabled} onCheckedChange={toggle} aria-label="Check ServiceM8 clock-ons" />
            </div>
            {peopleError ? (
              <p className="text-sm text-destructive">{peopleError}</p>
            ) : !people ? (
              <p className="text-sm text-muted-foreground">Loading...</p>
            ) : (
              <>
                <div className="space-y-1">
                  <p className="text-sm font-medium leading-none">Checked ({people.checked.length})</p>
                  <p className="text-sm text-foreground">{people.checked.length ? joinAnd(people.checked) : "Nobody."}</p>
                </div>
                <div className="space-y-1">
                  <p className="text-sm font-medium leading-none">Not found in ServiceM8 ({people.notFound.length})</p>
                  <p className="text-sm text-muted-foreground">
                    {people.notFound.length
                      ? `${joinAnd(people.notFound)}. They aren't checked. To check someone, use the same email in ServiceM8 as here.`
                      : "Nobody."}
                  </p>
                </div>
              </>
            )}
            <p className="text-xs text-muted-foreground">
              The ServiceM8 API key is set in environment secrets. The app only reads clock-on times; it never changes
              anything in ServiceM8.
            </p>
          </>
        )}
      </CardContent>
    </Card>
  );
}
