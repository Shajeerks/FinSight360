import Link from "next/link";
import { CheckCircle2, Banknote, Landmark, Percent } from "lucide-react";
import { Decimal, formatMoney } from "@/lib/money";
import { formatDate, monthLabel, parseYearMonth } from "@/lib/dates";
import type { ClosedStatus, DueInfo, DueStatus, DebtTrackerMonth } from "@/services/debt-tracker.service";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { StatCard } from "@/features/dashboard/components/stat-card";
import type { EditRowData } from "@/features/debt-tracker/components";
import { cn } from "@/lib/utils";

/** Shared pieces of the Debt Tracker views (Summary, Lender Register, Monthly Data). */

export const KIND_LABEL = { LOAN: "Loan", CARD: "Card", PERSON: "Person", OTHER: "Other", COMMITMENT: "Commitment" } as const;
export const TYPE_LABEL: Record<string, string> = { HOME: "Home loan", CAR: "Car loan", PERSONAL: "Personal loan", EDUCATION: "Education loan", OTHER: "Other loans", CARD: "Credit cards", PERSON: "People", GOLD: "Gold loan", BUSINESS: "Business loan" };

export const m0 = (v: Decimal) => formatMoney(v, { decimals: 0 });
export const m2 = (v: Decimal) => formatMoney(v);

export function Change({ value, whole }: { value: Decimal; whole?: boolean }) {
  if (value.isZero()) return <span className="text-muted-foreground">—</span>;
  const down = value.isNegative();
  return <span className={cn("tabular", down ? "text-success" : "text-destructive")}>{down ? "▼" : "▲"} {whole ? m0(value.abs()) : m2(value.abs())}</span>;
}

export const iso = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : "");

export const DUE_BADGE: Record<DueStatus, { label: string; variant: "success" | "warning" | "destructive" | "default" | "secondary" }> = {
  PAID: { label: "Paid", variant: "success" },
  MIN_PAID: { label: "Min. paid", variant: "warning" },
  PART_PAID: { label: "Part paid", variant: "warning" },
  DUE: { label: "Due", variant: "default" },
  OVERDUE: { label: "Overdue", variant: "destructive" },
  NO_DUE: { label: "No due", variant: "secondary" },
};

export function DueCell({ due }: { due: DueInfo | null }) {
  if (!due || !due.dueDate) return <td className="px-3 py-2.5 text-muted-foreground">—</td>;
  const b = DUE_BADGE[due.status];
  return (
    <td className="whitespace-nowrap px-3 py-2.5">
      <p className="tabular">{formatDate(due.dueDate)}{due.source === "entered" && <span className="ml-1 align-super text-[10px] text-primary">●</span>}</p>
      <Badge variant={b.variant} className="mt-0.5 px-1.5 py-0 text-[10px]">{b.label}</Badge>
      {due.amountDue && <p className="tabular text-[11px] text-muted-foreground">{due.label}: {m0(due.amountDue)}{due.minimumDue && due.minimumDue.greaterThan(0) ? ` · min ${m0(due.minimumDue)}` : ""}</p>}
    </td>
  );
}

export const CLOSED_BADGE: Record<ClosedStatus, string> = {
  CLOSED: "Closed",
  FORECLOSED: "Foreclosed",
  CARD_CLOSED: "Card closed",
  REPAID: "Repaid",
  PAID_OFF: "Paid off",
  NO_BALANCE: "No balance",
};
export const closedBadge = (c: { status: ClosedStatus; kind: string }) => (c.status === "PAID_OFF" && c.kind === "CARD" ? "Zero balance" : CLOSED_BADGE[c.status]);
export const shortMonth = (k: string | null) => (k ? monthLabel(parseYearMonth(k)!, "short") : "—");

export function Cell({ value, entered, strong }: { value: Decimal | number | null; entered?: boolean; strong?: boolean }) {
  return (
    <td className={cn("tabular whitespace-nowrap px-3 py-2.5 text-right", strong && "font-semibold")}>
      {value === null ? <span className="text-muted-foreground">—</span> : typeof value === "number" ? value : m2(value)}
      {entered && <span className="ml-1 align-super text-[10px] text-primary" title="Entered by you / from Excel">●</span>}
    </td>
  );
}

export function ClosedDebts({ items }: { items: DebtTrackerMonth["closedLenders"] }) {
  if (items.length === 0) {
    return (
      <EmptyState
        icon={CheckCircle2}
        title="No closed loans or zero-balance cards yet"
        description="When a loan is closed or foreclosed, a card's balance reaches zero, or a lender is fully repaid in the Debt Tracker, it moves here automatically."
      />
    );
  }
  const loans = items.filter((c) => c.kind === "LOAN").length;
  const cards = items.filter((c) => c.kind === "CARD").length;
  const others = items.length - loans - cards;
  const paidOff = items.filter((c) => c.hadDebt);
  const interest = paidOff.reduce((a, c) => a.plus(c.totalInterest), new Decimal(0));
  const paid = paidOff.reduce((a, c) => a.plus(c.totalPaid), new Decimal(0));
  return (
    <>
      <section className="grid grid-cols-2 gap-3 sm:gap-4 xl:grid-cols-4" aria-label="Closed summary">
        <StatCard title="Loans closed" value={String(loans)} icon={CheckCircle2} tone="primary" />
        <StatCard title="Cards at zero" value={String(cards)} icon={Landmark} sub={others ? `+ ${others} other lender(s) repaid` : undefined} />
        <StatCard title="Paid on these" value={m0(paid)} icon={Banknote} sub="While tracked in FinSight360" />
        <StatCard title="Interest & charges paid" value={m0(interest)} icon={Percent} />
      </section>
      <Card>
        <CardHeader>
          <CardTitle>Closed loans &amp; zero-balance cards</CardTitle>
          <CardDescription>
            Worked out from the Debt Tracker: a loan marked closed or foreclosed, a card whose balance is zero, or any lender whose remaining balance has reached zero (within ₹1). They leave the monthly sheet once nothing more happens on them, and come back automatically if you borrow or spend again.
          </CardDescription>
        </CardHeader>
        <CardContent className="px-0 sm:px-6">
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full min-w-[860px] text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th className="px-3 py-2 font-medium">Lender</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                  <th className="px-3 py-2 font-medium">Closed in</th>
                  <th className="px-3 py-2 font-medium">Tracked from</th>
                  <th className="px-3 py-2 font-medium">Last payment</th>
                  <th className="px-3 py-2 text-right font-medium">Total paid</th>
                  <th className="px-3 py-2 text-right font-medium">Interest &amp; charges</th>
                  <th className="px-3 py-2 text-right font-medium">Balance now</th>
                </tr>
              </thead>
              <tbody>
                {items.map((c) => (
                  <tr key={c.key} className="border-b align-top last:border-0 hover:bg-muted/30">
                    <td className="max-w-64 px-3 py-2.5">
                      <div className="flex items-center gap-1.5">
                        {c.href ? <Link href={c.href} className="truncate font-medium hover:underline">{c.name}</Link> : <span className="truncate font-medium">{c.name}</span>}
                        <Badge variant="secondary" className="shrink-0 px-1.5 py-0 text-[10px]">{KIND_LABEL[c.kind]}</Badge>
                      </div>
                      <p className="truncate text-xs text-muted-foreground">{c.detail}</p>
                    </td>
                    <td className="px-3 py-2.5"><Badge variant="success">{closedBadge(c)}</Badge></td>
                    <td className="whitespace-nowrap px-3 py-2.5">{shortMonth(c.closedMonth)}</td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-muted-foreground">{shortMonth(c.firstMonth)}</td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-muted-foreground">{shortMonth(c.lastPaymentMonth)}</td>
                    <td className="tabular whitespace-nowrap px-3 py-2.5 text-right">{m2(c.totalPaid)}</td>
                    <td className="tabular whitespace-nowrap px-3 py-2.5 text-right">{m2(c.totalInterest)}</td>
                    <td className="tabular whitespace-nowrap px-3 py-2.5 text-right font-semibold">{m2(c.finalBalance)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ul className="divide-y md:hidden">
            {items.map((c) => (
              <li key={c.key} className="space-y-1.5 px-4 py-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate font-medium">
                      {c.href ? <Link href={c.href} className="hover:underline">{c.name}</Link> : c.name}{" "}
                      <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">{KIND_LABEL[c.kind]}</Badge>
                    </p>
                    <p className="truncate text-xs text-muted-foreground">{c.detail}</p>
                  </div>
                  <Badge variant="success" className="shrink-0">{closedBadge(c)}</Badge>
                </div>
                <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
                  <div className="flex justify-between gap-2"><dt className="text-muted-foreground">Closed in</dt><dd>{shortMonth(c.closedMonth)}</dd></div>
                  <div className="flex justify-between gap-2"><dt className="text-muted-foreground">Tracked from</dt><dd>{shortMonth(c.firstMonth)}</dd></div>
                  <div className="flex justify-between gap-2"><dt className="text-muted-foreground">Total paid</dt><dd className="tabular">{m2(c.totalPaid)}</dd></div>
                  <div className="flex justify-between gap-2"><dt className="text-muted-foreground">Interest</dt><dd className="tabular">{m2(c.totalInterest)}</dd></div>
                </dl>
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>
    </>
  );
}

type SheetRow = DebtTrackerMonth["rows"][number];

/** What the ✎ dialog needs for one lender in one month. */
export function editDataOf(r: SheetRow, month: string): EditRowData {
  return {
    key: r.key,
    name: r.name,
    kind: r.kind,
    month,
    monthLabel: monthLabel(parseYearMonth(month)!),
    values: {
      opening: r.row.opening.toFixed(2),
      newBorrowing: r.row.newBorrowing.toFixed(2),
      payment: r.row.payment.toFixed(2),
      paidToDate: r.row.paidToDate.toFixed(2),
      interest: r.row.interest.toFixed(2),
      closing: r.row.closing.toFixed(2),
      remainingEmis: r.row.remainingEmis === null ? null : String(r.row.remainingEmis),
    },
    entered: r.row.entered,
    bill: r.bill
      ? {
          statementDate: iso(r.bill.statementDate),
          dueDate: iso(r.bill.dueDate),
          totalDue: r.bill.totalDue.toFixed(2),
          minimumDue: r.bill.minimumDue?.toFixed(2) ?? "",
          purchases: r.bill.purchases?.toFixed(2) ?? "",
          financeCharges: r.bill.financeCharges?.toFixed(2) ?? "",
          source: r.bill.source,
        }
      : null,
    dueDate: iso(r.entryDueDate),
    autoDueDate: r.due && r.due.source !== "entered" && r.due.dueDate ? formatDate(r.due.dueDate) : null,
  };
}
