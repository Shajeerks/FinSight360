"use client";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useTransition } from "react";
import { Loader2 } from "lucide-react";
import { NativeSelect } from "@/components/ui/select-native";
import { cn } from "@/lib/utils";

export type FilterOption = { value: string; label: string };

/**
 * A dropdown filter that lives in the address bar (?name=value), so a filtered view can be
 * bookmarked and the browser's Back button undoes a change. Other filters are kept, except the
 * ones listed in `clear` (e.g. changing the financial year forgets the chosen month).
 */
export function UrlSelect({
  name,
  value,
  options,
  label,
  clear = [],
  className,
}: {
  name: string;
  value: string;
  options: FilterOption[];
  label: string;
  clear?: string[];
  className?: string;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [pending, start] = useTransition();
  return (
    <label className={cn("flex min-w-0 flex-col gap-1 text-xs font-medium text-muted-foreground", className)}>
      <span className="flex items-center gap-1.5">
        {label}
        {pending && <Loader2 className="size-3 animate-spin" aria-hidden />}
      </span>
      <NativeSelect
        aria-label={label}
        value={value}
        className="text-foreground"
        onChange={(e) => {
          const next = new URLSearchParams(params.toString());
          if (e.target.value) next.set(name, e.target.value);
          else next.delete(name);
          for (const k of clear) next.delete(k);
          start(() => router.push(`${pathname}?${next.toString()}`, { scroll: false }));
        }}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </NativeSelect>
    </label>
  );
}
