/** Display helpers. All dates are shown in the browser's time zone and locale. */

const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

function yesterdayOf(now: Date): Date {
  const day = new Date(now);
  day.setDate(day.getDate() - 1);
  return day;
}

const time = (date: Date) => date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

/** For lists: "09:42", "Yesterday", "12 Dec", or "12 Dec 2025" in another year. */
export function shortDate(iso: string, now = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  if (sameDay(date, now)) return time(date);
  if (sameDay(date, yesterdayOf(now))) return "Yesterday";
  const options: Intl.DateTimeFormatOptions = { day: "numeric", month: "short" };
  if (date.getFullYear() !== now.getFullYear()) options.year = "numeric";
  return date.toLocaleDateString(undefined, options);
}

/** For headers: "Today, 09:42", "Yesterday, 16:20", "12 Dec, 08:12". */
export function longDate(iso: string, now = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  if (sameDay(date, now)) return `Today, ${time(date)}`;
  if (sameDay(date, yesterdayOf(now))) return `Yesterday, ${time(date)}`;
  const options: Intl.DateTimeFormatOptions = { day: "numeric", month: "short" };
  if (date.getFullYear() !== now.getFullYear()) options.year = "numeric";
  return `${date.toLocaleDateString(undefined, options)}, ${time(date)}`;
}

/** 84 KB, 1.2 MB. */
export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** "support@northwind.example" → "support@". The part before the domain, as list chips show it. */
export function localPart(address: string | null | undefined): string {
  if (!address) return "";
  const at = address.lastIndexOf("@");
  return at === -1 ? address : address.slice(0, at + 1);
}

/** "*" is the catch-all. */
export const addressLabel = (local: string, domain: string) => (local === "*" ? `*@${domain}` : `${local}@${domain}`);
