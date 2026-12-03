import type { Metadata } from "next";
import Link from "next/link";
import { BarChart3, CalendarDays, ListChecks } from "lucide-react";
import { requireUser } from "@/lib/auth/session";
import { resolvePageMonth } from "@/lib/page-month";
import { formatYearMonth, monthLabel, parseYearMonth } from "@/lib/dates";
import { buildDebtTracker, getDebtTrackerMonth, listDebtLenders } from "@/services/debt-tracker.service";
import { getDebtOverview } from "@/services/debt-overview.service";
import { PageHeader } from "@/components/layout/page-header";
import { MonthSwitcher } from "@/features/dashboard/components/month-switcher";
import { ExcelImportDialog, LenderDialog } from "@/features/debt-tracker/components";
import { UrlSelect } from "@/features/debt-tracker/filters";
import { trackerHref, type TrackerTab } from "@/features/debt-tracker/links";
import { LenderHistory } from "@/features/debt-tracker/lender-history";
import { MonthSheet } from "@/features/debt-tracker/monthly-view";
import { RegisterView } from "@/features/debt-tracker/register-view";
import { SummaryView } from "@/features/debt-tracker/summary-view";
import { prisma } from "@/lib/db";
import { cn } from "@/lib/utils";

export const metadata: Metadata = { title: "Debt Tracker" };

const one = (v: string | string[] | undefined) => (typeof v === "string" ? v : undefined);

function Tabs({ tab, fy }: { tab: TrackerTab; fy?: number }) {
  const items: { key: TrackerTab; label: string; icon: typeof BarChart3 }[] = [
    { key: "summary", label: "Summary", icon: BarChart3 },
    { key: "register", label: "Lender Register", icon: ListChecks },
    { key: "monthly", label: "Monthly Data", icon: CalendarDays },
  ];
  return (
    <nav aria-label="Debt tracker views" className="flex w-full overflow-x-auto rounded-lg bg-muted p-1 sm:w-fit">
      {items.map((t) => (
        <Link
          key={t.key}
          href={trackerHref({ tab: t.key, fy: t.key === "monthly" ? undefined : fy })}
          scroll={false}
          aria-current={tab === t.key ? "page" : undefined}
          className={cn(
            "inline-flex flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1.5 sm:px-3 text-sm font-medium transition-colors sm:flex-none",
            tab === t.key ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
          )}
        >
          <t.icon className="hidden size-4 sm:block" aria-hidden />
          {t.label}
        </Link>
      ))}
    </nav>
  );
}

export default async function DebtTrackerPage(props: PageProps<"/debt-tracker">) {
  const sp = await props.searchParams;
  const user = await requireUser();
  const rawTab = one(sp.tab);
  const lender = one(sp.lender) ?? null;
  // Old links (/debt-tracker?month=…) open the month's sheet, as they always did.
  const tab: TrackerTab = rawTab === "register" || rawTab === "monthly" || rawTab === "summary" ? rawTab : one(sp.month) || lender ? "monthly" : "summary";
  const { ym, now, tz } = await resolvePageMonth(user.id, sp.month);
  const built = await buildDebtTracker(user.id, tz);

  const header = (
    <PageHeader
      title="Debt Tracker"
      description="Every card, loan and lender: a yearly summary, a register of who you owe, and the month-by-month figures behind them."
      actions={
        <>
          <ExcelImportDialog />
          <LenderDialog />
        </>
      }
    />
  );

  if (tab === "summary") {
    const o = await getDebtOverview(user.id, { fy: one(sp.fy), timezone: tz, built });
    return (
      <div className="space-y-6">
        {header}
        <Tabs tab={tab} fy={o.fy} />
        <SummaryView o={o} />
      </div>
    );
  }

  if (tab === "register") {
    // A chosen month wins; otherwise the financial year's reporting month.
    const o = await getDebtOverview(user.id, { fy: one(sp.fy), month: one(sp.month) ?? null, timezone: tz, built });
    return (
      <div className="space-y-6">
        {header}
        <Tabs tab={tab} fy={one(sp.fy) ? o.fy : undefined} />
        <RegisterView o={o} status={one(sp.status) ?? ""} />
      </div>
    );
  }

  // ── Monthly Data: the month's sheet (default: this month), or one lender's months ──
  const o = await getDebtOverview(user.id, { fy: one(sp.fy), timezone: tz, built });
  const history = lender ? o.lenderHistory(lender) : null;
  const month = formatYearMonth(ym);
  const filters = (
    <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-[repeat(2,minmax(0,15rem))] sm:items-end">
        <UrlSelect
          name="lender"
          label="Lender"
          value={history ? lender! : ""}
          options={[{ value: "", label: "All lenders (one month)" }, ...o.lenderOptions.map((l) => ({ value: l.key, label: `${l.name} · ${l.type}` }))]}
        />
        {history ? (
          <UrlSelect name="fy" label="Financial year" value={String(o.fy)} options={o.fyOptions.map((f) => ({ value: String(f.value), label: f.label }))} />
        ) : (
          <UrlSelect
            name="month"
            label="Month"
            value={month}
            options={o.months.map((m) => ({ value: m, label: `${monthLabel(parseYearMonth(m)!)}${m === o.current ? " (this month)" : ""}` }))}
          />
        )}
      </div>
      {!history && <MonthSwitcher month={ym} current={now} basePath="/debt-tracker" />}
    </div>
  );

  if (history) {
    return (
      <div className="space-y-6">
        {header}
        <Tabs tab={tab} />
        {filters}
        <LenderHistory h={history} o={o} />
      </div>
    );
  }

  const [d, lenders, excelCount] = await Promise.all([
    getDebtTrackerMonth(user.id, month, tz, built),
    listDebtLenders(user.id),
    prisma.debtMonthEntry.count({ where: { userId: user.id, source: "EXCEL" } }),
  ]);
  return (
    <div className="space-y-6">
      {header}
      <Tabs tab={tab} />
      {filters}
      <MonthSheet d={d} lenders={lenders} excelCount={excelCount} registerHref={trackerHref({ tab: "register", month: d.month, status: "closed" })} />
    </div>
  );
}
