import type { ReactNode } from "react";
import { format, parseISO, eachDayOfInterval, addDays } from "date-fns";
import { dayAmounts } from "@/components/TimeOffSummaryCard";
import { holidayLabel, holidayOn, holidaysBetween, isDayOff, isOfficeHalfDay, type Holiday } from "@/lib/holidays";
import { calculateWorkingHours, getLunchOverlapHours, LUNCH_LABEL } from "@/lib/workingHours";

interface RequestSummaryProps {
  requestType: "vacation" | "sick" | "";
  startDate: string;
  endDate: string;
  startDayPortion: "full" | "pm";
  endDayPortion?: "full" | "am";
  /** Part of the day: a one-day request with From and To times. */
  partOfDay?: boolean;
  startTime?: string;
  endTime?: string;
  /** Shown inside the same grey box, under the summary. */
  children?: ReactNode;
}

/** "30 minutes", "1 hour", "1 hour 30 minutes" */
function formatDuration(hours: number): string {
  const total = Math.round(hours * 60);
  const h = Math.floor(total / 60);
  const m = total % 60;
  return [h ? `${h} hour${h > 1 ? "s" : ""}` : "", m ? `${m} minutes` : ""].filter(Boolean).join(" ");
}

function partOfDaySummary(requestType: "vacation" | "sick", date: string, startTime = "", endTime = ""): string {
  if (!startTime || !endTime) return "Pick the times to see your request summary.";
  const hours = calculateWorkingHours(startTime, endTime);
  if (hours <= 0) return "Pick an end time after the start time.";
  const lunch = getLunchOverlapHours(startTime, endTime) > 0 ? ` The ${LUNCH_LABEL} lunch break doesn't count.` : "";
  return requestType === "vacation"
    ? `You will take ${formatDuration(hours)} off on ${formatDate(date)}, from ${startTime} to ${endTime}.${lunch}`
    : `You were sick for ${formatDuration(hours)} on ${formatDate(date)}, from ${startTime} to ${endTime}.${lunch}`;
}

function formatDate(dateStr: string): string {
  try {
    return format(parseISO(dateStr), "MMMM d, yyyy");
  } catch {
    return dateStr;
  }
}

/** Days a request takes, with 0.5 for a half day. */
function totalDays(start: string, end: string, startPortion: string, endPortion: string): number {
  return dayAmounts(start, end, startPortion, endPortion).reduce((sum, d) => sum + d.amount, 0);
}

/** Working days from start to end: weekends and Ontario stat holidays don't count, office half days count 0.5. */
export function countBusinessDays(start: string, end: string): number {
  return totalDays(start, end, "full", "full");
}

/** Office half days from start to end, as "Dec 24". */
function officeHalfDays(start: string, end: string): string[] {
  try {
    return eachDayOfInterval({ start: parseISO(start), end: parseISO(end) })
      .filter(isOfficeHalfDay)
      .map((d) => format(d, "MMM d"));
  } catch {
    return [];
  }
}

export function calcTotal(businessDays: number, startPortion: string, endPortion?: string, sameDay?: boolean): number {
  let total = businessDays;
  if (sameDay) {
    if (startPortion === "pm" || endPortion === "am") return 0.5;
    return 1;
  }
  if (startPortion === "pm") total -= 0.5;
  if (endPortion === "am") total -= 0.5;
  return total;
}

function getReturnDate(endDate: string): string {
  try {
    const end = parseISO(endDate);
    let next = addDays(end, 1);
    while (isDayOff(next)) next = addDays(next, 1);
    return format(next, "MMMM d, yyyy");
  } catch {
    return "";
  }
}

/** Stat holidays between the last day off and the return date. */
function holidaysSkippedAfter(endDate: string): Holiday[] {
  const out: Holiday[] = [];
  try {
    let next = addDays(parseISO(endDate), 1);
    while (isDayOff(next)) {
      const h = holidayOn(format(next, "yyyy-MM-dd"));
      if (h) out.push(h);
      next = addDays(next, 1);
    }
  } catch {
    /* ignore bad dates */
  }
  return out;
}

function joinAnd(list: string[]): string {
  if (list.length <= 1) return list.join("");
  return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
}

export default function RequestSummary({
  requestType,
  startDate,
  endDate,
  startDayPortion,
  endDayPortion = "full",
  partOfDay = false,
  startTime,
  endTime,
  children,
}: RequestSummaryProps) {
  const incomplete = "Please complete the form to see your request summary.";

  const getSummary = (): string => {
    if (!requestType) return incomplete;

    if (requestType === "vacation") {
      if (!startDate || !endDate) return incomplete;
      const biz = countBusinessDays(startDate, endDate);
      if (biz === 0) return incomplete;

      const sameDay = startDate === endDate;
      if (partOfDay && sameDay) return partOfDaySummary("vacation", startDate, startTime, endTime);
      const total = totalDays(startDate, endDate, startDayPortion, endDayPortion);

      if (sameDay) {
        if (startDayPortion === "pm")
          return `You will take the afternoon off on ${formatDate(startDate)}.`;
        if (endDayPortion === "am")
          return `You will take the morning off on ${formatDate(startDate)}.`;
        return `You will take 1 full day off on ${formatDate(startDate)}.`;
      }

      const startNote = startDayPortion === "pm" ? " (afternoon only)" : "";
      const endNote = endDayPortion === "am" ? " (morning only)" : "";
      const dayLabel = total === 1 ? "1 business day" : `${total} business days`;
      const returnInfo = endDayPortion === "am" ? `${formatDate(endDate)} (afternoon)` : getReturnDate(endDate);

      return `You will take vacation from ${formatDate(startDate)}${startNote} to ${formatDate(endDate)}${endNote} (${dayLabel}). You return on ${returnInfo}.`;
    }

    if (requestType === "sick") {
      if (!startDate) return incomplete;
      const end = endDate || startDate;
      const biz = countBusinessDays(startDate, end);
      if (biz === 0) return incomplete;

      const sameDay = startDate === end;
      if (partOfDay && sameDay) return partOfDaySummary("sick", startDate, startTime, endTime);
      const total = totalDays(startDate, end, startDayPortion, endDayPortion);

      if (sameDay) {
        if (startDayPortion === "pm")
          return `You were sick in the afternoon on ${formatDate(startDate)}.`;
        if (endDayPortion === "am")
          return `You were sick in the morning on ${formatDate(startDate)}.`;
        return `You were sick on ${formatDate(startDate)}.`;
      }

      const startNote = startDayPortion === "pm" ? " (afternoon only)" : "";
      const endNote = endDayPortion === "am" ? " (morning only)" : "";
      const dayLabel = total === 1 ? "1 business day" : `${total} business days`;

      return `You were sick from ${formatDate(startDate)}${startNote} to ${formatDate(end)}${endNote} (${dayLabel}).`;
    }

    return incomplete;
  };

  // Vacation only: say which stat holidays were left out, and which ones the
  // return date jumps over.
  const getHolidayNote = (): string => {
    if (requestType !== "vacation" || !startDate || !endDate || startDate > endDate) return "";
    const parts: string[] = [];
    const inside = holidaysBetween(startDate, endDate);
    if (inside.length) parts.push(`Not counted as days off: ${joinAnd(inside.map(holidayLabel))}.`);
    const skipped = endDayPortion === "am" ? [] : holidaysSkippedAfter(endDate);
    if (skipped.length) parts.push(`Your return date skips ${joinAnd(skipped.map(holidayLabel))}.`);
    return parts.join(" ");
  };

  // Vacation and sick days: say why Dec 24 or Dec 31 counts as half a day.
  const getHalfDayNote = (): string => {
    const end = endDate || (requestType === "sick" ? startDate : "");
    if (!requestType || !startDate || !end || startDate > end) return "";
    if (partOfDay && startDate === end) return ""; // counted in hours
    const days = officeHalfDays(startDate, end);
    if (!days.length) return "";
    return days.length === 1
      ? `${days[0]} is an office half day, so it counts as half a day.`
      : `${joinAnd(days)} are office half days, so they count as half a day each.`;
  };

  const holidayNote = [getHalfDayNote(), getHolidayNote()].filter(Boolean).join(" ");

  return (
    <div className="ui-well p-3">
      <p className="text-sm text-foreground">{getSummary()}</p>
      {holidayNote && <p className="text-sm text-muted-foreground mt-1">{holidayNote}</p>}
      {children}
    </div>
  );
}
