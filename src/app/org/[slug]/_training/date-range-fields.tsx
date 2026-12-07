"use client";

import { useEffect, useId, useRef, useState } from "react";
import { MAX_RANGE_YEARS, addYears, dateRangeError, isCalendarDate } from "@/lib/date-range";
import { filterLabelClass, inputClass } from "./ui-classes";

/**
 * A "from / to" date pair for the report filters (Stage 12.3). Browser-side help only - the
 * server checks the same rule again (src/lib/date-range.ts) and never applies an invalid range:
 *   - the pickers limit each end (`min`/`max`): the end not before the start and at most
 *     10 years after it;
 *   - a problem is shown under the fields and set as the field's validity message, so the
 *     browser does not submit the form until it is fixed.
 * Dates stay "YYYY-MM-DD" text throughout (no timezone conversion).
 */
export function DateRangeFields({
  name,
  fromLabel,
  fromName,
  fromValue,
  toLabel,
  toName,
  toValue,
}: {
  /** "submission", "approval", "issue", "expiry" - used in the messages. */
  name: string;
  fromLabel: string;
  fromName: string;
  fromValue?: string;
  toLabel: string;
  toName: string;
  toValue?: string;
}) {
  const [from, setFrom] = useState(fromValue ?? "");
  const [to, setTo] = useState(toValue ?? "");
  const toRef = useRef<HTMLInputElement>(null);
  const errorId = useId();
  const error = dateRangeError(from, to, name);

  useEffect(() => {
    toRef.current?.setCustomValidity(error ?? "");
  }, [error]);

  const fromOk = isCalendarDate(from);
  const toOk = isCalendarDate(to);
  return (
    <>
      <label className={filterLabelClass}>
        {fromLabel}
        <input
          name={fromName}
          type="date"
          value={from}
          onChange={(e) => setFrom(e.target.value)}
          max={toOk ? to : undefined}
          min={toOk ? addYears(to, -MAX_RANGE_YEARS) : undefined}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          className={inputClass}
        />
      </label>
      <label className={filterLabelClass}>
        {toLabel}
        <input
          ref={toRef}
          name={toName}
          type="date"
          value={to}
          onChange={(e) => setTo(e.target.value)}
          min={fromOk ? from : undefined}
          max={fromOk ? addYears(from, MAX_RANGE_YEARS) : undefined}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          className={inputClass}
        />
      </label>
      {error && (
        <p
          id={errorId}
          role="alert"
          className="text-xs font-medium text-red-700 sm:col-span-2 lg:col-span-4 dark:text-red-300"
        >
          {error}
        </p>
      )}
    </>
  );
}
