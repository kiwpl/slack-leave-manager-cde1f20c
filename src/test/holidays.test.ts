import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { createElement } from "react";
import { holidaysBetween, isOfficeHalfDay, ontarioHolidays } from "@/lib/holidays";
import RequestSummary, { countBusinessDays } from "@/components/RequestSummary";
import { dayAmounts, yearTotals } from "@/components/TimeOffSummaryCard";

const dates = (year: number) => ontarioHolidays(year).map((h) => `${h.date} ${h.name}${h.observed ? " (observed)" : ""}`);

describe("Ontario stat holidays", () => {
  it("lists the 2026 holidays, with Boxing Day moved off the Saturday", () => {
    expect(dates(2026)).toEqual([
      "2026-01-01 New Year's Day",
      "2026-02-16 Family Day",
      "2026-04-03 Good Friday",
      "2026-05-18 Victoria Day",
      "2026-07-01 Canada Day",
      "2026-09-07 Labour Day",
      "2026-10-12 Thanksgiving",
      "2026-12-25 Christmas Day",
      "2026-12-28 Boxing Day (observed)",
    ]);
  });

  it("moves a weekend Christmas and Boxing Day to Mon and Tue (2027)", () => {
    const xmas = ontarioHolidays(2027).filter((h) => h.date >= "2027-12-01");
    expect(xmas.map((h) => `${h.date} ${h.name}`)).toEqual(["2027-12-27 Christmas Day", "2027-12-28 Boxing Day"]);
  });

  it("keeps Boxing Day on its Monday when Christmas is a Sunday (2022)", () => {
    const xmas = ontarioHolidays(2022).filter((h) => h.date >= "2022-12-01");
    expect(xmas.map((h) => `${h.date} ${h.name}`)).toEqual(["2022-12-26 Boxing Day", "2022-12-27 Christmas Day"]);
  });

  it("gets Easter-based Good Friday and Victoria Day right", () => {
    const find = (y: number, name: string) => ontarioHolidays(y).find((h) => h.name === name)?.date;
    expect(find(2027, "Good Friday")).toBe("2027-03-26");
    expect(find(2025, "Good Friday")).toBe("2025-04-18");
    expect(find(2027, "Victoria Day")).toBe("2027-05-24");
  });
});

describe("business days leave out stat holidays", () => {
  it("counts Dec 21, 2026 to Jan 4, 2027 as 7 days, not 11 (3 stat holidays, 2 office half days)", () => {
    expect(countBusinessDays("2026-12-21", "2027-01-04")).toBe(7);
    expect(holidaysBetween("2026-12-21", "2027-01-04").map((h) => h.date)).toEqual(["2026-12-25", "2026-12-28", "2027-01-01"]);
  });

  it("still counts a normal week as 5", () => {
    expect(countBusinessDays("2026-11-16", "2026-11-20")).toBe(5);
  });
});

describe("Dec 24 and Dec 31 are office half days", () => {
  const total = (start: string, end: string, sp = "full", ep = "full") =>
    dayAmounts(start, end, sp, ep).reduce((s, d) => s + d.amount, 0);

  it("counts half a day whether the full day, morning or afternoon was asked for", () => {
    for (const day of ["2026-12-24", "2026-12-31", "2027-12-24", "2027-12-31"]) {
      expect(total(day, day)).toBe(0.5);
      expect(total(day, day, "pm")).toBe(0.5);
      expect(total(day, day, "full", "am")).toBe(0.5);
    }
  });

  it("counts them as half inside a longer request, never less", () => {
    expect(total("2026-12-21", "2026-12-24")).toBe(3.5);
    expect(total("2026-12-21", "2026-12-24", "full", "am")).toBe(3.5);
    expect(total("2026-12-24", "2026-12-29", "pm")).toBe(1.5);
    expect(total("2026-12-21", "2026-12-24", "pm")).toBe(3);
  });

  it("leaves every other day alone", () => {
    expect(total("2026-12-23", "2026-12-23")).toBe(1);
    expect(total("2026-12-30", "2026-12-30")).toBe(1);
    expect(total("2026-12-23", "2026-12-23", "pm")).toBe(0.5);
    expect(total("2026-12-25", "2026-12-25")).toBe(0);
  });

  it("means nothing on a weekend (Dec 24 and 31, 2022 are Saturdays)", () => {
    expect(isOfficeHalfDay(new Date(2022, 11, 24))).toBe(false);
    expect(total("2022-12-24", "2022-12-24")).toBe(0);
  });

  it("adds up in Your time off: a full day and an afternoon are 1 day waiting", () => {
    const req = (day: string, sp: string, type = "vacation", status = "pending_approval") =>
      ({ request_type: type, status, start_date: day, end_date: day, start_day_portion: sp, end_day_portion: "full" }) as never;
    const t = yearTotals([req("2026-12-24", "full"), req("2026-12-31", "pm")], 2026, "2026-12-22");
    expect(t).toEqual({ used: 0, booked: 0, waiting: 1, sick: 0 });
    expect(yearTotals([req("2026-12-24", "full", "sick", "approved")], 2026, "2026-12-28").sick).toBe(0.5);
  });

  const summary = (props: Partial<Parameters<typeof RequestSummary>[0]>) => {
    const { container, unmount } = render(
      createElement(RequestSummary, { requestType: "vacation", startDate: "", endDate: "", startDayPortion: "full", ...props })
    );
    const text = container.textContent ?? "";
    unmount();
    return text;
  };

  it("says why in the request summary", () => {
    expect(summary({ startDate: "2026-12-24", endDate: "2026-12-24" })).toContain(
      "You will take 1 full day off on December 24, 2026.Dec 24 is an office half day, so it counts as half a day."
    );
    const long = summary({ startDate: "2026-12-21", endDate: "2027-01-04" });
    expect(long).toContain("(7 business days)");
    expect(long).toContain("Dec 24 and Dec 31 are office half days, so they count as half a day each.");
    expect(summary({ requestType: "sick", startDate: "2026-12-23", endDate: "2026-12-24" })).toContain("(1.5 business days)");
  });

  it("says nothing on other days or for part of the day", () => {
    expect(summary({ startDate: "2026-12-23", endDate: "2026-12-23" })).toBe("You will take 1 full day off on December 23, 2026.");
    expect(
      summary({ startDate: "2026-12-24", endDate: "2026-12-24", partOfDay: true, startTime: "09:00", endTime: "10:00" })
    ).not.toContain("office half day");
  });
});
