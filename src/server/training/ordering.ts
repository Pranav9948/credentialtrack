import "server-only";
import { z } from "zod";
import { ValidationError } from "@/server/errors";
import { idParam } from "./common";

/**
 * Ordering of courses within a program and modules within a course (Stage 7.4). The services
 * lock the parent and all its children, then use these helpers; positions are rewritten 0..n-1
 * in one transaction (the per-parent position constraints are DEFERRABLE, checked at commit).
 */

export const reorderSchema = z
  .object({
    ids: z
      .array(idParam, { message: "Please send the new order as a list of ids." })
      .min(1, { message: "Please send the new order as a list of ids." })
      .max(1000, { message: "Too many items." }),
  })
  .strict();
export type ReorderInput = z.infer<typeof reorderSchema>;

export const directionSchema = z.enum(["up", "down"], { message: "Invalid direction." });
export type Direction = z.infer<typeof directionSchema>;

/** The new order must list every current item exactly once - nothing missing, extra or twice. */
export function assertSameItems(current: readonly string[], next: readonly string[], what: string) {
  const wanted = new Set(next);
  const ok =
    wanted.size === next.length &&
    next.length === current.length &&
    current.every((id) => wanted.has(id));
  if (!ok) {
    throw new ValidationError(`The new order must list every ${what} exactly once.`, {
      fieldErrors: { ids: `The new order must list every ${what} exactly once.` },
    });
  }
}

/** Moves one id up or down; unchanged at the ends. */
export function moved(order: readonly string[], id: string, direction: Direction): string[] {
  const next = [...order];
  const i = next.indexOf(id);
  const j = direction === "up" ? i - 1 : i + 1;
  if (i < 0 || j < 0 || j >= next.length) return next;
  [next[i], next[j]] = [next[j], next[i]];
  return next;
}
