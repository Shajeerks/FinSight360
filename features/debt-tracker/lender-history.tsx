import Link from "next/link";
import { monthLabel, parseYearMonth } from "@/lib/dates";
import type { DebtOverview } from "@/services/debt-overview.service";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { History } from "lucide-react";
import { EditEntryDialog } from "@/features/debt-tracker/components";
import { trackerHref } from "@/features/debt-tracker/links";
import { Cell, Change, DueCell, editDataOf, m0, m2 } from "@/features/debt-tracker/shared";
import { cn } from "@/lib/utils";

type History = NonNullable<ReturnType<DebtOverview["lenderHistory"]>>;

/** Monthly Data tab, lender view: one lender's months in the financial year, each editable. */
export function LenderHistory({ h, o }: { h: History; o: DebtOverview }) {
  const rows = [...h.rows].reverse(); // newest first
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-x-2">
          {h.href ? <Link href={h.href} className="hover:underline">{h.name}</Link> : h.name}
          <span className="text-sm font-normal text-muted-foreground">· {h.type} · {o.fyLabel}</span>
        </CardTitle>
        <CardDescription>
          Paid <span className="tabular">{m0(h.totals.paid)}</span> and <span className="tabular">{m0(h.totals.interest)}</span> interest &amp; charges in {o.fyLabel} so far. Tap ✎ on a month to change a figure; the Summary and Lender Register update straight away.
        </CardDescription>
      </CardHeader>
      <CardContent className="px-0 sm:px-6">
        {rows.length === 0 ? (
          <EmptyState icon={History} title={`Nothing recorded for ${h.name} in ${o.fyLabel}`} description="Pick another financial year, or open a month and enter its figures." />
        ) : (
          <>
            <div className="hidden overflow-x-auto md:block">
              <table className="w-full min-w-[1080px] text-sm [&_td]:px-2 [&_th]:px-2">
                <thead>
                  <tr className="border-b text-left text-xs text-muted-foreground">
                    <th className="px-3 py-2 font-medium">Month</th>
                    <th className="px-3 py-2 font-medium">Due date</th>
                    <th className="px-3 py-2 text-right font-medium">Total outstanding</th>
                    <th className="px-3 py-2 text-right font-medium">New spends / borrowing</th>
                    <th className="px-3 py-2 text-right font-medium">Current month payment</th>
                    <th className="px-3 py-2 text-right font-medium">Interest charged</th>
                    <th className="px-3 py-2 text-right font-medium">Remaining balance</th>
                    <th className="px-3 py-2 text-right font-medium">EMIs left</th>
                    <th className="px-3 py-2 text-right font-medium">Change vs last month</th>
                    <th className="px-2 py-2"><span className="sr-only">Edit</span></th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(({ month, line: r }) => (
                    <tr key={month} className={cn("border-b align-top last:border-0 hover:bg-muted/30", month === o.current && "bg-primary/5")}>
                      <td className="whitespace-nowrap px-3 py-2.5">
                        <Link href={trackerHref({ tab: "monthly", month })} className="font-medium hover:underline">{monthLabel(parseYearMonth(month)!, "short")}</Link>
                      </td>
                      <DueCell due={r.due} />
                      <Cell value={r.row.opening} entered={r.row.entered.includes("opening")} />
                      <Cell value={r.row.newBorrowing} entered={r.row.entered.includes("newBorrowing")} />
                      <Cell value={r.row.payment} entered={r.row.entered.includes("payment")} />
                      <Cell value={r.row.interest} entered={r.row.entered.includes("interest")} />
                      <Cell value={r.row.closing} entered={r.row.entered.includes("closing")} strong />
                      <Cell value={r.row.remainingEmis} entered={r.row.entered.includes("remainingEmis")} />
                      <td className="whitespace-nowrap px-3 py-2.5 text-right"><Change value={r.row.changeFromLastMonth} /></td>
                      <td className="px-2 py-1.5"><EditEntryDialog row={editDataOf(r, month)} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <ul className="divide-y md:hidden">
              {rows.map(({ month, line: r }) => (
                <li key={month} className="space-y-2 px-4 py-3">
                  <div className="flex items-start justify-between gap-2">
                    <Link href={trackerHref({ tab: "monthly", month })} className="font-medium hover:underline">{monthLabel(parseYearMonth(month)!)}</Link>
                    <EditEntryDialog row={editDataOf(r, month)} />
                  </div>
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
                    {([
                      ["Total outstanding", r.row.opening, "opening"],
                      ["New spends", r.row.newBorrowing, "newBorrowing"],
                      ["Payment", r.row.payment, "payment"],
                      ["Interest", r.row.interest, "interest"],
                      ["Remaining", r.row.closing, "closing"],
                    ] as const).map(([k, v, f]) => (
                      <div key={k} className="flex justify-between gap-2">
                        <dt className="text-muted-foreground">{k}</dt>
                        <dd className={cn("tabular", f === "closing" && "font-semibold")}>{m2(v)}{r.row.entered.includes(f) && <span className="text-primary"> ●</span>}</dd>
                      </div>
                    ))}
                    <div className="flex justify-between gap-2"><dt className="text-muted-foreground">vs last month</dt><dd><Change value={r.row.changeFromLastMonth} /></dd></div>
                  </dl>
                </li>
              ))}
            </ul>
          </>
        )}
      </CardContent>
    </Card>
  );
}
