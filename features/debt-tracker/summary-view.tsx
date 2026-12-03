import Link from "next/link";
import { Banknote, CalendarClock, CalendarRange, CheckCircle2, Landmark, ListChecks, Percent, Wallet } from "lucide-react";
import { Decimal } from "@/lib/money";
import { formatDate, monthLabel, parseYearMonth } from "@/lib/dates";
import type { DebtOverview } from "@/services/debt-overview.service";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { StatCard } from "@/features/dashboard/components/stat-card";
import { BalanceByTypeChart, DuePaidChart, FyBalanceChart, StatusDonut } from "@/features/debt-tracker/charts";
import { UrlSelect } from "@/features/debt-tracker/filters";
import { trackerHref } from "@/features/debt-tracker/links";
import { Change, DUE_BADGE, m0 } from "@/features/debt-tracker/shared";
import { cn } from "@/lib/utils";

const short = (k: string) => monthLabel(parseYearMonth(k)!, "short");
const monthOnly = (k: string) => short(k).split(" ")[0];

/** Summary tab: one financial year at a glance, like the Summary sheet. */
export function SummaryView({ o }: { o: DebtOverview }) {
  const k = o.kpis;
  const label = monthLabel(parseYearMonth(k.month)!);
  const dueAll = k.due.plus(k.commitmentsDue);
  const paidAll = k.paid.plus(k.commitmentsPaid);
  const stillToPay = o.register
    .filter((r) => o.registerMonth === k.month && r.status !== "CLOSED" && r.due.greaterThan(r.paid.plus(1)))
    .sort((a, b) => (a.dueDate?.getTime() ?? Infinity) - (b.dueDate?.getTime() ?? Infinity));
  const withData = o.monthTotals.filter((x) => x.hasData);

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0 space-y-1">
          <p className="text-lg font-semibold leading-snug sm:text-xl">
            Total outstanding in {label} is <span className="tabular">{m0(k.outstanding)}</span>
            {k.changeSinceStart !== null && (
              <>
                , {k.changeSinceStart.isNegative() ? "down" : "up"} <span className="tabular">{m0(k.changeSinceStart.abs())}</span> since {short(k.startMonth!)}
              </>
            )}
            .
          </p>
          <p className="text-sm text-muted-foreground">
            {k.active} of {k.total} accounts are active
            {dueAll.greaterThan(0) ? <>, and <span className="tabular">{m0(dueAll)}</span> falls due {o.isCurrentFy ? "this month" : `in ${label}`}</> : null}.
            {!o.isCurrentFy && " This is a past financial year, so its figures are as at the end of March."}
          </p>
        </div>
        <UrlSelect name="fy" label="Financial year" value={String(o.fy)} options={o.fyOptions.map((f) => ({ value: String(f.value), label: f.label }))} clear={["month"]} className="w-full sm:w-44" />
      </div>

      <section className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4" aria-label="Headline figures">
        <StatCard
          title="Total outstanding"
          value={m0(k.outstanding)}
          icon={Landmark}
          tone="primary"
          className="col-span-2 xl:col-span-1"
          sub={
            <span className="flex flex-wrap items-center gap-x-1.5">
              {k.changeVsPrev !== null ? <><Change whole value={k.changeVsPrev} /> vs last month</> : "First month tracked"}
              <span className="text-muted-foreground">· {m0(k.remaining)} after payments</span>
            </span>
          }
        />
        <StatCard
          title={o.isCurrentFy ? "Due this month" : `Due in ${short(k.month)}`}
          value={m0(dueAll)}
          icon={CalendarClock}
          sub={k.commitmentsDue.greaterThan(0) ? `${m0(k.due)} debts · ${m0(k.commitmentsDue)} commitments` : "Card bills, EMIs and amounts due"}
        />
        <StatCard
          title={o.isCurrentFy ? "Paid so far this month" : `Paid in ${short(k.month)}`}
          value={m0(paidAll)}
          icon={Banknote}
          sub={dueAll.greaterThan(0) ? `${Math.min(100, Math.round(paidAll.dividedBy(dueAll).times(100).toNumber()))}% of what's due` : undefined}
        />
        <StatCard title="Paid last month" value={k.prevPaid ? m0(k.prevPaid) : "—"} icon={Wallet} sub={k.prevDue ? `against ${m0(k.prevDue)} due` : undefined} />
        <StatCard title="Active accounts" value={String(k.active)} icon={ListChecks} sub="Something still owed at the month end" />
        <StatCard title="Closed / paid off" value={String(k.closed)} icon={CheckCircle2} sub={k.commitments ? `+ ${k.commitments} monthly commitment(s), not debt` : "Balance at zero"} />
        <StatCard title={`Interest in ${o.fyLabel}`} value={m0(k.interestFy)} icon={Percent} tone={k.interestFy.greaterThan(0) ? "danger" : "default"} sub="Interest and charges added to balances" />
        <StatCard title={`Paid in ${o.fyLabel}`} value={m0(k.paidFy)} icon={CalendarRange} sub={`April to ${monthOnly(k.month)}, incl. commitments`} />
      </section>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Total outstanding, {o.fyLabel}</CardTitle>
            <CardDescription>What was owed at the start of each month, and what was left after that month&apos;s payments.</CardDescription>
          </CardHeader>
          <CardContent>
            <FyBalanceChart
              data={o.monthTotals.map((x) => ({ label: monthOnly(x.month), outstanding: x.hasData ? x.outstanding.toNumber() : null, remaining: x.hasData ? x.remaining.toNumber() : null }))}
            />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Due vs paid each month</CardTitle>
            <CardDescription>Debts and monthly commitments together.{o.isCurrentFy ? ` ${monthOnly(k.month)} is month-to-date.` : ""}</CardDescription>
          </CardHeader>
          <CardContent>
            <DuePaidChart
              data={o.monthTotals.map((x) => ({ label: monthOnly(x.month), due: x.hasData ? x.due.plus(x.commitmentsDue).toNumber() : null, paid: x.hasData ? x.paid.plus(x.commitmentsPaid).toNumber() : null }))}
            />
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Where the balance sits</CardTitle>
            <CardDescription>Active debts in {label}, by type.</CardDescription>
          </CardHeader>
          <CardContent>
            <BalanceByTypeChart data={o.byType.map((t) => ({ type: `${t.type} (${t.accounts})`, outstanding: t.outstanding.toNumber(), accounts: t.accounts }))} />
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Active vs closed</CardTitle>
            <CardDescription>
              <Link href={trackerHref({ tab: "register", fy: o.fy, month: k.month })} className="font-medium text-primary hover:underline">See every lender →</Link>
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <StatusDonut active={k.active} closed={k.closed} />
            <div className="flex justify-center gap-4 text-xs">
              <span className="flex items-center gap-1.5"><span className="size-2 rounded-full bg-[var(--chart-expense)]" />Active {k.active}</span>
              <span className="flex items-center gap-1.5"><span className="size-2 rounded-full bg-[var(--chart-income)]" />Closed {k.closed}</span>
            </div>
          </CardContent>
        </Card>
      </div>

      {o.isCurrentFy && stillToPay.length > 0 && (
        <Card className="border-amber-500/40">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">Still to pay in {label}</CardTitle>
            <CardDescription>{stillToPay.length} payment(s) where less than the amount due has been paid so far.</CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
              {stillToPay.map((r) => (
                <li key={r.key} className={cn("flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-sm", r.dueStatus === "OVERDUE" && "border-destructive/40 bg-destructive/5")}>
                  <div className="min-w-0">
                    <Link href={trackerHref({ tab: "monthly", fy: o.fy, lender: r.key })} className="block truncate font-medium hover:underline">{r.name}</Link>
                    <p className="text-xs text-muted-foreground">
                      {r.dueDate ? `${formatDate(r.dueDate)} · ` : ""}{m0(Decimal.max(r.due.minus(r.paid), 0))} left of {m0(r.due)}
                    </p>
                  </div>
                  {r.dueStatus && <Badge variant={DUE_BADGE[r.dueStatus].variant}>{DUE_BADGE[r.dueStatus].label}</Badge>}
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Month by month, {o.fyLabel}</CardTitle>
          <CardDescription>Debts only (commitments are in the Due and Paid columns of the chart above). Tap a month to open its sheet.</CardDescription>
        </CardHeader>
        <CardContent className="px-0 sm:px-6">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th className="px-3 py-2 font-medium">Month</th>
                  <th className="px-3 py-2 text-right font-medium">Total outstanding</th>
                  <th className="px-3 py-2 text-right font-medium">Due</th>
                  <th className="px-3 py-2 text-right font-medium">Paid</th>
                  <th className="px-3 py-2 text-right font-medium">Interest &amp; charges</th>
                  <th className="px-3 py-2 text-right font-medium">Remaining balance</th>
                  <th className="px-3 py-2 text-right font-medium">Change</th>
                </tr>
              </thead>
              <tbody>
                {o.monthTotals.map((x, i) => {
                  const prev = i > 0 && o.monthTotals[i - 1].hasData ? o.monthTotals[i - 1] : null;
                  return (
                    <tr key={x.month} className={cn("border-b last:border-0", x.hasData ? "hover:bg-muted/30" : "text-muted-foreground", x.month === k.month && "bg-primary/5 font-medium")}>
                      <td className="whitespace-nowrap px-3 py-2">
                        {x.hasData ? <Link href={trackerHref({ tab: "monthly", fy: o.fy, month: x.month })} className="hover:underline">{short(x.month)}</Link> : short(x.month)}
                      </td>
                      {x.hasData ? (
                        <>
                          <td className="tabular px-3 py-2 text-right">{m0(x.outstanding)}</td>
                          <td className="tabular px-3 py-2 text-right">{m0(x.due)}</td>
                          <td className="tabular px-3 py-2 text-right">{m0(x.paid)}</td>
                          <td className="tabular px-3 py-2 text-right">{m0(x.interest)}</td>
                          <td className="tabular px-3 py-2 text-right">{m0(x.remaining)}</td>
                          <td className="whitespace-nowrap px-3 py-2 text-right">{prev ? <Change whole value={x.outstanding.minus(prev.outstanding)} /> : <span className="text-muted-foreground">—</span>}</td>
                        </>
                      ) : (
                        <td className="px-3 py-2 text-right text-xs" colSpan={6}>{x.month > o.current ? "Not yet" : "Not tracked"}</td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
              {withData.length > 1 && (
                <tfoot>
                  <tr className="border-t-2 bg-muted/40 font-semibold">
                    <td className="px-3 py-2">{o.fyLabel}</td>
                    <td className="px-3 py-2" />
                    <td className="tabular px-3 py-2 text-right">{m0(withData.reduce((a, x) => a.plus(x.due), new Decimal(0)))}</td>
                    <td className="tabular px-3 py-2 text-right">{m0(withData.reduce((a, x) => a.plus(x.paid), new Decimal(0)))}</td>
                    <td className="tabular px-3 py-2 text-right">{m0(k.interestFy)}</td>
                    <td className="px-3 py-2" />
                    <td className="px-3 py-2" />
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </CardContent>
      </Card>

      {o.byLender.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Interest and payments by lender, {o.fyLabel}</CardTitle>
            <CardDescription>April to {monthOnly(k.month)}. Home-loan interest and principal, and education-loan interest, may be deductible depending on your tax regime — check with your CA.</CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="grid gap-x-8 gap-y-2 text-sm md:grid-cols-2">
              {o.byLender.slice(0, 12).map((x) => {
                const pct = k.interestFy.greaterThan(0) ? x.interest.dividedBy(k.interestFy).times(100).toNumber() : 0;
                return (
                  <li key={x.key}>
                    <div className="flex justify-between gap-2">
                      <Link href={trackerHref({ tab: "monthly", fy: o.fy, lender: x.key })} className="truncate hover:underline">{x.name} <span className="text-xs text-muted-foreground">· {x.type}</span></Link>
                      <span className="tabular shrink-0 text-xs text-muted-foreground">paid {m0(x.paid)} · <span className="font-medium text-foreground">{m0(x.interest)}</span> interest</span>
                    </div>
                    <div className="mt-1 h-1.5 rounded-full bg-muted"><div className="h-1.5 rounded-full bg-[var(--chart-expense)]" style={{ width: `${Math.max(pct, 1)}%` }} /></div>
                  </li>
                );
              })}
            </ul>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
