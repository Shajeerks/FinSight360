import "server-only";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { parseOrThrow } from "@/lib/api";
import { audit, AuditAction } from "@/lib/audit";
import { AppError, NotFoundError } from "@/lib/errors";
import type { RequestMeta } from "@/lib/security/request";
import { Decimal, roundMoney, sum, toDecimal } from "@/lib/money";
import { countableWhere } from "@/lib/transactions/countable";
import { DEFAULT_TIMEZONE, todayInTimezone } from "@/lib/dates";
import {
  buildLenderMonths,
  effectiveRate,
  financialYearOf,
  fyLabel,
  isEmptyRow,
  isIdleSettledRow,
  monthEnd,
  monthKey,
  monthStart,
  monthsBetween,
  nextMonth,
  settlementOf,
  type AutoMonth,
  type DebtMonthRow,
  type MonthKey,
  type MonthOverride,
} from "@/lib/finance/debt-tracker";
import ExcelJS from "exceljs";
import Papa from "papaparse";
import { cellValue, readDebtWorkbook } from "@/lib/import/debt-excel";
import { fyStartFromName, isFySheet, parseFySheet, type FyIncome, type FyLender } from "@/lib/import/debt-fy-sheet";
import { applyEmiSchema, cardBillSchema, debtEntrySchema, debtExcelCommitSchema, debtLenderSchema, lenderKeySchema, monthParam } from "@/validators/debt-tracker";
import { recordLoanPayment } from "@/services/loan.service";
import { syncCardBill } from "@/services/card-bill.service";

/**
 * Debt tracker: one sheet per calendar month, one row per lender (credit cards,
 * loans and other lenders), worked out from the ledger, loan schedules and
 * uploaded statements. Figures entered by hand (or imported from Excel) are
 * stored separately in DebtMonthEntry and never change the ledger.
 */

const NO_META: RequestMeta = { ip: null, userAgent: null };
const ZERO = new Decimal(0);
const MAX_HISTORY_MONTHS = 120;

export type LenderKind = "CARD" | "LOAN" | "PERSON" | "OTHER" | "COMMITMENT";

export type SourceNote = { kind: "statement" | "ledger" | "schedule" | "bank-match" | "entered" | "rate"; text: string };

export type MatchedEmi = { transactionId: string; date: Date; amount: Decimal; description: string; account: string | null };

export type TrackerLender = {
  key: string;
  name: string;
  kind: LenderKind;
  detail: string;
  href: string | null;
  closed: boolean;
  months: DebtMonthRow[];
  /** Per month: where the numbers came from, EMIs found in bank statements not yet applied. */
  notes: Map<MonthKey, SourceNote[]>;
  pendingEmis: Map<MonthKey, MatchedEmi[]>;
  /** Card bills by the month they were generated in. */
  bills: Map<MonthKey, BillInfo>;
  /** Payment due per month (card bill / EMI due date / a date you entered). */
  dues: Map<MonthKey, DueInfo>;
  annualRatePct: Decimal | null;
};

export type BillInfo = {
  statementId: string | null;
  source: "upload" | "manual" | "card";
  statementDate: Date;
  dueDate: Date | null;
  totalDue: Decimal;
  minimumDue: Decimal | null;
  purchases: Decimal | null;
  paymentsCredits: Decimal | null;
  financeCharges: Decimal | null;
  previousBalance: Decimal | null;
};

export type DueStatus = "PAID" | "MIN_PAID" | "PART_PAID" | "DUE" | "OVERDUE" | "NO_DUE";
export type DueInfo = { dueDate: Date | null; amountDue: Decimal | null; minimumDue: Decimal | null; paid: Decimal; status: DueStatus; source: "statement" | "schedule" | "entered"; label: string };

const fmtDay = (d: Date) => d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", timeZone: "UTC" });
const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
/** The given day in a month, clamped to its last day (31 → 30 Nov). */
function dayInMonth(month: MonthKey, day: number): Date {
  const [y, m] = month.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1, Math.min(day, last)));
}

function dueStatus(i: {
  dueDate: Date | null;
  amountDue: Decimal | null;
  minimumDue: Decimal | null;
  paid: Decimal;
  today: Date;
  source: DueInfo["source"];
  label: string;
  /** The balance was cleared (≤ ₹1 left) — e.g. a loan's last, smaller EMI. Counts as paid. */
  cleared?: boolean;
}): DueInfo {
  const amount = i.amountDue;
  let status: DueStatus;
  if (amount !== null && amount.lessThanOrEqualTo(0)) status = "NO_DUE";
  else if (amount !== null && i.paid.greaterThanOrEqualTo(amount.minus(1))) status = "PAID";
  else if (amount === null && i.paid.greaterThan(0)) status = "PAID";
  else if (i.cleared && i.paid.greaterThan(0)) status = "PAID";
  else if (i.minimumDue && i.minimumDue.greaterThan(0) && i.paid.greaterThanOrEqualTo(i.minimumDue.minus(1))) status = "MIN_PAID";
  else if (i.dueDate && i.today > i.dueDate) status = "OVERDUE";
  else if (i.paid.greaterThan(0)) status = "PART_PAID";
  else status = "DUE";
  return { dueDate: i.dueDate, amountDue: amount, minimumDue: i.minimumDue, paid: roundMoney(i.paid), status, source: i.source, label: i.label };
}

// ───────────────────────────── helpers ─────────────────────────────

const STOP_WORDS = new Set(["bank", "ltd", "limited", "finance", "financial", "services", "the", "of", "india", "pvt", "private", "co", "company", "loan", "loans", "card", "credit", "housing", "capital", "nbfc", "and"]);

function keywords(...texts: (string | null | undefined)[]): string[] {
  const words = new Set<string>();
  for (const t of texts) {
    for (const w of (t ?? "").toUpperCase().split(/[^A-Z0-9]+/)) {
      if (w.length >= 3 && !STOP_WORDS.has(w.toLowerCase())) words.add(w);
    }
  }
  return [...words];
}

function containsWord(haystack: string, word: string) {
  return new RegExp(`(^|[^A-Z0-9])${word}([^A-Z0-9]|$)`).test(haystack);
}

const byMonth = <T extends { transactionDate: Date }>(rows: T[]) => {
  const m = new Map<MonthKey, T[]>();
  for (const r of rows) {
    const k = monthKey(r.transactionDate);
    const list = m.get(k);
    if (list) list.push(r);
    else m.set(k, [r]);
  }
  return m;
};

function overrideOf(e: { openingOutstanding: Decimal | null; newBorrowing: Decimal | null; payment: Decimal | null; paidToDate: Decimal | null; interest: Decimal | null; closingOutstanding: Decimal | null; remainingEmis: number | null }): MonthOverride {
  return {
    openingOutstanding: e.openingOutstanding,
    newBorrowing: e.newBorrowing,
    payment: e.payment,
    paidToDate: e.paidToDate,
    interest: e.interest,
    closingOutstanding: e.closingOutstanding,
    remainingEmis: e.remainingEmis,
  };
}

const minKey = (...keys: (MonthKey | null | undefined)[]) => keys.filter((k): k is MonthKey => !!k).sort()[0];

// ───────────────────────────── the tracker ─────────────────────────────

export async function buildDebtTracker(userId: string, timezone = DEFAULT_TIMEZONE) {
  const today = todayInTimezone(timezone);
  const current = monthKey(today);
  const floor = nextMonth(current, -MAX_HISTORY_MONTHS);

  const [cards, loans, lenders, entries, cardTxns, borrowingTxns, debitCandidates, cardStatements] = await Promise.all([
    prisma.creditCard.findMany({ where: { userId, deletedAt: null }, orderBy: { createdAt: "asc" } }),
    prisma.loan.findMany({
      where: { userId, deletedAt: null },
      orderBy: { createdAt: "asc" },
      include: {
        schedule: { select: { id: true, installmentNumber: true, dueDate: true } },
        payments: { where: { deletedAt: null }, select: { id: true, paymentDate: true, paymentType: true, amount: true, principalComponent: true, interestComponent: true, chargesComponent: true, isOpening: true, scheduleId: true, transactionId: true } },
      },
    }),
    prisma.debtLender.findMany({ where: { userId, deletedAt: null }, orderBy: { createdAt: "asc" } }),
    prisma.debtMonthEntry.findMany({ where: { userId } }),
    prisma.transaction.findMany({
      where: countableWhere(userId, { creditCardId: { not: null } }),
      select: { id: true, creditCardId: true, transactionDate: true, amount: true, direction: true, transactionType: true },
    }),
    prisma.transaction.findMany({
      where: countableWhere(userId, { transactionType: "BORROWING", creditCardId: null }),
      select: { id: true, transactionDate: true, amount: true, direction: true, description: true, merchantName: true },
    }),
    // Money paid out of a bank/cash account that isn't yet a loan payment: possible EMIs.
    prisma.transaction.findMany({
      where: countableWhere(userId, {
        direction: "DEBIT",
        OR: [{ bankAccountId: { not: null } }, { cashAccountId: { not: null } }],
        creditCardId: null,
        transferGroupId: null,
        transactionType: { in: ["EMI", "EXPENSE", "OTHER", "TRANSFER"] },
        loanPayment: { is: null },
      }),
      select: {
        id: true, transactionDate: true, amount: true, description: true, merchantName: true, transactionType: true, loanId: true,
        bankAccount: { select: { nickname: true } }, cashAccount: { select: { name: true } },
      },
    }),
    // Card bills: statements with a total due (uploaded or typed in).
    prisma.statement.findMany({
      where: { userId, deletedAt: null, type: "CREDIT_CARD", creditCardId: { not: null }, totalDue: { not: null }, statementDate: { not: null } },
      select: { id: true, creditCardId: true, importId: true, createdAt: true, statementDate: true, dueDate: true, totalDue: true, minimumDue: true, purchases: true, paymentsCredits: true, financeCharges: true, previousBalance: true },
    }),
  ]);

  const entryMap = new Map<string, Map<MonthKey, (typeof entries)[number]>>();
  for (const e of entries) {
    const k = monthKey(e.month);
    if (!entryMap.has(e.lenderKey)) entryMap.set(e.lenderKey, new Map());
    entryMap.get(e.lenderKey)!.set(k, e);
  }
  const overridesFor = (key: string) => new Map([...(entryMap.get(key) ?? new Map()).entries()].map(([k, e]) => [k, overrideOf(e)]));
  const firstEntered = (key: string) => [...(entryMap.get(key)?.keys() ?? [])].sort()[0];

  const out: TrackerLender[] = [];

  // ── Credit cards: billing cycles ──
  // A month's row covers the cycle that ends on the bill generated that month (or the
  // month end when there's no bill yet). A bill's total due IS that month's remaining
  // balance; interest & charges are then the balancing figure.
  for (const card of cards) {
    const key = `card:${card.id}`;
    const txns = cardTxns.filter((t) => t.creditCardId === card.id).sort((a, b) => a.transactionDate.getTime() - b.transactionDate.getTime());
    const bills = new Map<MonthKey, BillInfo>();
    for (const s of cardStatements.filter((x) => x.creditCardId === card.id).sort((a, b) => a.statementDate!.getTime() - b.statementDate!.getTime() || a.createdAt.getTime() - b.createdAt.getTime())) {
      bills.set(monthKey(s.statementDate!), {
        statementId: s.id,
        source: s.importId ? "upload" : "manual",
        statementDate: s.statementDate!,
        dueDate: s.dueDate,
        totalDue: s.totalDue!,
        minimumDue: s.minimumDue,
        purchases: s.purchases,
        paymentsCredits: s.paymentsCredits,
        financeCharges: s.financeCharges,
        previousBalance: s.previousBalance,
      });
    }
    // The bill typed on the card itself (Credit Cards page) when no statement covers that month.
    if (card.lastStatementDate && card.totalAmountDue.greaterThan(0) && !bills.has(monthKey(card.lastStatementDate))) {
      bills.set(monthKey(card.lastStatementDate), { statementId: null, source: "card", statementDate: card.lastStatementDate, dueDate: card.currentDueDate, totalDue: card.totalAmountDue, minimumDue: card.minimumAmountDue, purchases: null, paymentsCredits: null, financeCharges: null, previousBalance: null });
    }
    const firstTxn = txns[0] ? monthKey(txns[0].transactionDate) : null;
    const firstBill = [...bills.keys()].sort()[0];
    const start = minKey(firstEntered(key), firstTxn, firstBill, monthKey(card.createdAt)) ?? current;
    const range = monthsBetween(start < floor ? floor : start, current);
    const periodEnd = (m: MonthKey) => bills.get(m)?.statementDate ?? monthEnd(m);
    const notes = new Map<MonthKey, SourceNote[]>();
    const billOf = new Map<MonthKey, BillInfo>();
    let prevEnd: Date | null = null;
    const auto = (m: MonthKey): AutoMonth => {
      const from = prevEnd ? new Date(prevEnd.getTime() + 86400000) : monthStart(m);
      const to = periodEnd(m);
      prevEnd = to;
      const inCycle = txns.filter((t) => t.transactionDate >= from && t.transactionDate <= to);
      let spends = ZERO, payment = ZERO, charges = ZERO;
      for (const t of inCycle) {
        const amt = toDecimal(t.amount);
        if (t.transactionType === "CARD_PAYMENT") payment = payment.plus(amt);
        else if (t.transactionType === "BORROWING") spends = spends.plus(amt);
        else if (t.direction === "DEBIT" && (t.transactionType === "FEE" || t.transactionType === "INTEREST")) charges = charges.plus(amt);
        else if (t.direction === "DEBIT") spends = spends.plus(amt);
        else spends = spends.minus(amt); // refunds / reversals
      }
      const bill = bills.get(m);
      const n: SourceNote[] = [];
      const cycle = `${fmtDay(from)} – ${fmtDay(to)}`;
      const spendTxns = inCycle.filter((t) => t.transactionType !== "CARD_PAYMENT").length;
      if (bill) {
        billOf.set(m, bill);
        n.push({ kind: "statement", text: `Bill of ${fmtDay(bill.statementDate)} (${bill.source === "upload" ? "uploaded statement" : bill.source === "manual" ? "entered by you" : "from the card"}): total due ₹${bill.totalDue.toFixed(2)} · cycle ${cycle}` });
        // Card statement not uploaded (no card spends in the ledger for the bill's month): use the purchases printed on the bill.
        const billWindow = new Date(bill.statementDate.getTime() - 35 * 86400000);
        const ledgerSpends = txns.some((t) => t.transactionType !== "CARD_PAYMENT" && t.transactionDate > billWindow && t.transactionDate <= bill.statementDate);
        if (!ledgerSpends && bill.purchases) spends = toDecimal(bill.purchases);
        if (!ledgerSpends && !bill.purchases && spendTxns === 0) n.push({ kind: "ledger", text: "Spends aren't known for this cycle (card statement not uploaded), so they're included in interest & charges." });
      } else {
        n.push({ kind: "ledger", text: inCycle.length ? `${inCycle.length} card transaction(s) · ${cycle}` : `No card transactions · ${cycle}. Upload the card statement or add this month's bill.` });
      }
      notes.set(m, n);
      return { newBorrowing: spends, payment, interest: () => charges, closing: bill ? toDecimal(bill.totalDue) : null, remainingEmis: null };
    };
    // Outstanding before the first month shown = opening + everything before it.
    const before = txns.filter((t) => monthKey(t.transactionDate) < range[0]);
    const baseOpening = before.reduce((acc, t) => {
      const amt = toDecimal(t.amount);
      if (t.transactionType === "CARD_PAYMENT") return acc.minus(amt);
      if (t.transactionType === "BORROWING" || t.direction === "DEBIT") return acc.plus(amt);
      return acc.minus(amt);
    }, toDecimal(card.openingOutstanding));
    const paidBefore = sum(before.filter((t) => t.transactionType === "CARD_PAYMENT").map((t) => t.amount));
    const months = buildLenderMonths(range, baseOpening, paidBefore, auto, overridesFor(key));

    // Due date per month: the bill falling due this month, else the bill generated this month.
    const allBills = [...bills.values()].sort((a, b) => a.statementDate.getTime() - b.statementDate.getTime());
    const dues = new Map<MonthKey, DueInfo>();
    for (const m of range) {
      const bill = allBills.find((b) => b.dueDate && monthKey(b.dueDate) === m) ?? billOf.get(m);
      if (!bill) continue;
      const next = allBills.find((b) => b.statementDate > bill.statementDate);
      const until = next ? next.statementDate : today;
      let paid = sum(txns.filter((t) => t.transactionType === "CARD_PAYMENT" && t.transactionDate > bill.statementDate && t.transactionDate <= until).map((t) => t.amount));
      if (!next && card.lastStatementDate?.getTime() === bill.statementDate.getTime()) paid = paid.plus(card.paidOnBill);
      // A payment you typed into the tracker for this month counts too (e.g. card payments seen
      // only in a bank statement that wasn't uploaded, or entered from the card statement).
      // The next card statement's "payments / credits" shows what reached this bill, even when
      // the bank statement with the payment wasn't uploaded.
      if (next?.paymentsCredits) paid = Decimal.max(paid, toDecimal(next.paymentsCredits));
      const row = months.find((r) => r.month === m);
      if (row?.entered.includes("payment")) paid = Decimal.max(paid, row.payment);
      dues.set(m, dueStatus({ dueDate: bill.dueDate, amountDue: bill.totalDue, minimumDue: bill.minimumDue, paid, today, source: "statement", label: `Bill of ${fmtDay(bill.statementDate)}`, cleared: Boolean(row && row.closing.lessThanOrEqualTo(1)) }));
    }
    out.push({
      key,
      name: `${card.bankName} ${card.cardName}`.trim(),
      kind: "CARD",
      detail: `Credit card ••${card.last4}`,
      href: `/credit-cards`,
      closed: card.status === "CLOSED",
      months,
      notes,
      pendingEmis: new Map(),
      bills,
      dues,
      annualRatePct: null,
    });
  }

  // ── Loans: payments recorded on the loan + EMIs found in bank statements ──
  const claimed = new Set<string>();
  const loanMatches = new Map<string, MatchedEmi[]>();
  // Match debits to loans: exact EMI amount (±₹1) with an EMI label or the lender's name, or the lender's name on an EMI.
  const activeLoans = loans.filter((l) => l.status === "ACTIVE" || l.payments.some((p) => !p.isOpening));
  for (const pass of ["amount+name", "amount+emi", "name+emi"] as const) {
    for (const loan of activeLoans) {
      const words = keywords(loan.lender, loan.accountLast4);
      const lastOpening = loan.payments.filter((p) => p.isOpening).reduce<Date | null>((a, p) => (!a || p.paymentDate > a ? p.paymentDate : a), null);
      const earliest = new Date(loan.firstEmiDate.getTime() - 10 * 86400000);
      for (const t of debitCandidates) {
        if (claimed.has(t.id) || (t.loanId && t.loanId !== loan.id)) continue;
        if (t.transactionDate < earliest || (lastOpening && t.transactionDate <= lastOpening)) continue;
        if (loan.closureDate && t.transactionDate > loan.closureDate) continue;
        const hay = `${t.description} ${t.merchantName ?? ""}`.toUpperCase();
        const nameHit = words.some((w) => containsWord(hay, w));
        const amountHit = toDecimal(t.amount).minus(loan.emiAmount).abs().lessThanOrEqualTo(1);
        const isEmi = t.transactionType === "EMI" || /\bEMI\b|\bLOAN\b|\bNACH\b|\bECS\b|\bACH\b/.test(hay);
        const ok = pass === "amount+name" ? amountHit && nameHit : pass === "amount+emi" ? amountHit && isEmi && t.transactionType === "EMI" : nameHit && t.transactionType === "EMI";
        if (!ok && t.loanId !== loan.id) continue;
        // Already recorded on the loan by hand (same amount within 3 days)? Then it's that payment.
        const recorded = loan.payments.some((p) => !p.isOpening && p.transactionId && Math.abs(p.paymentDate.getTime() - t.transactionDate.getTime()) <= 3 * 86400000 && toDecimal(p.amount).equals(t.amount));
        if (recorded) continue;
        claimed.add(t.id);
        const list = loanMatches.get(loan.id) ?? [];
        list.push({ transactionId: t.id, date: t.transactionDate, amount: toDecimal(t.amount), description: t.description, account: t.bankAccount?.nickname ?? t.cashAccount?.name ?? null });
        loanMatches.set(loan.id, list);
      }
    }
  }

  for (const loan of loans) {
    const key = `loan:${loan.id}`;
    const matched = (loanMatches.get(loan.id) ?? []).sort((a, b) => a.date.getTime() - b.date.getTime());
    // "Outstanding as per bank" entered on the loan creates an extra principal entry dated the
    // day it was entered. It is a correction of the past, not money paid that month: shown as
    // an adjustment in the month the loan started, never as a payment.
    const isCorrection = (p: (typeof loan.payments)[number]) => p.isOpening && p.paymentType === "PREPAYMENT";
    const correction = sum(loan.payments.filter(isCorrection).map((p) => p.principalComponent));
    const paymentsByMonth = new Map<MonthKey, typeof loan.payments>();
    for (const p of loan.payments.filter((x) => !isCorrection(x))) {
      const k = monthKey(p.paymentDate);
      paymentsByMonth.set(k, [...(paymentsByMonth.get(k) ?? []), p]);
    }
    const matchedByMonth = new Map<MonthKey, MatchedEmi[]>();
    for (const m of matched) {
      const k = monthKey(m.date);
      matchedByMonth.set(k, [...(matchedByMonth.get(k) ?? []), m]);
    }
    const dueMonths = new Set(loan.schedule.map((r) => monthKey(r.dueDate)));
    const firstPaidOn = new Map<string, Date>();
    for (const p of loan.payments) {
      if (!p.scheduleId) continue;
      const cur = firstPaidOn.get(p.scheduleId);
      if (!cur || p.paymentDate < cur) firstPaidOn.set(p.scheduleId, p.paymentDate);
    }
    const disbursed = monthKey(loan.startDate);
    const start = minKey(firstEntered(key), disbursed) ?? current;
    const range = monthsBetween(start < floor ? floor : start, current);
    const monthlyRate = toDecimal(loan.interestRate).dividedBy(1200);
    const closedFrom = loan.status !== "ACTIVE" && loan.closureDate ? monthKey(loan.closureDate) : null;
    const notes = new Map<MonthKey, SourceNote[]>();
    let matchedSoFar = 0;

    const auto = (m: MonthKey): AutoMonth => {
      const paid = paymentsByMonth.get(m) ?? [];
      const bank = matchedByMonth.get(m) ?? [];
      matchedSoFar += bank.length;
      const end = monthEnd(m);
      const paidRows = loan.schedule.filter((r) => {
        const d = firstPaidOn.get(r.id);
        return d && d <= end;
      }).length;
      const remaining = closedFrom && m >= closedFrom ? 0 : Math.max(loan.schedule.length - paidRows - matchedSoFar, 0);
      const recordedInterest = sum(paid.map((p) => toDecimal(p.interestComponent).plus(p.chargesComponent)));
      const payment = sum([...paid.map((p) => p.amount), ...bank.map((b) => b.amount)]);
      const n: SourceNote[] = [];
      if (paid.length) n.push({ kind: "schedule", text: `${paid.length} payment(s) recorded on the loan${paid.some((p) => p.isOpening) ? " (incl. paid before FinSight360)" : ""}` });
      if (bank.length) n.push({ kind: "bank-match", text: `${bank.length} EMI debit(s) found in your bank statement — interest estimated at ${toDecimal(loan.interestRate).toFixed(2)}% a year until applied to the loan` });
      const adjustment = m === range[0] && correction.greaterThan(0) ? correction.negated() : ZERO;
      if (!adjustment.isZero()) n.push({ kind: "schedule", text: `Includes a −₹${correction.toFixed(2)} adjustment so the balance matches the lender's outstanding you entered (principal repaid before FinSight360 — not a payment this month)` });
      notes.set(m, n);
      return {
        adjustment,
        newBorrowing: m === disbursed ? toDecimal(loan.originalPrincipal) : ZERO,
        payment,
        interest: (opening) => {
          if (opening.lessThanOrEqualTo(0)) return recordedInterest;
          // Interest the lender charges this month: from recorded payments, or
          // one month on the opening balance for a due / bank-found EMI.
          if (paid.length && !bank.length) return recordedInterest;
          if (bank.length || (dueMonths.has(m) && !(closedFrom && m >= closedFrom))) return recordedInterest.plus(roundMoney(opening.times(monthlyRate)));
          return recordedInterest;
        },
        remainingEmis: remaining,
      };
    };
    const pendingEmis = new Map<MonthKey, MatchedEmi[]>();
    for (const [k, v] of matchedByMonth) pendingEmis.set(k, v);
    const months = buildLenderMonths(range, ZERO, ZERO, auto, overridesFor(key));
    // EMI due date for the month from the schedule; paid = what was paid in the month.
    const dues = new Map<MonthKey, DueInfo>();
    for (const r of months) {
      const row = loan.schedule.filter((x) => monthKey(x.dueDate) === r.month).sort((a, b) => a.installmentNumber - b.installmentNumber)[0];
      if (!row) continue;
      dues.set(r.month, dueStatus({ dueDate: row.dueDate, amountDue: toDecimal(loan.emiAmount), minimumDue: null, paid: r.payment, today, source: "schedule", label: `EMI #${row.installmentNumber}`, cleared: r.closing.lessThanOrEqualTo(1) }));
    }
    out.push({
      key,
      name: loan.lender === loan.name ? loan.name : `${loan.lender} — ${loan.name}`,
      kind: "LOAN",
      detail: `${loan.loanType.charAt(0)}${loan.loanType.slice(1).toLowerCase()} loan · EMI ₹${toDecimal(loan.emiAmount).toFixed(0)} · ${toDecimal(loan.interestRate).toFixed(2)}%`,
      href: `/loans/${loan.id}`,
      closed: loan.status !== "ACTIVE",
      months,
      notes,
      pendingEmis,
      bills: new Map(),
      dues,
      annualRatePct: toDecimal(loan.interestRate),
    });
  }

  // ── Other lenders (people etc.): "Loan / borrowing" transactions that mention them ──
  for (const l of lenders) {
    const key = `lender:${l.id}`;
    const needle = (l.matchText ?? l.name).toUpperCase().replace(/\s+/g, " ").trim();
    const txns = needle.length >= 3 ? borrowingTxns.filter((t) => `${t.description} ${t.merchantName ?? ""}`.toUpperCase().replace(/\s+/g, " ").includes(needle)) : [];
    const months = byMonth(txns);
    const startDate = l.openingDate ?? l.createdAt;
    const start = minKey(firstEntered(key), [...months.keys()].sort()[0], monthKey(startDate)) ?? current;
    const end = l.closedAt && monthKey(l.closedAt) < current ? monthKey(l.closedAt) : current;
    const range = monthsBetween(start < floor ? floor : start, end < start ? start : end);
    const rate = toDecimal(l.monthlyRatePct).dividedBy(100);
    const notes = new Map<MonthKey, SourceNote[]>();
    const auto = (m: MonthKey): AutoMonth => {
      let borrowed = ZERO, repaid = ZERO;
      for (const t of months.get(m) ?? []) {
        if (t.direction === "CREDIT") borrowed = borrowed.plus(t.amount);
        else repaid = repaid.plus(t.amount);
      }
      const n: SourceNote[] = [];
      if (months.get(m)?.length) n.push({ kind: "ledger", text: `${months.get(m)!.length} "Loan / borrowing" transaction(s) mentioning “${l.matchText ?? l.name}”` });
      if (rate.greaterThan(0)) n.push({ kind: "rate", text: `Interest at ${toDecimal(l.monthlyRatePct).toFixed(2)}% a month on the opening balance` });
      notes.set(m, n);
      return { newBorrowing: borrowed, payment: repaid, interest: (o) => (o.greaterThan(0) ? roundMoney(o.times(rate)) : ZERO), remainingEmis: null };
    };
    const before = txns.filter((t) => monthKey(t.transactionDate) < range[0]);
    const baseOpening = before.reduce((a, t) => (t.direction === "CREDIT" ? a.plus(t.amount) : a.minus(t.amount)), toDecimal(l.openingOutstanding));
    out.push({
      key,
      name: l.name,
      kind: l.kind,
      detail: l.kind === "PERSON" ? "Borrowed from a person" : l.kind === "COMMITMENT" ? `Monthly commitment${l.dueDay ? ` · due on the ${ordinal(l.dueDay)}` : ""}` : "Other lender",
      href: null,
      closed: Boolean(l.closedAt),
      months: buildLenderMonths(range, baseOpening, 0, auto, overridesFor(key)),
      notes,
      pendingEmis: new Map(),
      bills: new Map(),
      dues: new Map(),
      annualRatePct: toDecimal(l.monthlyRatePct).times(12),
    });
  }

  // A due date you entered for a month replaces the automatic one.
  for (const l of out) {
    for (const [m, e] of entryMap.get(l.key) ?? []) {
      if (!e.dueDate) continue;
      const row = l.months.find((r) => r.month === m);
      const auto = l.dues.get(m);
      l.dues.set(m, dueStatus({ dueDate: e.dueDate, amountDue: auto?.amountDue ?? null, minimumDue: auto?.minimumDue ?? null, paid: Decimal.max(auto?.paid ?? ZERO, row?.payment ?? ZERO), today, source: "entered", label: auto?.label ?? "Due date", cleared: Boolean(row && row.closing.lessThanOrEqualTo(1)) }));
    }
  }

  // "Amount due" from your sheet (or an earlier month, for regular commitments) gives a due for
  // months that have none from a statement / schedule; the date comes from the due day.
  const dueDays = new Map<string, number>();
  for (const c of cards) if (c.paymentDueDay) dueDays.set(`card:${c.id}`, c.paymentDueDay);
  for (const l of lenders) if (l.dueDay) dueDays.set(`lender:${l.id}`, l.dueDay);
  for (const l of out) {
    const entered = entryMap.get(l.key) ?? new Map<MonthKey, (typeof entries)[number]>();
    let lastDue: Decimal | null = null;
    for (const row of l.months) {
      const e = entered.get(row.month);
      if (e?.amountDue) lastDue = toDecimal(e.amountDue);
      const amount = e?.amountDue ? toDecimal(e.amountDue) : l.kind === "COMMITMENT" ? lastDue : null;
      if (!amount || amount.lessThanOrEqualTo(0)) continue;
      const existing = l.dues.get(row.month);
      if (existing && existing.amountDue) continue;
      const day = dueDays.get(l.key);
      const dueDate = e?.dueDate ?? existing?.dueDate ?? (day ? dayInMonth(row.month, day) : null);
      l.dues.set(row.month, dueStatus({ dueDate, amountDue: amount, minimumDue: null, paid: Decimal.max(existing?.paid ?? ZERO, row.payment), today, source: "entered", label: l.kind === "COMMITMENT" ? "Monthly payment" : "Due (your figure)" }));
    }
  }

  // Lenders in entries whose card/loan/lender was deleted are dropped (their entries stay, harmless).
  const firstMonth = out.flatMap((l) => l.months.filter((r) => !isEmptyRow(r)).map((r) => r.month)).sort()[0] ?? current;

  // Debits that look like EMIs but match no loan — to apply by hand.
  const unmatchedEmis = debitCandidates
    .filter((t) => !claimed.has(t.id) && !t.loanId && t.transactionType === "EMI")
    .map((t) => ({ transactionId: t.id, date: t.transactionDate, amount: toDecimal(t.amount), description: t.description, account: t.bankAccount?.nickname ?? t.cashAccount?.name ?? null }));

  // Closed loans, zero-balance cards and repaid lenders (worked out from the same monthly rows).
  const loanStatus = new Map(loans.map((l) => [`loan:${l.id}`, l.status]));
  const cardStatus = new Map(cards.map((c) => [`card:${c.id}`, c.status]));
  const closedLenders = out
    .filter((l) => l.kind !== "COMMITMENT")
    .map((l) => {
      const s = settlementOf(l.months, { explicitlyClosed: l.closed, zeroCountsAsSettled: l.kind === "CARD" });
      if (!s.settled) return null;
      const ls = loanStatus.get(l.key);
      const status: ClosedStatus =
        ls === "FORECLOSED" ? "FORECLOSED"
        : ls === "CLOSED" ? "CLOSED"
        : cardStatus.get(l.key) === "CLOSED" ? "CARD_CLOSED"
        : l.kind === "CARD" ? (s.hadDebt ? "PAID_OFF" : "NO_BALANCE")
        : l.closed ? "REPAID"
        : "PAID_OFF";
      return { key: l.key, name: l.name, kind: l.kind, detail: l.detail, href: l.href, status, ...s };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => (b.closedMonth ?? "").localeCompare(a.closedMonth ?? "") || a.name.localeCompare(b.name));

  return {
    current,
    firstMonth,
    lenders: out,
    closedLenders,
    unmatchedEmis,
    loans: loans.filter((l) => l.status === "ACTIVE").map((l) => ({ id: l.id, label: `${l.lender} — ${l.name}`, emi: toDecimal(l.emiAmount) })),
  };
}

/** Why a lender is on the "Closed & paid off" tab. */
export type ClosedStatus = "CLOSED" | "FORECLOSED" | "CARD_CLOSED" | "REPAID" | "PAID_OFF" | "NO_BALANCE";

export type DebtTracker = Awaited<ReturnType<typeof buildDebtTracker>>;

/**
 * One lender's line on the monthly sheet for a month (null when nothing happened on it).
 * Shared by the month sheet and the per-lender history in the Monthly Data tab.
 */
export function sheetRowOf(l: TrackerLender, selected: MonthKey, settledKeys: Set<string>) {
  const row = l.months.find((r) => r.month === selected);
  if (!row || isEmptyRow(row)) return null;
  const settled = settledKeys.has(l.key);
  return {
    settled,
    /** Paid off and nothing happened this month: shown on the Closed tab instead of the sheet. */
    idle: settled && isIdleSettledRow(row),
    key: l.key,
    name: l.name,
    kind: l.kind,
    detail: l.detail,
    href: l.href,
    closed: l.closed,
    row,
    notes: l.notes.get(selected) ?? [],
    pendingEmis: l.pendingEmis.get(selected) ?? [],
    // This month's bill, else the earlier bill that falls due this month (e.g. last month's statement).
    bill: l.bills.get(selected) ?? [...l.bills.values()].find((b) => b.dueDate && monthKey(b.dueDate) === selected) ?? null,
    due: l.dues.get(selected) ?? null,
    entryDueDate: l.dues.get(selected)?.source === "entered" ? l.dues.get(selected)!.dueDate : null,
    rate: effectiveRate(row.interest, row.opening),
    annualRatePct: l.annualRatePct,
  };
}

/** The monthly sheet for one month, with totals, trends and the financial-year summary. */
export async function getDebtTrackerMonth(userId: string, month: string | null | undefined, timezone = DEFAULT_TIMEZONE, built?: DebtTracker) {
  // Pages showing more than one view pass the tracker they already built.
  const t = built ?? (await buildDebtTracker(userId, timezone));
  const m = month && monthParam.safeParse(month).success ? (month > t.current ? t.current : month) : t.current;
  const selected = m < t.firstMonth ? t.firstMonth : m;
  const prevKey = nextMonth(selected, -1);
  const settledKeys = new Set(t.closedLenders.map((c) => c.key));
  // Monthly commitments (rent, SIP…) are shown on their own and never counted as debt.
  const debts = t.lenders.filter((l) => l.kind !== "COMMITMENT");
  const commitments = t.lenders
    .filter((l) => l.kind === "COMMITMENT")
    .map((l) => ({ key: l.key, name: l.name, detail: l.detail, row: l.months.find((r) => r.month === selected) ?? null, due: l.dues.get(selected) ?? null }))
    .filter((c) => c.due || (c.row && !isEmptyRow(c.row)));

  const rows = debts
    .map((l) => sheetRowOf(l, selected, settledKeys))
    .filter((r): r is NonNullable<typeof r> => r !== null)
    .sort((a, b) => ["LOAN", "CARD", "PERSON", "OTHER"].indexOf(a.kind) - ["LOAN", "CARD", "PERSON", "OTHER"].indexOf(b.kind) || b.row.closing.comparedTo(a.row.closing));

  const total = (pick: (r: DebtMonthRow) => Decimal) => roundMoney(sum(rows.map((r) => pick(r.row))));
  const totals = {
    opening: total((r) => r.opening),
    newBorrowing: total((r) => r.newBorrowing),
    payment: total((r) => r.payment),
    paidToDate: total((r) => r.paidToDate),
    interest: total((r) => r.interest),
    closing: total((r) => r.closing),
    change: total((r) => r.changeFromLastMonth),
    remainingEmis: rows.reduce((a, r) => a + (r.row.remainingEmis ?? 0), 0),
  };

  // Trend: last 12 months up to the selected one, all lenders together.
  const trendMonths = monthsBetween(nextMonth(selected, -11) < t.firstMonth ? t.firstMonth : nextMonth(selected, -11), selected);
  const trend = trendMonths.map((k) => {
    let closing = ZERO, interest = ZERO, payment = ZERO, principal = ZERO;
    for (const l of debts) {
      const r = l.months.find((x) => x.month === k);
      if (!r) continue;
      closing = closing.plus(r.closing);
      interest = interest.plus(r.interest);
      payment = payment.plus(r.payment);
      principal = principal.plus(Decimal.max(r.payment.minus(r.interest), 0));
    }
    return { month: k, closing: roundMoney(closing), interest: roundMoney(interest), payment: roundMoney(payment), principal: roundMoney(principal) };
  });

  // Financial year (April–March) of the selected month: interest by lender and by loan type.
  const fy = financialYearOf(selected);
  const fyMonths = monthsBetween(`${fy}-04`, selected);
  const fyByLender = debts
    .map((l) => {
      const ms = l.months.filter((r) => fyMonths.includes(r.month));
      return { key: l.key, name: l.name, kind: l.kind, interest: roundMoney(sum(ms.map((r) => r.interest))), payment: roundMoney(sum(ms.map((r) => r.payment))) };
    })
    .filter((x) => !x.interest.isZero() || !x.payment.isZero())
    .sort((a, b) => b.interest.comparedTo(a.interest));
  const loanTypes = await prisma.loan.findMany({ where: { userId, deletedAt: null }, select: { id: true, loanType: true } });
  const typeOf = new Map(loanTypes.map((l) => [`loan:${l.id}`, l.loanType]));
  const fyByType = new Map<string, { interest: Decimal; principal: Decimal }>();
  for (const l of debts) {
    const group = l.kind === "LOAN" ? `${typeOf.get(l.key) ?? "OTHER"}` : l.kind;
    for (const r of l.months.filter((x) => fyMonths.includes(x.month))) {
      const g = fyByType.get(group) ?? { interest: ZERO, principal: ZERO };
      g.interest = g.interest.plus(r.interest);
      g.principal = g.principal.plus(Decimal.max(r.payment.minus(r.interest), 0));
      fyByType.set(group, g);
    }
  }

  const prevRows = debts.map((l) => l.months.find((r) => r.month === prevKey)).filter(Boolean) as DebtMonthRow[];
  const prevClosing = roundMoney(sum(prevRows.map((r) => r.closing)));
  const months = monthsBetween(t.firstMonth, t.current).reverse();

  return {
    month: selected,
    current: t.current,
    months,
    rows,
    totals,
    prevClosing,
    trend,
    fy: {
      label: fyLabel(fy),
      interest: roundMoney(sum(fyByLender.map((x) => x.interest))),
      payment: roundMoney(sum(fyByLender.map((x) => x.payment))),
      byLender: fyByLender,
      byType: [...fyByType.entries()].map(([type, v]) => ({ type, interest: roundMoney(v.interest), principal: roundMoney(v.principal) })).filter((x) => !x.interest.isZero() || !x.principal.isZero()),
    },
    unmatchedEmis: t.unmatchedEmis.filter((e) => monthKey(e.date) === selected),
    loans: t.loans,
    closedLenders: t.closedLenders,
    commitments,
    // Rows from uploaded statements still waiting in the Review Queue don't count until approved.
    pendingReview: await prisma.transaction.count({
      where: {
        userId,
        deletedAt: null,
        status: "PENDING_REVIEW",
        transactionDate: { gte: monthStart(selected), lte: monthEnd(selected) },
        OR: [{ creditCardId: { not: null } }, { loanId: { not: null } }, { transactionType: { in: ["CARD_PAYMENT", "EMI", "BORROWING"] } }],
      },
    }),
    unassignedCardPayments: await prisma.transaction.findMany({
      where: countableWhere(userId, { transactionType: "CARD_PAYMENT", creditCardId: null, transactionDate: { gte: monthStart(selected), lte: monthEnd(selected) } }),
      select: { id: true, transactionDate: true, amount: true, description: true },
      orderBy: { transactionDate: "asc" },
    }),
  };
}

export type DebtTrackerMonth = Awaited<ReturnType<typeof getDebtTrackerMonth>>;

// ───────────────────────────── entered figures ─────────────────────────────

async function lenderName(db: Prisma.TransactionClient | typeof prisma, userId: string, key: string): Promise<string> {
  const [kind, id] = key.split(":");
  if (kind === "card") {
    const c = await db.creditCard.findFirst({ where: { id, userId, deletedAt: null }, select: { bankName: true, cardName: true } });
    if (c) return `${c.bankName} ${c.cardName}`.trim();
  } else if (kind === "loan") {
    const l = await db.loan.findFirst({ where: { id, userId, deletedAt: null }, select: { lender: true, name: true } });
    if (l) return l.lender === l.name ? l.name : `${l.lender} — ${l.name}`;
  } else if (kind === "lender") {
    const l = await db.debtLender.findFirst({ where: { id, userId, deletedAt: null }, select: { name: true } });
    if (l) return l.name;
  }
  throw new NotFoundError("Lender not found.");
}

/** Save (or clear) the figures entered for one lender in one month. */
export async function saveDebtEntry(userId: string, input: unknown, meta: RequestMeta = NO_META) {
  const d = parseOrThrow(debtEntrySchema, input);
  const name = await lenderName(prisma, userId, d.lenderKey);
  const month = monthStart(d.month);
  const values = {
    openingOutstanding: d.openingOutstanding === null ? null : toDecimal(d.openingOutstanding),
    newBorrowing: d.newBorrowing === null ? null : toDecimal(d.newBorrowing),
    payment: d.payment === null ? null : toDecimal(d.payment),
    paidToDate: d.paidToDate === null ? null : toDecimal(d.paidToDate),
    interest: d.interest === null ? null : toDecimal(d.interest),
    closingOutstanding: d.closingOutstanding === null ? null : toDecimal(d.closingOutstanding),
    remainingEmis: d.remainingEmis,
    dueDate: d.dueDate,
    notes: d.notes,
  };
  const empty = Object.values(values).every((v) => v === null);
  if (empty) {
    await prisma.debtMonthEntry.deleteMany({ where: { userId, month, lenderKey: d.lenderKey } });
  } else {
    await prisma.debtMonthEntry.upsert({
      where: { userId_month_lenderKey: { userId, month, lenderKey: d.lenderKey } },
      update: { ...values, lenderName: name, source: "MANUAL" },
      create: { userId, month, lenderKey: d.lenderKey, lenderName: name, ...values, source: "MANUAL" },
    });
  }
  await audit({ userId, action: AuditAction.DEBT_ENTRY_SAVED, entityType: "DebtMonthEntry", entityId: d.lenderKey, ip: meta.ip, userAgent: meta.userAgent, metadata: { month: d.month, cleared: empty } });
}

/**
 * Add or correct a card's bill for a month (statement date, due date, totals). It's
 * stored as a statement, so the Credit Cards page, reminders and the tracker all use it.
 * A bill read from an uploaded statement can be corrected here; one you typed can be removed.
 */
export async function saveCardBill(userId: string, input: unknown, meta: RequestMeta = NO_META) {
  const d = parseOrThrow(cardBillSchema, input);
  const card = await prisma.creditCard.findFirst({ where: { id: d.cardId, userId, deletedAt: null }, select: { id: true } });
  if (!card) throw new NotFoundError("Card not found.");
  const from = monthStart(d.month);
  const to = monthEnd(d.month);
  return prisma.$transaction(async (tx) => {
    const billIn = (a: Date, b: Date) =>
      tx.statement.findFirst({
        where: { userId, creditCardId: card.id, type: "CREDIT_CARD", deletedAt: null, totalDue: { not: null }, statementDate: { gte: a, lte: b } },
        orderBy: [{ statementDate: "desc" }, { createdAt: "desc" }],
      });
    // The bill being edited (in `month`); a new statement date may move it to another month.
    let existing = await billIn(from, to);
    if (d.totalDue === null) {
      // Remove the bill typed for this month (an uploaded one stays — undo its import instead).
      if (existing && !existing.importId) {
        const card2 = await tx.creditCard.findUnique({ where: { id: card.id }, select: { lastStatementDate: true } });
        await tx.statement.update({ where: { id: existing.id }, data: { deletedAt: new Date() } });
        if (card2?.lastStatementDate?.getTime() === existing.statementDate?.getTime()) {
          const synced = await syncCardBill(tx, card.id, { force: true });
          // It was the only bill: the card no longer has a bill on record.
          if (!synced) await tx.creditCard.update({ where: { id: card.id }, data: { lastStatementDate: null, currentDueDate: null, totalAmountDue: 0, minimumAmountDue: 0, paidOnBill: 0 } });
        }
      } else if (existing) {
        throw new AppError("This bill comes from an uploaded statement. Correct its figures, or undo that import to remove it.", 409, "BILL_FROM_UPLOAD", { totalDue: ["Required"] });
      }
      await audit({ userId, action: AuditAction.DEBT_ENTRY_SAVED, entityType: "Statement", entityId: existing?.id, ip: meta.ip, userAgent: meta.userAgent, metadata: { month: d.month, bill: "removed" } }, tx);
      return null;
    }
    if (d.statementDate > todayInTimezone(DEFAULT_TIMEZONE)) {
      throw new AppError("The statement date can't be in the future.", 400, "FUTURE_DATE", { statementDate: ["Pick today or an earlier date"] });
    }
    // Typed a date in another month and nothing to move: correct that month's bill if there is one.
    if (!existing) existing = await billIn(monthStart(monthKey(d.statementDate)), monthEnd(monthKey(d.statementDate)));
    const dec = (v: string | null) => (v === null ? null : roundMoney(v));
    const data = {
      statementDate: d.statementDate,
      dueDate: d.dueDate,
      totalDue: roundMoney(d.totalDue),
      closingBalance: roundMoney(d.totalDue),
      minimumDue: dec(d.minimumDue),
      purchases: dec(d.purchases),
      financeCharges: dec(d.financeCharges),
    };
    const bill = existing
      ? await tx.statement.update({ where: { id: existing.id }, data })
      : await tx.statement.create({ data: { userId, type: "CREDIT_CARD", creditCardId: card.id, status: "PROCESSED", ...data } });
    await syncCardBill(tx, card.id);
    await audit({ userId, action: AuditAction.DEBT_ENTRY_SAVED, entityType: "Statement", entityId: bill.id, ip: meta.ip, userAgent: meta.userAgent, metadata: { month: d.month, bill: existing ? "updated" : "added" } }, tx);
    return bill;
  });
}

export async function getDebtEntry(userId: string, month: string, lenderKey: string) {
  if (!monthParam.safeParse(month).success || !lenderKeySchema.safeParse(lenderKey).success) throw new AppError("Invalid month or lender.", 400, "INVALID");
  return prisma.debtMonthEntry.findUnique({ where: { userId_month_lenderKey: { userId, month: monthStart(month), lenderKey } } });
}

// ───────────────────────────── other lenders ─────────────────────────────

export async function listDebtLenders(userId: string) {
  return prisma.debtLender.findMany({ where: { userId, deletedAt: null }, orderBy: { name: "asc" } });
}

function lenderData(d: ReturnType<typeof debtLenderSchema.parse>) {
  return {
    name: d.name,
    kind: d.kind,
    matchText: d.matchText,
    openingOutstanding: roundMoney(d.openingOutstanding),
    openingDate: d.openingDate,
    monthlyRatePct: new Decimal(d.monthlyRatePct),
    notes: d.notes,
  };
}

export async function createDebtLender(userId: string, input: unknown, meta: RequestMeta = NO_META) {
  const d = parseOrThrow(debtLenderSchema, input);
  const l = await prisma.debtLender.create({ data: { userId, ...lenderData(d), closedAt: d.closed ? new Date() : null } });
  await audit({ userId, action: AuditAction.DEBT_LENDER_SAVED, entityType: "DebtLender", entityId: l.id, ip: meta.ip, userAgent: meta.userAgent, metadata: { created: true } });
  return l;
}

export async function updateDebtLender(userId: string, id: string, input: unknown, meta: RequestMeta = NO_META) {
  const d = parseOrThrow(debtLenderSchema, input);
  const existing = await prisma.debtLender.findFirst({ where: { id, userId, deletedAt: null } });
  if (!existing) throw new NotFoundError("Lender not found.");
  const l = await prisma.debtLender.update({ where: { id }, data: { ...lenderData(d), closedAt: d.closed ? (existing.closedAt ?? todayInTimezone(DEFAULT_TIMEZONE)) : null } });
  await prisma.debtMonthEntry.updateMany({ where: { userId, lenderKey: `lender:${id}` }, data: { lenderName: d.name } });
  await audit({ userId, action: AuditAction.DEBT_LENDER_SAVED, entityType: "DebtLender", entityId: id, ip: meta.ip, userAgent: meta.userAgent });
  return l;
}

export async function deleteDebtLender(userId: string, id: string, meta: RequestMeta = NO_META) {
  const existing = await prisma.debtLender.findFirst({ where: { id, userId, deletedAt: null } });
  if (!existing) throw new NotFoundError("Lender not found.");
  await prisma.$transaction([
    prisma.debtLender.update({ where: { id }, data: { deletedAt: new Date() } }),
    prisma.debtMonthEntry.deleteMany({ where: { userId, lenderKey: `lender:${id}` } }),
  ]);
  await audit({ userId, action: AuditAction.DEBT_LENDER_DELETED, entityType: "DebtLender", entityId: id, ip: meta.ip, userAgent: meta.userAgent });
}

// ───────────────────────────── EMIs from bank statements ─────────────────────────────

/** Turn an EMI debit from a bank statement into a payment on the loan (schedule and interest update). */
export async function applyEmiToLoan(userId: string, input: unknown, meta: RequestMeta = NO_META) {
  const d = parseOrThrow(applyEmiSchema, input);
  return recordLoanPayment(userId, d.loanId, { paymentType: "EMI", paymentDate: "2000-01-01", amount: "1", recordInLedger: false }, meta, { linkTransactionId: d.transactionId });
}

/** Apply every EMI matched to a loan in this month (oldest first). */
export async function applyMatchedEmis(userId: string, month: string, meta: RequestMeta = NO_META) {
  if (!monthParam.safeParse(month).success) throw new AppError("Invalid month.", 400, "INVALID");
  const t = await buildDebtTracker(userId);
  let applied = 0;
  const failed: string[] = [];
  for (const l of t.lenders.filter((x) => x.kind === "LOAN")) {
    for (const e of (l.pendingEmis.get(month) ?? []).sort((a, b) => a.date.getTime() - b.date.getTime())) {
      try {
        await applyEmiToLoan(userId, { loanId: l.key.slice(5), transactionId: e.transactionId }, meta);
        applied++;
      } catch (err) {
        failed.push(`${l.name}: ${(err as Error).message}`);
      }
    }
  }
  return { applied, failed };
}

// ───────────────────────────── Excel history ─────────────────────────────

function normalise(s: string) {
  return s.toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim();
}

/** The financial year (April start) that `d` falls in. */
function currentFyStart(d = new Date()) {
  return d.getUTCMonth() >= 3 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
}

type Grid = unknown[][];
function gridOf(ws: ExcelJS.Worksheet): Grid {
  const out: Grid = [];
  for (let r = 1; r <= ws.rowCount; r++) {
    const values = ws.getRow(r).values as ExcelJS.CellValue[];
    out.push(Array.isArray(values) ? values.slice(1).map((v) => cellValue(v)) : []);
  }
  return out;
}

/**
 * Read the workbook (or CSV) and suggest which lender each sheet name is. Nothing is saved.
 * Two layouts are understood: one sheet per month, and a financial-year sheet with one
 * block of columns per month (the latest financial year in the workbook is used).
 */
export async function previewDebtExcel(userId: string, buffer: Buffer, fileName = "") {
  let parsed: Awaited<ReturnType<typeof readDebtWorkbook>> & { layout: "monthly" | "fy"; fy?: string; lenderInfo?: Record<string, FyLender>; incomes?: FyIncome[] };
  const isZip = buffer.length > 3 && buffer[0] === 0x50 && buffer[1] === 0x4b;
  const fromFy = (grid: Grid, fyStart: number, sheets: { name: string; month: string | null; rows: number; skipped?: string }[]) => {
    const fy = parseFySheet(grid, fyStart);
    return {
      layout: "fy" as const,
      fy: fy.fy,
      rows: fy.rows,
      sheets,
      lenders: fy.lenders.map((l) => l.name),
      warnings: fy.warnings,
      lenderInfo: Object.fromEntries(fy.lenders.map((l) => [l.name, l])),
      incomes: fy.incomes,
    };
  };
  try {
    if (!isZip) {
      const grid = Papa.parse<string[]>(buffer.toString("utf8"), { skipEmptyLines: false }).data;
      if (!isFySheet(grid)) throw new AppError("Upload the Excel workbook (.xlsx), or a CSV of the financial-year sheet.", 400, "BAD_FILE");
      const fyStart = fyStartFromName(fileName) ?? currentFyStart();
      parsed = fromFy(grid, fyStart, [{ name: fileName || "CSV", month: null, rows: 0 }]);
      parsed.sheets[0].rows = parsed.rows.length;
    } else {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(buffer as unknown as ArrayBuffer);
      const fySheets: { name: string; fyStart: number; grid: Grid }[] = [];
      wb.eachSheet((ws) => {
        if (ws.state && ws.state !== "visible") return;
        const grid = gridOf(ws);
        if (isFySheet(grid)) fySheets.push({ name: ws.name, fyStart: fyStartFromName(ws.name) ?? currentFyStart(), grid });
      });
      if (fySheets.length) {
        const latest = fySheets.reduce((a, b) => (b.fyStart > a.fyStart ? b : a));
        const sheets = fySheets.map((x) => ({ name: x.name, month: null, rows: 0, ...(x === latest ? {} : { skipped: "older financial year" }) }));
        parsed = fromFy(latest.grid, latest.fyStart, sheets);
        sheets.find((x) => x.name === latest.name)!.rows = parsed.rows.length;
      } else {
        parsed = { ...(await readDebtWorkbook(buffer)), layout: "monthly" };
      }
    }
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw new AppError("This doesn't look like an Excel (.xlsx) file. Save it as .xlsx and try again.", 400, "BAD_FILE");
  }
  if (!parsed.rows.length) {
    throw new AppError("No lender rows were found. The sheet needs a lender name column and amount columns such as Total outstanding / Remaining balance.", 400, "NO_ROWS");
  }
  const [cards, loans, lenders] = await Promise.all([
    prisma.creditCard.findMany({ where: { userId, deletedAt: null }, select: { id: true, bankName: true, cardName: true, last4: true } }),
    prisma.loan.findMany({ where: { userId, deletedAt: null }, select: { id: true, lender: true, name: true, accountLast4: true } }),
    prisma.debtLender.findMany({ where: { userId, deletedAt: null }, select: { id: true, name: true, kind: true } }),
  ]);
  const options = [
    ...loans.map((l) => ({ value: `loan:${l.id}`, label: `Loan · ${l.lender === l.name ? l.name : `${l.lender} — ${l.name}`}`, words: keywords(l.lender, l.name, l.accountLast4), full: normalise(`${l.lender} ${l.name}`) })),
    ...cards.map((c) => ({ value: `card:${c.id}`, label: `Card · ${c.bankName} ${c.cardName} ••${c.last4}`, words: keywords(c.bankName, c.cardName, c.last4), full: normalise(`${c.bankName} ${c.cardName}`) })),
    ...lenders.map((l) => ({ value: `lender:${l.id}`, label: `${l.kind === "COMMITMENT" ? "Commitment" : "Other"} · ${l.name}`, words: keywords(l.name), full: normalise(l.name) })),
  ];
  const suggestions: Record<string, string> = {};
  for (const name of parsed.lenders) {
    const commitment = parsed.lenderInfo?.[name]?.suggestedKind === "COMMITMENT";
    // The sheet's Type column narrows the match: a card only matches your cards, a loan your loans / lenders.
    const type = parsed.lenderInfo?.[name]?.type ?? "";
    const allowed = (value: string) => (/card/i.test(type) ? value.startsWith("card:") : /loan|pl\b/i.test(type) ? !value.startsWith("card:") : true);
    const n = normalise(name);
    const words = keywords(name);
    let best: { value: string; score: number } | null = null;
    for (const o of options) {
      if (!allowed(o.value)) continue;
      let score = o.full === n ? 100 : 0;
      const hits = words.filter((w) => o.words.includes(w)).length;
      score = Math.max(score, hits ? (hits / Math.max(words.length, 1)) * 60 + hits * 10 : 0);
      if (score > (best?.score ?? 0)) best = { value: o.value, score };
    }
    suggestions[name] = best && best.score >= 30 && (!commitment || best.value.startsWith("lender:")) ? best.value : commitment ? "commitment" : "new";
  }
  return { ...parsed, options: options.map(({ value, label }) => ({ value, label })), suggestions };
}

export async function commitDebtExcel(userId: string, input: unknown, meta: RequestMeta = NO_META) {
  const d = parseOrThrow(debtExcelCommitSchema, input);
  return prisma.$transaction(async (tx) => {
    const resolved = new Map<string, { key: string; name: string } | null>();
    let lendersCreated = 0;
    for (const name of new Set(d.rows.map((r) => r.lender))) {
      const target = d.mapping[name] ?? "skip";
      if (target === "skip") resolved.set(name, null);
      else if (target === "new" || target === "commitment") {
        const l = await tx.debtLender.create({
          data: { userId, name: name.slice(0, 80), kind: target === "commitment" ? "COMMITMENT" : "OTHER", dueDay: d.dueDays[name] ?? null, notes: "Added from Excel import" },
        });
        lendersCreated++;
        resolved.set(name, { key: `lender:${l.id}`, name: l.name });
      } else {
        resolved.set(name, { key: target, name: await lenderName(tx, userId, target) });
        // The sheet's due day fills in a card's / lender's due day if it isn't set yet.
        const day = d.dueDays[name];
        if (day) {
          const [kind, id] = target.split(":");
          if (kind === "card") await tx.creditCard.updateMany({ where: { id, userId, paymentDueDay: null }, data: { paymentDueDay: day } });
          if (kind === "lender") await tx.debtLender.updateMany({ where: { id, userId, dueDay: null }, data: { dueDay: day } });
        }
      }
    }
    let saved = 0, skipped = 0, kept = 0;
    for (const r of d.rows) {
      const target = resolved.get(r.lender);
      if (!target) {
        skipped++;
        continue;
      }
      const month = monthStart(r.month);
      const where = { userId_month_lenderKey: { userId, month, lenderKey: target.key } };
      const existing = await tx.debtMonthEntry.findUnique({ where });
      if (existing && !d.overwrite) {
        kept++;
        continue;
      }
      const values = {
        lenderName: target.name,
        openingOutstanding: r.openingOutstanding === null ? null : toDecimal(r.openingOutstanding),
        payment: r.payment === null ? null : toDecimal(r.payment),
        paidToDate: r.paidToDate === null ? null : toDecimal(r.paidToDate),
        closingOutstanding: r.closingOutstanding === null ? null : toDecimal(r.closingOutstanding),
        interest: r.interest === null ? null : toDecimal(r.interest),
        remainingEmis: r.remainingEmis,
        amountDue: r.amountDue === null || r.amountDue === undefined ? null : toDecimal(r.amountDue),
        newBorrowing: null,
        source: "EXCEL" as const,
        notes: `From Excel (${r.lender})`,
      };
      await tx.debtMonthEntry.upsert({ where, update: values, create: { userId, month, lenderKey: target.key, ...values } });
      saved++;
    }
    let incomes = 0;
    for (const inc of d.incomes) {
      const month = monthStart(inc.month);
      const existing = await tx.monthIncome.findUnique({ where: { userId_month: { userId, month } } });
      if (existing && !d.overwrite) continue;
      const values = { salary: inc.salary === null ? null : toDecimal(inc.salary), otherIncome: inc.otherIncome === null ? null : toDecimal(inc.otherIncome), source: "EXCEL" as const };
      await tx.monthIncome.upsert({ where: { userId_month: { userId, month } }, update: values, create: { userId, month, ...values } });
      incomes++;
    }
    await audit({ userId, action: AuditAction.DEBT_EXCEL_IMPORTED, entityType: "DebtMonthEntry", ip: meta.ip, userAgent: meta.userAgent, metadata: { saved, skipped, kept, lendersCreated, incomes } }, tx);
    return { saved, skipped, kept, lendersCreated, incomes };
  });
}

/** Remove everything imported from Excel (your hand-entered figures stay). */
export async function undoDebtExcel(userId: string, meta: RequestMeta = NO_META) {
  const res = await prisma.debtMonthEntry.deleteMany({ where: { userId, source: "EXCEL" } });
  await prisma.monthIncome.deleteMany({ where: { userId, source: "EXCEL" } });
  await audit({ userId, action: AuditAction.DEBT_EXCEL_IMPORTED, entityType: "DebtMonthEntry", ip: meta.ip, userAgent: meta.userAgent, metadata: { removed: res.count } });
  return res.count;
}
