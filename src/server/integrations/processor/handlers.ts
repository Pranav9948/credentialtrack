/**
 * Stage 13.5 - the event types the processor can handle.
 *
 * The handlers themselves live in PostgreSQL (0054: processor_run_ping,
 * processor_run_enrollment), called by app.processor_process_event with the locked event row,
 * so the authorization re-check, the business change and the completion are one transaction.
 * This list only lets the worker refuse an unknown type BEFORE calling the database: such an
 * event fails permanently with `unknown_event_type` (the table only allows these two types, so
 * this is defence in depth; the database refuses an unknown type the same way).
 */
export const PROCESSOR_EVENT_TYPES = ["ping", "enrollment.requested"] as const;
export type ProcessorEventType = (typeof PROCESSOR_EVENT_TYPES)[number];

export function isProcessorEventType(value: string): value is ProcessorEventType {
  return (PROCESSOR_EVENT_TYPES as readonly string[]).includes(value);
}
