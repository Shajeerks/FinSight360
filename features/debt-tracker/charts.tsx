"use client";
import { Area, Bar, BarChart, CartesianGrid, Cell, ComposedChart, LabelList, Legend, Line, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { compactInr, inr } from "@/features/dashboard/format-client";

const tooltipStyle = { background: "var(--popover)", border: "1px solid var(--border)", borderRadius: 10, fontSize: 12 };
const axis = { tickLine: false, axisLine: false, tick: { fill: "var(--muted-foreground)", fontSize: 12 } } as const;

export type TrendPoint = { label: string; closing: number; interest: number; principal: number };

/** Total debt (area, left axis) with what each month's payments did: principal repaid vs interest (bars, right axis). */
export function DebtTrendChart({ data, height = 280 }: { data: TrendPoint[]; height?: number }) {
  if (!data.some((d) => d.closing || d.interest || d.principal)) {
    return <p className="flex h-40 items-center justify-center text-sm text-muted-foreground">Nothing to chart yet.</p>;
  }
  return (
    <div style={{ height }} className="w-full">
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={data} margin={{ top: 8, right: 0, left: -8, bottom: 0 }}>
          <defs>
            <linearGradient id="debt-out" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--chart-2)" stopOpacity={0.3} />
              <stop offset="100%" stopColor="var(--chart-2)" stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid vertical={false} stroke="var(--border)" />
          <XAxis dataKey="label" minTickGap={16} {...axis} />
          <YAxis yAxisId="out" width={60} tickFormatter={compactInr} {...axis} />
          <YAxis yAxisId="pay" orientation="right" width={52} tickFormatter={compactInr} {...axis} />
          <Tooltip contentStyle={tooltipStyle} formatter={(v, name) => [inr(Number(v), 0), String(name)]} cursor={{ fill: "var(--muted)", opacity: 0.4 }} />
          <Legend iconType="circle" iconSize={8} wrapperStyle={{ fontSize: 12 }} />
          <Area yAxisId="out" type="monotone" dataKey="closing" name="Total outstanding" stroke="var(--chart-2)" strokeWidth={2.5} fill="url(#debt-out)" />
          <Bar yAxisId="pay" dataKey="principal" name="Principal repaid" stackId="p" fill="var(--chart-1)" maxBarSize={28} />
          <Bar yAxisId="pay" dataKey="interest" name="Interest & charges" stackId="p" fill="var(--chart-expense)" radius={[4, 4, 0, 0]} maxBarSize={28} />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

const empty = <p className="flex h-40 items-center justify-center text-sm text-muted-foreground">Nothing to chart yet.</p>;

export type FyPoint = { label: string; outstanding: number | null; remaining: number | null };

/** Summary: total outstanding month by month through the financial year (months not reached yet are blank). */
export function FyBalanceChart({ data, height = 280 }: { data: FyPoint[]; height?: number }) {
  if (!data.some((d) => d.outstanding || d.remaining)) return empty;
  return (
    <div style={{ height }} className="w-full">
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={data} margin={{ top: 8, right: 4, left: -8, bottom: 0 }}>
          <defs>
            <linearGradient id="fy-out" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--chart-2)" stopOpacity={0.3} />
              <stop offset="100%" stopColor="var(--chart-2)" stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid vertical={false} stroke="var(--border)" />
          <XAxis dataKey="label" minTickGap={8} {...axis} />
          <YAxis width={60} tickFormatter={compactInr} {...axis} />
          <Tooltip contentStyle={tooltipStyle} formatter={(v, name) => [v === null || v === undefined ? "—" : inr(Number(v), 0), String(name)]} cursor={{ stroke: "var(--border)" }} />
          <Legend iconType="circle" iconSize={8} wrapperStyle={{ fontSize: 12 }} />
          <Area type="linear" dataKey="outstanding" name="Total outstanding" stroke="var(--chart-2)" strokeWidth={2.5} fill="url(#fy-out)" dot={{ r: 3 }} connectNulls={false} />
          <Line type="linear" dataKey="remaining" name="Remaining after payments" stroke="var(--chart-1)" strokeWidth={2} strokeDasharray="4 3" dot={false} connectNulls={false} />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

export type DuePaidPoint = { label: string; due: number | null; paid: number | null };

/** Summary: what fell due vs what was paid, each month of the financial year. */
export function DuePaidChart({ data, height = 280 }: { data: DuePaidPoint[]; height?: number }) {
  if (!data.some((d) => d.due || d.paid)) return empty;
  return (
    <div style={{ height }} className="w-full">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 8, right: 4, left: -8, bottom: 0 }} barGap={2}>
          <CartesianGrid vertical={false} stroke="var(--border)" />
          <XAxis dataKey="label" minTickGap={8} {...axis} />
          <YAxis width={60} tickFormatter={compactInr} {...axis} />
          <Tooltip contentStyle={tooltipStyle} formatter={(v, name) => [inr(Number(v), 0), String(name)]} cursor={{ fill: "var(--muted)", opacity: 0.4 }} />
          <Legend iconType="circle" iconSize={8} wrapperStyle={{ fontSize: 12 }} />
          <Bar dataKey="due" name="Due" fill="var(--chart-2)" radius={[3, 3, 0, 0]} maxBarSize={18} />
          <Bar dataKey="paid" name="Paid" fill="var(--chart-income)" radius={[3, 3, 0, 0]} maxBarSize={18} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

export type TypePoint = { type: string; outstanding: number; accounts: number };

/** Summary: where the balance sits, by type of debt (horizontal bars, labelled). */
export function BalanceByTypeChart({ data }: { data: TypePoint[] }) {
  if (data.length === 0) return empty;
  const height = Math.max(140, data.length * 44 + 16);
  return (
    <div style={{ height }} className="w-full">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} layout="vertical" margin={{ top: 0, right: 56, left: 0, bottom: 0 }}>
          <XAxis type="number" hide />
          <YAxis type="category" dataKey="type" width={104} {...axis} />
          <Tooltip contentStyle={tooltipStyle} formatter={(v) => [inr(Number(v), 0), "Outstanding"]} cursor={{ fill: "var(--muted)", opacity: 0.4 }} />
          <Bar dataKey="outstanding" name="Outstanding" fill="var(--chart-2)" radius={[0, 4, 4, 0]} maxBarSize={22}>
            <LabelList dataKey="outstanding" position="right" formatter={(v) => compactInr(Number(v))} style={{ fill: "var(--foreground)", fontSize: 12 }} />
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

/** Summary: active vs closed accounts (donut). */
export function StatusDonut({ active, closed }: { active: number; closed: number }) {
  if (active + closed === 0) return empty;
  const slices = [
    { name: "Active", value: active, color: "var(--chart-expense)" },
    { name: "Closed / paid off", value: closed, color: "var(--chart-income)" },
  ];
  return (
    <div className="relative h-44 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <PieChart>
          <Pie data={slices} dataKey="value" nameKey="name" innerRadius="62%" outerRadius="100%" paddingAngle={2} stroke="none">
            {slices.map((s) => (
              <Cell key={s.name} fill={s.color} />
            ))}
          </Pie>
          <Tooltip contentStyle={tooltipStyle} formatter={(v, name) => [String(v), String(name)]} />
        </PieChart>
      </ResponsiveContainer>
      <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
        <span className="text-2xl font-semibold tabular-nums">{active + closed}</span>
        <span className="text-xs text-muted-foreground">accounts</span>
      </div>
    </div>
  );
}
