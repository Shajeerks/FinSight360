import "server-only";
import { prisma } from "@/lib/db";
import { Decimal, roundMoney, sum } from "@/lib/money";
import { DEFAULT_TIMEZONE } from "@/lib/dates";
import {
  financialYearOf,
  fyLabel,
  isEmptyRow,
  monthsBetween,
  nextMonth,
  SETTLED_TOLERANCE,
  type DebtMonthRow,
  type MonthKey,
} from "@/lib/finance/debt-tracker";
import { buildDebtTracker, sheetRowOf, type DebtTracker, type LenderKind, type TrackerLender } from "@/services/debt-tracker.service";

/**
 * Debt Tracker overview: the three views of Shajeer's "Debt Position" sheet.
 *
 * - Summary: one financial year (April–March) at a glance — headline figures for the
 *   reporting month, month-by-month totals, balance by type and active vs closed.
 * - Lender Register: one line per lender for a month, worked out from the monthly figures.
 * - Monthly Data: the month sheet (see getDebtTrackerMonth) or one lender's months.
 *
 * Everything comes from buildDebtTracker, so the three views always agree with each other
 * and with any figure typed into the monthly sheet. Monthly commitments (rent, SIP, chitty)
 * are listed and their dues counted, but they are never counted as debt.
 *
 * Column meanings follow the sheet:
 *   Total outstanding  = what was owed at the start of the month (opening)
 *   Due this month     = card bill / EMI / the amount due you entered
 *   Paid               = payments made in the month
 *   Remaining balance  = what's left at the month end (closing)
 */

const ZERO = new Decimal(0);
const owes = (v: Decimal) => v.greaterThan(SETTLED_TOLERANCE);

const LOAN_TYPE_LABEL: Record<string, string> = { HOME: "Home loan", CAR: "Car loan", PERSONAL: "Personal loan", EDUCATION: "Education loan", OTHER: "Other loan" };

export type RegisterStatus = "ACTIVE" | "PAID_OFF" | "CLOSED" | "COMMITMENT";

/** A lender's month in the sheet's terms. */
export type LenderMonthFigures = {
  outstanding: Decimal;
  due: Decimal;
  paid: Decimal;
  remaining: Decimal;
  interest: Decimal;
  change: Decimal;
};

const figuresOf = (l: TrackerLender, m: MonthKey): LenderMonthFigures | null => {
  const r = l.months.find((x) => x.month === m);
  if (!r) return null;
  const d = l.dues.get(m);
  return {
    outstanding: r.opening,
    due: d && d.status !== "NO_DUE" && d.amountDue ? d.amountDue : ZERO,
    paid: r.payment,
    remaining: r.closing,
    interest: r.interest,
    change: r.changeFromLastMonth,
  };
};

/** Status in a month: Active while something is owed at the month end; Paid off in the month it reached zero. */
export function registerStatusOf(kind: LenderKind, row: DebtMonthRow | null, explicitlyClosed: boolean): RegisterStatus {
  if (kind === "COMMITMENT") return "COMMITMENT";
  if (row && owes(row.closing)) return "ACTIVE";
  if (explicitlyClosed) return "CLOSED";
  if (row && (owes(row.opening) || row.payment.greaterThan(0))) return "PAID_OFF";
  return "CLOSED";
}

const isClosedStatus = (s: RegisterStatus) => s === "PAID_OFF" || s === "CLOSED";

/** Which financial years have data, newest first ("2026" = FY 2026-27). */
function fyOptions(firstMonth: MonthKey, current: MonthKey) {
  const from = financialYearOf(firstMonth);
  const to = financialYearOf(current);
  const out: { value: number; label: string }[] = [];
  for (let y = to; y >= from; y--) out.push({ value: y, label: fyLabel(y) });
  return out;
}

/**
 * The reporting month of a financial year: the current month for this year, March for a past
 * year (never before tracking started).
 */
function reportingMonthOf(fy: number, firstMonth: MonthKey, current: MonthKey): MonthKey {
  const end = `${fy + 1}-03`;
  const m = end < current ? end : current;
  return m < firstMonth ? firstMonth : m;
}

export async function getDebtOverview(
  userId: string,
  opts: { fy?: string | number | null; month?: string | null; timezone?: string; built?: DebtTracker } = {},
) {
  const tz = opts.timezone ?? DEFAULT_TIMEZONE;
  const [t, cards, loans, otherLenders] = await Promise.all([
    opts.built ?? buildDebtTracker(userId, tz),
    prisma.creditCard.findMany({ where: { userId, deletedAt: null }, select: { id: true, paymentDueDay: true } }),
    prisma.loan.findMany({ where: { userId, deletedAt: null }, select: { id: true, loanType: true, emiDueDay: true, name: true, lender: true } }),
    prisma.debtLender.findMany({ where: { userId, deletedAt: null }, select: { id: true, dueDay: true } }),
  ]);

  const options = fyOptions(t.firstMonth, t.current);
  const requestedFy = Number(opts.fy);
  const fy = options.some((o) => o.value === requestedFy) ? requestedFy : financialYearOf(t.current);
  const fyStart = `${fy}-04`;
  const fyEnd = `${fy + 1}-03`;
  const reportingMonth = reportingMonthOf(fy, t.firstMonth, t.current);
  // Months of the year with data so far (April … reporting month).
  const fyMonths = monthsBetween(fyStart < t.firstMonth ? t.firstMonth : fyStart, reportingMonth).filter((m) => m <= fyEnd);
  // All twelve months, for the year's table (later months show as not yet).
  const allFyMonths = monthsBetween(fyStart, fyEnd);

  const dueDay = new Map<string, number | null>();
  for (const c of cards) dueDay.set(`card:${c.id}`, c.paymentDueDay);
  for (const l of loans) dueDay.set(`loan:${l.id}`, l.emiDueDay);
  for (const l of otherLenders) dueDay.set(`lender:${l.id}`, l.dueDay);
  const loanInfo = new Map(loans.map((l) => [`loan:${l.id}`, l]));

  const typeOf = (l: TrackerLender): string => {
    if (l.kind === "CARD") return "Credit card";
    if (l.kind === "COMMITMENT") return "Commitment";
    if (l.kind === "PERSON") return "Person";
    const gold = /\bgold\b/i.test(l.name);
    if (l.kind === "LOAN") {
      const info = loanInfo.get(l.key);
      if (gold && (!info || info.loanType === "OTHER")) return "Gold loan";
      return LOAN_TYPE_LABEL[info?.loanType ?? "OTHER"];
    }
    return gold ? "Gold loan" : "Other lender";
  };

  const debts = t.lenders.filter((l) => l.kind !== "COMMITMENT");
  const commitments = t.lenders.filter((l) => l.kind === "COMMITMENT");
  /** Lenders with anything recorded on or before the month (others haven't started yet). */
  const startedBy = (l: TrackerLender, m: MonthKey) => l.months.some((r) => r.month <= m && !isEmptyRow(r));

  // ── Month-by-month totals for the year ──
  const monthTotals = allFyMonths.map((m) => {
    const inRange = m >= t.firstMonth && m <= reportingMonth;
    if (!inRange) return { month: m, hasData: false, outstanding: ZERO, due: ZERO, paid: ZERO, remaining: ZERO, interest: ZERO, commitmentsDue: ZERO, commitmentsPaid: ZERO };
    const debtFigs = debts.map((l) => figuresOf(l, m)).filter((f): f is LenderMonthFigures => f !== null);
    const comFigs = commitments.map((l) => figuresOf(l, m)).filter((f): f is LenderMonthFigures => f !== null);
    const total = (fs: LenderMonthFigures[], pick: (f: LenderMonthFigures) => Decimal) => roundMoney(sum(fs.map(pick)));
    return {
      month: m,
      hasData: true,
      outstanding: total(debtFigs, (f) => f.outstanding),
      due: total(debtFigs, (f) => f.due),
      paid: total(debtFigs, (f) => f.paid),
      remaining: total(debtFigs, (f) => f.remaining),
      interest: total(debtFigs, (f) => f.interest),
      commitmentsDue: total(comFigs, (f) => f.due),
      commitmentsPaid: total(comFigs, (f) => f.paid),
    };
  });
  const totalsOf = (m: MonthKey) => monthTotals.find((x) => x.month === m && x.hasData) ?? null;

  // ── Register for a month (defaults to the reporting month) ──
  const registerMonth = opts.month && /^\d{4}-\d{2}$/.test(opts.month) && opts.month >= t.firstMonth && opts.month <= t.current ? opts.month : reportingMonth;
  const register = buildRegister(registerMonth);

  function buildRegister(m: MonthKey) {
    const prev = nextMonth(m, -1);
    return t.lenders
      .filter((l) => startedBy(l, m))
      .map((l) => {
        const row = l.months.find((r) => r.month === m) ?? null;
        const prevRow = l.months.find((r) => r.month === prev) ?? null;
        const f = figuresOf(l, m);
        const status = registerStatusOf(l.kind, row, l.closed);
        const due = l.dues.get(m) ?? null;
        return {
          key: l.key,
          name: l.name,
          kind: l.kind,
          type: typeOf(l),
          detail: l.detail,
          href: l.href,
          dueDay: dueDay.get(l.key) ?? (due?.dueDate ? due.dueDate.getUTCDate() : null),
          dueDate: due?.dueDate ?? null,
          dueStatus: due?.status ?? null,
          status,
          outstanding: f?.outstanding ?? ZERO,
          due: f?.due ?? ZERO,
          paid: f?.paid ?? ZERO,
          remaining: f?.remaining ?? ZERO,
          prevRemaining: prevRow?.closing ?? ZERO,
          change: f?.change ?? ZERO,
          entered: row?.entered.length ? true : false,
        };
      })
      .sort((a, b) => {
        const rank = (s: RegisterStatus) => (s === "ACTIVE" ? 0 : s === "PAID_OFF" ? 1 : s === "COMMITMENT" ? 2 : 3);
        return rank(a.status) - rank(b.status) || b.outstanding.comparedTo(a.outstanding) || a.name.localeCompare(b.name);
      });
  }

  // ── Headline figures for the reporting month ──
  const reportRegister = registerMonth === reportingMonth ? register : buildRegister(reportingMonth);
  const cur = totalsOf(reportingMonth);
  const prev = totalsOf(nextMonth(reportingMonth, -1));
  const first = monthTotals.find((x) => x.hasData) ?? null;
  const debtsReported = reportRegister.filter((r) => r.status !== "COMMITMENT");
  const active = debtsReported.filter((r) => r.status === "ACTIVE");
  const closed = debtsReported.filter((r) => isClosedStatus(r.status));
  const kpis = {
    month: reportingMonth,
    outstanding: cur?.outstanding ?? ZERO,
    remaining: cur?.remaining ?? ZERO,
    changeVsPrev: cur && prev ? roundMoney(cur.outstanding.minus(prev.outstanding)) : null,
    changeSinceStart: cur && first && first.month !== cur.month ? roundMoney(cur.outstanding.minus(first.outstanding)) : null,
    startMonth: first?.month ?? null,
    due: cur?.due ?? ZERO,
    paid: cur?.paid ?? ZERO,
    commitmentsDue: cur?.commitmentsDue ?? ZERO,
    commitmentsPaid: cur?.commitmentsPaid ?? ZERO,
    prevPaid: prev ? prev.paid.plus(prev.commitmentsPaid) : null,
    prevDue: prev ? prev.due.plus(prev.commitmentsDue) : null,
    active: active.length,
    closed: closed.length,
    commitments: reportRegister.length - debtsReported.length,
    total: debtsReported.length,
    interestFy: roundMoney(sum(monthTotals.filter((x) => x.hasData).map((x) => x.interest))),
    paidFy: roundMoney(sum(monthTotals.filter((x) => x.hasData).map((x) => x.paid.plus(x.commitmentsPaid)))),
  };

  // ── Where the balance sits (active debts, reporting month) ──
  const byTypeMap = new Map<string, { type: string; accounts: number; outstanding: Decimal }>();
  for (const r of active) {
    const g = byTypeMap.get(r.type) ?? { type: r.type, accounts: 0, outstanding: ZERO };
    g.accounts += 1;
    g.outstanding = g.outstanding.plus(r.outstanding.greaterThan(0) ? r.outstanding : r.remaining);
    byTypeMap.set(r.type, g);
  }
  const byType = [...byTypeMap.values()].map((g) => ({ ...g, outstanding: roundMoney(g.outstanding) })).sort((a, b) => b.outstanding.comparedTo(a.outstanding));

  // ── Interest and payments by lender this year (for tax time and to see what costs most) ──
  const byLender = debts
    .map((l) => {
      const ms = l.months.filter((r) => fyMonths.includes(r.month));
      return { key: l.key, name: l.name, type: typeOf(l), interest: roundMoney(sum(ms.map((r) => r.interest))), paid: roundMoney(sum(ms.map((r) => r.payment))) };
    })
    .filter((x) => !x.interest.isZero() || !x.paid.isZero())
    .sort((a, b) => b.interest.comparedTo(a.interest));

  // Every lender ever tracked, for the Monthly Data lender filter.
  const lenderOptions = t.lenders
    .filter((l) => l.months.some((r) => !isEmptyRow(r)))
    .map((l) => ({ key: l.key, name: l.name, type: typeOf(l) }))
    .sort((a, b) => a.name.localeCompare(b.name));

  return {
    current: t.current,
    firstMonth: t.firstMonth,
    fy,
    fyLabel: fyLabel(fy),
    fyOptions: options,
    reportingMonth,
    isCurrentFy: fy === financialYearOf(t.current),
    monthTotals,
    kpis,
    byType,
    byLender,
    registerMonth,
    register,
    lenderOptions,
    /** Closed loans, zero-balance cards and repaid lenders as of today, with what was paid on them. */
    closedLenders: t.closedLenders,
    /** Month keys a user can pick (newest first). */
    months: monthsBetween(t.firstMonth, t.current).reverse(),
    /** One lender's months in the year, as monthly-sheet rows (for the Monthly Data lender view). */
    lenderHistory(key: string) {
      const l = t.lenders.find((x) => x.key === key);
      if (!l) return null;
      const settledKeys = new Set(t.closedLenders.map((c) => c.key));
      const months = fyMonths.map((m) => ({ month: m, line: sheetRowOf(l, m, settledKeys) }));
      const rows = months.filter((x) => x.line !== null) as { month: MonthKey; line: NonNullable<ReturnType<typeof sheetRowOf>> }[];
      return {
        key: l.key,
        name: l.name,
        kind: l.kind,
        type: typeOf(l),
        detail: l.detail,
        href: l.href,
        rows,
        totals: {
          paid: roundMoney(sum(rows.map((r) => r.line.row.payment))),
          interest: roundMoney(sum(rows.map((r) => r.line.row.interest))),
          newBorrowing: roundMoney(sum(rows.map((r) => r.line.row.newBorrowing))),
        },
      };
    },
  };
}

export type DebtOverview = Awaited<ReturnType<typeof getDebtOverview>>;
export type RegisterRow = DebtOverview["register"][number];
