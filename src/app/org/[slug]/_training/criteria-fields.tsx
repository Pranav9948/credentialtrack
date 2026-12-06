"use client";

import { useState } from "react";
import { inputClass } from "./ui-classes";

/**
 * Stage 11.2: editable list of assessment criteria (name + maximum points) inside an
 * ActionForm. Sends repeated `criterionName` / `criterionPoints` fields; the server validates
 * and the database decides. The total shown here is only a preview - the database calculates
 * the real total possible points.
 */
export function CriteriaFields({
  initial = [{ name: "", maxPoints: "" }],
}: {
  initial?: { name: string; maxPoints: number | string }[];
}) {
  const [rows, setRows] = useState(
    initial.map((r, i) => ({ key: i, name: r.name, maxPoints: String(r.maxPoints) })),
  );
  const [nextKey, setNextKey] = useState(initial.length);
  const total = rows.reduce((sum, r) => {
    const n = Number(r.maxPoints);
    return Number.isInteger(n) && n > 0 ? sum + n : sum;
  }, 0);
  const update = (key: number, field: "name" | "maxPoints", value: string) =>
    setRows((list) => list.map((r) => (r.key === key ? { ...r, [field]: value } : r)));

  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="text-sm font-medium">Criteria (whole points)</legend>
      {rows.map((r, i) => (
        <div key={r.key} className="flex flex-wrap items-center gap-2">
          <span className="w-6 text-right text-sm text-zinc-500">{i + 1}.</span>
          <input
            name="criterionName"
            value={r.name}
            onChange={(e) => update(r.key, "name", e.target.value)}
            placeholder="Criterion name"
            aria-label={`Criterion ${i + 1} name`}
            maxLength={200}
            className={inputClass}
          />
          <input
            name="criterionPoints"
            type="number"
            min={1}
            max={1000}
            step={1}
            value={r.maxPoints}
            onChange={(e) => update(r.key, "maxPoints", e.target.value)}
            placeholder="Max points"
            aria-label={`Criterion ${i + 1} maximum points`}
            className={`${inputClass} w-28`}
          />
          {rows.length > 1 && (
            <button
              type="button"
              onClick={() => setRows((list) => list.filter((x) => x.key !== r.key))}
              className="text-sm text-zinc-500 underline"
              aria-label={`Remove criterion ${i + 1}`}
            >
              Remove
            </button>
          )}
        </div>
      ))}
      <div className="flex items-center gap-4 text-sm">
        {rows.length < 50 && (
          <button
            type="button"
            onClick={() => {
              setRows((list) => [...list, { key: nextKey, name: "", maxPoints: "" }]);
              setNextKey((k) => k + 1);
            }}
            className="underline"
          >
            + Add criterion
          </button>
        )}
        <span className="text-zinc-500">Total possible points: {total}</span>
      </div>
    </fieldset>
  );
}
