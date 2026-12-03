export type TrackerTab = "summary" | "register" | "monthly";

/** Address of a Debt Tracker view; empty values are left out. */
export function trackerHref(p: { tab?: TrackerTab; fy?: number | string | null; month?: string | null; lender?: string | null; status?: string | null }) {
  const q = new URLSearchParams();
  if (p.tab && p.tab !== "summary") q.set("tab", p.tab);
  if (p.fy !== undefined && p.fy !== null && p.fy !== "") q.set("fy", String(p.fy));
  if (p.month) q.set("month", p.month);
  if (p.lender) q.set("lender", p.lender);
  if (p.status) q.set("status", p.status);
  const s = q.toString();
  return s ? `/debt-tracker?${s}` : "/debt-tracker";
}
