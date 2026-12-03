import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { prisma } from "@/lib/db";
import { createCreditCard } from "@/services/credit-card.service";
import { seedDefaultsForUser } from "@/services/user-setup.service";
import { commitDebtExcel, previewDebtExcel, saveDebtEntry } from "@/services/debt-tracker.service";
import { getDebtOverview } from "@/services/debt-overview.service";
import { meta, resetDatabase } from "./helpers";

const csv = readFileSync(path.join(__dirname, "..", "fixtures", "debt-fy-sheet.csv"));
const f = (v: { toFixed: (n: number) => string }) => v.toFixed(2);

describe("Debt Tracker overview — Summary, Lender Register, Monthly Data (integration)", () => {
  let userId: string;
  let cardId: string;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-20T06:00:00Z"));
    await resetDatabase();
    userId = (await prisma.user.create({ data: { email: "overview@example.com" } })).id;
    await prisma.$transaction((tx) => seedDefaultsForUser(tx, userId));
    cardId = (await createCreditCard(userId, { bankName: "Test", cardName: "Card", last4: "1111", creditLimit: "50000", currentOutstanding: "0" }, meta)).id;
    const p = await previewDebtExcel(userId, csv, "Debt managementFY 26-27.csv");
    const dueDays = Object.fromEntries(Object.entries(p.lenderInfo!).map(([k, v]) => [k, v.dueDay]));
    await commitDebtExcel(userId, { rows: p.rows, mapping: p.suggestions, overwrite: false, dueDays, incomes: p.incomes }, meta);
  });
  afterAll(async () => {
    vi.useRealTimers();
    await prisma.$disconnect();
  });

  it("summarises the financial year from the monthly figures; commitments are dues, never debt", async () => {
    const o = await getDebtOverview(userId);
    expect(o.fy).toBe(2026);
    expect(o.fyLabel).toBe("FY 2026-27");
    expect(o.reportingMonth).toBe("2026-08");
    expect(o.monthTotals).toHaveLength(12);
    const may = o.monthTotals.find((m) => m.month === "2026-05")!;
    // Total outstanding at the start of May: card 9,500 + Bajaj PL 15,000. Rent and the SIP aren't debt.
    expect([f(may.outstanding), f(may.paid)]).toEqual(["24500.00", "5950.00"]);
    expect([f(may.commitmentsDue), f(may.commitmentsPaid)]).toEqual(["17500.00", "17500.00"]);
    expect(o.monthTotals.find((m) => m.month === "2027-01")!.hasData).toBe(false);
    expect(o.kpis.active).toBe(2);
    expect(o.kpis.commitments).toBe(2);
    expect(o.kpis.closed).toBe(0);
    expect(o.byType.map((t) => t.type).sort()).toEqual(["Credit card", "Other lender"]);
  });

  it("the register links every lender to its months, and a lender cleared to zero shows as paid off", async () => {
    const o = await getDebtOverview(userId, { month: "2026-05" });
    expect(o.registerMonth).toBe("2026-05");
    const card = o.register.find((r) => r.key === `card:${cardId}`)!;
    expect(card).toMatchObject({ type: "Credit card", status: "ACTIVE", dueDay: 2 });
    expect([f(card.outstanding), f(card.due), f(card.paid)]).toEqual(["9500.00", "950.00", "950.00"]);
    expect(o.register.find((r) => r.name === "Rent Home")!.status).toBe("COMMITMENT");

    // Pay the card off in August: it becomes "Paid off" that month and counts as closed.
    await saveDebtEntry(userId, { lenderKey: `card:${cardId}`, month: "2026-08", payment: "9200", closingOutstanding: "0" }, meta);
    const aug = await getDebtOverview(userId);
    expect(aug.register.find((r) => r.key === `card:${cardId}`)!.status).toBe("PAID_OFF");
    expect([aug.kpis.active, aug.kpis.closed]).toEqual([1, 1]);

    // Monthly Data, lender view: the card's months in the year, newest last.
    const h = aug.lenderHistory(`card:${cardId}`)!;
    expect(h.rows.map((r) => r.month)).toEqual(["2026-04", "2026-05", "2026-06", "2026-07", "2026-08"]);
    expect(f(h.rows.at(-1)!.line.row.closing)).toBe("0.00");
    expect(aug.lenderHistory("card:missing")).toBeNull();
  });

  it("a past financial year can be chosen and reports as at March", async () => {
    vi.setSystemTime(new Date("2027-05-10T06:00:00Z"));
    const o = await getDebtOverview(userId, { fy: "2026" });
    expect(o.fyOptions.map((x) => x.label)).toEqual(["FY 2027-28", "FY 2026-27"]);
    expect([o.fy, o.reportingMonth, o.isCurrentFy]).toEqual([2026, "2027-03", false]);
    expect(o.monthTotals.every((m) => m.hasData)).toBe(true);
    // An unknown year falls back to the current one.
    expect((await getDebtOverview(userId, { fy: "1999" })).fy).toBe(2027);
  });
});
