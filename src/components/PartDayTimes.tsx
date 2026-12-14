import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

/** From / To for a part-of-the-day request, in 15-minute steps (00:00–23:45). */

const TIMES_15: string[] = [];
for (let h = 0; h < 24; h++) {
  for (const m of [0, 15, 30, 45]) {
    TIMES_15.push(`${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`);
  }
}

interface PartDayTimesProps {
  idPrefix: string;
  from: string;
  to: string;
  onFromChange: (value: string) => void;
  onToChange: (value: string) => void;
  error?: string;
}

function TimePick({ id, label, value, onChange }: { id: string; label: string; value: string; onChange: (v: string) => void }) {
  return (
    <div className="space-y-2 min-w-0">
      <Label htmlFor={id}>{label}</Label>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger id={id}><SelectValue placeholder={label} /></SelectTrigger>
        <SelectContent>
          {TIMES_15.map((t) => <SelectItem key={t} value={t}>{t}</SelectItem>)}
        </SelectContent>
      </Select>
    </div>
  );
}

export default function PartDayTimes({ idPrefix, from, to, onFromChange, onToChange, error }: PartDayTimesProps) {
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-3">
        <TimePick id={`${idPrefix}From`} label="From" value={from} onChange={onFromChange} />
        <TimePick id={`${idPrefix}To`} label="To" value={to} onChange={onToChange} />
      </div>
      {error && <p className="text-sm text-destructive">{error}</p>}
    </div>
  );
}
