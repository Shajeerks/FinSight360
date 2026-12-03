import Link from "next/link";
import { Decimal } from "@/lib/money";
import { formatDate, monthLabel, parseYearMonth } from "@/lib/dates";
import type { DebtOverview, RegisterRow, RegisterStatus } from "@/services/debt-overview.service";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { ListChecks } from "lucide-react";
import { UrlSelect } from "@/features/debt-tracker/filters";
import { trackerHref } from "@/features/debt-tracker/links";
import { Change, ClosedDebts, DUE_BADGE, m0 } from "@/features/debt-tracker/shared";
import { cn } from "@/lib/utils";

const STATUS: Record<RegisterStatus, { label: string; variant: "success" | "warning" | "secondary" | "outline" }> = {
  ACTIVE: { label: "Active", variant: "warning" },
  PAID_OFF: { label: "Paid off", variant: "success" },
  CLOSED: { label: "Closed", variant: "success" },
  COMMITMENT: { label: "Commitment", variant: "secondary" },
};

const STATUS_FILTERS = [
  { value: "", label: "All lenders" },
  { value: "active", label: "Active" },
  { value: "closed", label: "Closed / paid off" },
  { value: "commitments", label: "Commitments" },
];

const matches = (r: RegisterRow, status: string) =>
  status === "active" ? r.status === "ACTIVE" : status === "closed" ? r.status === "PAID_OFF" || r.status === "CLOSED" : status === "commitments" ? r.status === "COMMITMENT" : true;

const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th"}`;

function DueText({ r }: { r: RegisterRow }) {
  if (!r.dueDate && !r.dueDay) return <span className="text-muted-foreground">—</span>;
  return (
    <>
      <span className="tabular">{r.dueDate ? formatDate(r.dueDate) : `${ordinal(r.dueDay!)} of month`}</span>
      {r.dueStatus && r.status !== "CLOSED" && <Badge variant={DUE_BADGE[r.dueStatus].variant} className="ml-1.5 px-1.5 py-0 text-[10px]">{DUE_BADGE[r.dueStatus].label}</Badge>}
    </>
  );
}

/** Lender Register tab: one line per lender for a month, linked to that lender's monthly figures. */
export function RegisterView({ o, status }: { o: DebtOverview; status: string }) {
  const month = o.registerMonth;
  const label = monthLabel(parseYearMonth(month)!);
  const rows = o.register.filter((r) => matches(r, status));
  const debts = rows.filter((r) => r.status !== "COMMITMENT");
  const total = (pick: (r: RegisterRow) => Decimal) => debts.reduce((a, r) => a.plus(pick(r)), new Decimal(0));
  const count = (s: string) => o.register.filter((r) => matches(r, s)).length;
  const lenderLink = (r: RegisterRow) => trackerHref({ tab: "monthly", fy: o.fy, lender: r.key });

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[repeat(2,minmax(0,14rem))] sm:items-end">
        <UrlSelect
          name="month"
          label="Month"
          value={month}
          options={o.months.map((m) => ({ value: m, label: `${monthLabel(parseYearMonth(m)!)}${m === o.current ? " (this month)" : ""}` }))}
          clear={["fy"]}
        />
        <UrlSelect name="status" label="Status" value={status} options={STATUS_FILTERS.map((f) => ({ ...f, label: `${f.label} (${count(f.value)})` }))} />
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Lender Register — {label}</CardTitle>
          <CardDescription>
            Every lender from the monthly figures. A lender is <b>Active</b> while something is still owed at the month end and <b>Paid off</b> in the month its balance reaches zero. Tap a lender to see and edit its months.
          </CardDescription>
        </CardHeader>
        <CardContent className="px-0 sm:px-6">
          {rows.length === 0 ? (
            <EmptyState icon={ListChecks} title="No lenders match" description={`Nothing ${status ? "with this status " : ""}in ${label}. Try another month or status.`} />
          ) : (
            <>
              <div className="hidden overflow-x-auto md:block">
                <table className="w-full min-w-[960px] text-sm">
                  <thead>
                    <tr className="border-b text-left text-xs text-muted-foreground">
                      <th className="px-3 py-2 font-medium">SL</th>
                      <th className="px-3 py-2 font-medium">Lender</th>
                      <th className="px-3 py-2 font-medium">Type</th>
                      <th className="px-3 py-2 font-medium">Due date</th>
                      <th className="px-3 py-2 font-medium">Status</th>
                      <th className="px-3 py-2 text-right font-medium">Total outstanding</th>
                      <th className="px-3 py-2 text-right font-medium">Due this month</th>
                      <th className="px-3 py-2 text-right font-medium">Paid so far</th>
                      <th className="px-3 py-2 text-right font-medium">Remaining balance</th>
                      <th className="px-3 py-2 text-right font-medium">Last month&apos;s balance</th>
                      <th className="px-3 py-2 text-right font-medium">Change</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r, i) => (
                      <tr key={r.key} className={cn("border-b align-top last:border-0 hover:bg-muted/30", r.status === "CLOSED" && "text-muted-foreground")}>
                        <td className="px-3 py-2.5 text-muted-foreground">{i + 1}</td>
                        <td className="max-w-60 px-3 py-2.5">
                          <Link href={lenderLink(r)} className="block truncate font-medium text-foreground hover:underline">{r.name}</Link>
                                                  </td>
                        <td className="whitespace-nowrap px-3 py-2.5">{r.type}</td>
                        <td className="whitespace-nowrap px-3 py-2.5"><DueText r={r} /></td>
                        <td className="px-3 py-2.5"><Badge variant={STATUS[r.status].variant}>{STATUS[r.status].label}</Badge></td>
                        <td className="tabular whitespace-nowrap px-3 py-2.5 text-right">{m0(r.outstanding)}</td>
                        <td className="tabular whitespace-nowrap px-3 py-2.5 text-right">{r.due.isZero() ? "—" : m0(r.due)}</td>
                        <td className="tabular whitespace-nowrap px-3 py-2.5 text-right">{r.paid.isZero() ? "—" : m0(r.paid)}</td>
                        <td className="tabular whitespace-nowrap px-3 py-2.5 text-right font-semibold">{m0(r.remaining)}</td>
                        <td className="tabular whitespace-nowrap px-3 py-2.5 text-right">{m0(r.prevRemaining)}</td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right"><Change whole value={r.change} /></td>
                      </tr>
                    ))}
                  </tbody>
                  {debts.length > 0 && (
                    <tfoot>
                      <tr className="border-t-2 bg-muted/40 font-semibold">
                        <td className="px-3 py-2.5" colSpan={5}>Total ({debts.length} debts{rows.length > debts.length ? "; commitments not included" : ""})</td>
                        <td className="tabular whitespace-nowrap px-3 py-2.5 text-right">{m0(total((r) => r.outstanding))}</td>
                        <td className="tabular whitespace-nowrap px-3 py-2.5 text-right">{m0(total((r) => r.due))}</td>
                        <td className="tabular whitespace-nowrap px-3 py-2.5 text-right">{m0(total((r) => r.paid))}</td>
                        <td className="tabular whitespace-nowrap px-3 py-2.5 text-right">{m0(total((r) => r.remaining))}</td>
                        <td className="tabular whitespace-nowrap px-3 py-2.5 text-right">{m0(total((r) => r.prevRemaining))}</td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right"><Change whole value={total((r) => r.change)} /></td>
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>

              <ul className="divide-y md:hidden">
                {rows.map((r, i) => (
                  <li key={r.key} className="space-y-2 px-4 py-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <Link href={lenderLink(r)} className="block truncate font-medium hover:underline">{i + 1}. {r.name}</Link>
                        <p className="text-xs text-muted-foreground">{r.type} · Due <DueText r={r} /></p>
                      </div>
                      <Badge variant={STATUS[r.status].variant} className="shrink-0">{STATUS[r.status].label}</Badge>
                    </div>
                    <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
                      <div className="flex justify-between gap-2"><dt className="text-muted-foreground">Outstanding</dt><dd className="tabular">{m0(r.outstanding)}</dd></div>
                      <div className="flex justify-between gap-2"><dt className="text-muted-foreground">Due</dt><dd className="tabular">{r.due.isZero() ? "—" : m0(r.due)}</dd></div>
                      <div className="flex justify-between gap-2"><dt className="text-muted-foreground">Paid</dt><dd className="tabular">{r.paid.isZero() ? "—" : m0(r.paid)}</dd></div>
                      <div className="flex justify-between gap-2"><dt className="text-muted-foreground">Remaining</dt><dd className="tabular font-semibold">{m0(r.remaining)}</dd></div>
                      <div className="col-span-2 flex justify-between gap-2"><dt className="text-muted-foreground">vs last month ({m0(r.prevRemaining)})</dt><dd><Change whole value={r.change} /></dd></div>
                    </dl>
                  </li>
                ))}
                {debts.length > 0 && (
                  <li className="grid grid-cols-2 gap-x-4 gap-y-1 bg-muted/40 px-4 py-3 text-xs font-semibold">
                    <span>Total outstanding</span><span className="tabular text-right">{m0(total((r) => r.outstanding))}</span>
                    <span>Due / paid</span><span className="tabular text-right">{m0(total((r) => r.due))} / {m0(total((r) => r.paid))}</span>
                    <span>Remaining balance</span><span className="tabular text-right">{m0(total((r) => r.remaining))}</span>
                  </li>
                )}
              </ul>
            </>
          )}
        </CardContent>
      </Card>

      {o.closedLenders.length > 0 && (
        <details className="group space-y-4" open={status === "closed"}>
          <summary className="cursor-pointer select-none text-sm font-medium text-muted-foreground marker:text-muted-foreground hover:text-foreground">
            Closed &amp; paid off — full history as of today ({o.closedLenders.length})
          </summary>
          <div className="mt-4 space-y-4">
            <ClosedDebts items={o.closedLenders} />
          </div>
        </details>
      )}
    </div>
  );
}
