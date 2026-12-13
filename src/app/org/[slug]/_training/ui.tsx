import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { NotFoundError } from "@/server/errors";

/** Small server-rendered pieces shared by the training pages (Stage 7.3). */

/**
 * An unknown id - or another organization's, which the services treat the same - shows the
 * normal 404 page.
 */
export async function orNotFound<T>(promise: Promise<T>): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
}

import { inputClass } from "./ui-classes";

export { inputClass };
export const listClass =
  "divide-y divide-zinc-200 rounded-lg border border-zinc-200 dark:divide-zinc-800 dark:border-zinc-800";

export function Field({
  label,
  name,
  type = "text",
  defaultValue,
  required,
  maxLength,
  min,
  max,
  step,
  optional,
  appearance = "default",
  hint,
  placeholder,
}: {
  label: string;
  name: string;
  type?: string;
  defaultValue?: string | number | null;
  required?: boolean;
  maxLength?: number;
  min?: number | string;
  max?: number | string;
  step?: number | string;
  optional?: boolean;
  /** "ui": the design-system look (opt-in; used by the redesigned Program page). */
  appearance?: "default" | "ui";
  /** Short help under the input ("ui" appearance only). */
  hint?: string;
  placeholder?: string;
}) {
  if (appearance === "ui") {
    return (
      <label className="flex min-w-0 flex-col gap-1.5 text-sm font-medium text-[var(--ui-text)]">
        <span>
          {label}{" "}
          {optional && <span className="font-normal text-[var(--ui-text-subtle)]">(optional)</span>}
        </span>
        {type === "textarea" ? (
          <textarea
            name={name}
            defaultValue={defaultValue ?? ""}
            required={required}
            maxLength={maxLength}
            placeholder={placeholder}
            rows={3}
            className="ui-input font-normal"
          />
        ) : (
          <input
            name={name}
            type={type}
            defaultValue={defaultValue ?? ""}
            required={required}
            maxLength={maxLength}
            min={min}
            max={max}
            step={step}
            placeholder={placeholder}
            className="ui-input font-normal"
          />
        )}
        {hint && <span className="text-xs font-normal text-[var(--ui-text-subtle)]">{hint}</span>}
      </label>
    );
  }
  return (
    <label className="flex flex-col gap-1 text-sm">
      <span className="font-medium">
        {label} {optional && <span className="font-normal text-zinc-500">(optional)</span>}
      </span>
      {type === "textarea" ? (
        <textarea
          name={name}
          defaultValue={defaultValue ?? ""}
          required={required}
          maxLength={maxLength}
          rows={2}
          className={inputClass}
        />
      ) : (
        <input
          name={name}
          type={type}
          defaultValue={defaultValue ?? ""}
          required={required}
          maxLength={maxLength}
          min={min}
          max={max}
          step={step}
          className={inputClass}
        />
      )}
    </label>
  );
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-lg font-semibold">{title}</h2>
      {children}
    </section>
  );
}

export function Badge({ children }: { children: ReactNode }) {
  return (
    <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-xs text-zinc-700 capitalize dark:bg-zinc-800 dark:text-zinc-300">
      {children}
    </span>
  );
}

export const formatDate = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : "");
