"use client";

import { useActionState, useEffect, useId, useRef, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { ActionMessage } from "../../action-form";
import { replayEventAction, type IntegrationActionState } from "../../actions";
import type { replayState } from "../event-format";

const idle: IntegrationActionState = { status: "idle" };

/**
 * The content of the Replay card (Stage 13.6 Gate 4): the button, or why there is none, and the
 * result. Form, dialog and message stay mounted when the button disappears after a replay.
 */
export function ReplayEvent({
  slug,
  eventId,
  replayCount,
  state,
}: {
  slug: string;
  eventId: string;
  replayCount: number;
  state: ReturnType<typeof replayState>;
}) {
  const [result, action, pending] = useActionState(
    replayEventAction.bind(null, slug, eventId, replayCount),
    idle,
  );
  const formId = useId();
  const [confirming, setConfirming] = useState(false);
  // Where the focus goes when the dialog closes: the button, or the text that replaced it.
  const focusTarget = useRef<HTMLElement>(null);
  // Blocks a second submit before `pending` turns true; closes the dialog afterwards.
  const submitting = useRef(false);
  const wasPending = useRef(false);
  useEffect(() => {
    if (wasPending.current && !pending) {
      submitting.current = false;
      setConfirming(false);
    }
    wasPending.current = pending;
  }, [pending]);

  const possible = state.kind === "possible";
  // "Back in the queue" is true only while the event waits; later the status says more.
  const outdated = result.status === "success" && state.kind !== "queued";

  return (
    <div className="flex flex-col items-start gap-3">
      <p
        ref={(node) => {
          if (!possible) focusTarget.current = node;
        }}
        tabIndex={possible ? undefined : -1}
        className="text-sm text-[var(--ui-text-muted)]"
      >
        {state.text}
      </p>
      <form
        id={formId}
        action={action}
        onSubmit={(e) => {
          if (submitting.current || pending) e.preventDefault();
          else submitting.current = true;
        }}
        className="empty:hidden"
      >
        {possible && (
          <button
            ref={(node) => {
              focusTarget.current = node;
            }}
            type="button"
            disabled={pending}
            aria-haspopup="dialog"
            onClick={() => setConfirming(true)}
            className="ui-btn ui-btn-primary disabled:cursor-not-allowed disabled:opacity-60"
          >
            {pending ? "Replaying…" : "Replay event"}
          </button>
        )}
        <ConfirmDialog
          open={confirming}
          onClose={() => setConfirming(false)}
          returnFocusRef={focusTarget}
          formId={formId}
          title="Replay this event?"
          description={
            <p>
              The event goes back in the queue and is tried again. If the cause was not fixed, it
              will fail again. A learner who is already enrolled is not enrolled twice. The replay
              is recorded with your name.
            </p>
          }
          confirmLabel="Replay event"
          pendingLabel="Replaying…"
          pending={pending}
        />
      </form>
      <ActionMessage state={outdated ? idle : result} />
    </div>
  );
}
