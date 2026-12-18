import Link from "next/link";
import { Badge } from "@/components/badges";
import { OrgNav } from "@/components/org-nav";
import { REVIEW_FILTERS, type ReviewItem, type ReviewPage } from "@/server/assistant/review";
import { hasPermission, type MemberRole } from "@/server/authz/permissions";
import { ActionForm, type ActionConfirm } from "../_training/action-form";
import { EmptyState, Panel } from "../_training/detail-ui";
import { fileTypeLabel, formatBytes } from "../_training/material-format";
import { formatDate } from "../_training/ui";
import {
  approveMaterialAction,
  rejectMaterialAction,
  setAssistantEnabledAction,
  withdrawMaterialAction,
} from "./actions";
import {
  FAILURES,
  FILTER_LABELS,
  approvalBadge,
  processingBadge,
  reviewHref,
  usageText,
} from "./format";

/**
 * Stage 14.4: which training materials the AI assistant may use, and its on/off switch.
 * Display only: page.tsx checks the permission, the actions and PostgreSQL check it again.
 * The text read from a file is never on this page; "Open file" uses the normal checked download.
 */
export function ReviewView({
  slug,
  name,
  role,
  data,
}: {
  slug: string;
  name: string;
  role: MemberRole;
  data: ReviewPage;
}) {
  return (
    <div className="flex flex-col gap-8">
      <OrgNav slug={slug} name={name} role={role} current="assistant-materials" />

      <div>
        <h2 className="text-xl font-semibold tracking-tight text-[var(--ui-text)]">AI assistant</h2>
        <p className="mt-1 max-w-3xl text-sm text-[var(--ui-text-muted)]">
          The assistant answers questions from approved training materials only. Open each file and
          check it before you approve it.
        </p>
      </div>

      <AssistantSwitch
        slug={slug}
        enabled={data.enabled}
        canSwitch={hasPermission(role, "assistant:switch")}
      />

      <nav aria-label="Filter materials">
        <ul className="flex flex-wrap gap-2">
          {REVIEW_FILTERS.map((filter) => (
            <li key={filter}>
              <Link
                href={reviewHref(slug, filter)}
                aria-current={filter === data.filter ? "page" : undefined}
                className={`ui-btn min-h-9 px-3 text-sm ${
                  filter === data.filter ? "ui-btn-primary" : "ui-btn-secondary"
                }`}
              >
                {`${FILTER_LABELS[filter]} (${data.counts[filter]})`}
              </Link>
            </li>
          ))}
        </ul>
      </nav>

      <Panel
        id="assistant-materials"
        title="Training materials"
        count={data.counts[data.filter]}
        description="A material that is not approved is never used."
      >
        {data.items.length === 0 ? (
          <EmptyState icon="assistant-materials" title="No materials here">
            {data.filter === "all"
              ? "Materials appear here when they have been added to a course."
              : "No material matches this filter."}
          </EmptyState>
        ) : (
          <ul className="divide-y divide-[var(--ui-border)]">
            {data.items.map((item) => (
              <MaterialRow key={item.id} slug={slug} item={item} />
            ))}
          </ul>
        )}
      </Panel>

      {data.pages > 1 && (
        <nav aria-label="Pages" className="flex items-center justify-between gap-3 text-sm">
          {data.page > 1 ? (
            <Link
              href={reviewHref(slug, data.filter, data.page - 1)}
              className="ui-btn ui-btn-secondary"
            >
              ← Previous
            </Link>
          ) : (
            <span />
          )}
          <span className="text-[var(--ui-text-muted)]">{`Page ${data.page} of ${data.pages}`}</span>
          {data.page < data.pages ? (
            <Link
              href={reviewHref(slug, data.filter, data.page + 1)}
              className="ui-btn ui-btn-secondary"
            >
              Next →
            </Link>
          ) : (
            <span />
          )}
        </nav>
      )}
    </div>
  );
}

function AssistantSwitch({
  slug,
  enabled,
  canSwitch,
}: {
  slug: string;
  enabled: boolean;
  canSwitch: boolean;
}) {
  const confirm: ActionConfirm = enabled
    ? {
        title: "Turn the assistant off?",
        description: "Nobody in this organization can ask questions. Approvals stay.",
        confirmLabel: "Turn off",
        pendingLabel: "Turning off…",
      }
    : {
        title: "Turn the assistant on?",
        description:
          "Members can then ask questions about the approved materials they are allowed to open. You can turn it off at any time.",
        confirmLabel: "Turn on",
        pendingLabel: "Turning on…",
        tone: "primary",
      };
  return (
    <section
      aria-labelledby="assistant-switch-title"
      className="ui-card flex flex-col gap-4 px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6"
    >
      <div>
        <h3
          id="assistant-switch-title"
          className="flex flex-wrap items-center gap-2 font-semibold text-[var(--ui-text)]"
        >
          Assistant for this organization
          <Badge tone={enabled ? "success" : "neutral"} dot>
            {enabled ? "On" : "Off"}
          </Badge>
        </h3>
        <p className="mt-1 text-sm text-[var(--ui-text-muted)]">
          {enabled
            ? "Members can ask questions about approved materials they are allowed to open."
            : "Nobody can ask questions. You can already review and approve materials."}
          {!canSwitch && " Only owners and admins can change this."}
        </p>
      </div>
      {canSwitch && (
        <ActionForm
          action={setAssistantEnabledAction.bind(null, slug, !enabled)}
          submitLabel={enabled ? "Turn off" : "Turn on"}
          variant={enabled ? "brandDanger" : "brand"}
          className="flex shrink-0 flex-col gap-2"
          confirm={confirm}
        />
      )}
    </section>
  );
}

function MaterialRow({ slug, item }: { slug: string; item: ReviewItem }) {
  const approval = approvalBadge(item);
  const processing = processingBadge(item);
  const failure = item.approval?.failure ? FAILURES[item.approval.failure] : null;
  return (
    <li className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-medium break-words text-[var(--ui-text)]">{item.title}</span>
          <Badge tone={approval.tone} dot>
            {approval.label}
          </Badge>
          {processing && (
            <Badge tone={processing.tone} dot>
              {processing.label}
            </Badge>
          )}
        </p>
        <p className="mt-1 text-xs break-words text-[var(--ui-text-subtle)]">
          {[item.programName, item.courseName, item.moduleName].filter(Boolean).join(" · ")}
        </p>
        <p className="mt-1 text-xs break-words text-[var(--ui-text-subtle)]">
          {[item.fileName, fileTypeLabel(item.mimeType), formatBytes(item.sizeBytes)].join(" · ")}
        </p>
        <p className="mt-2 text-sm text-[var(--ui-text-muted)]">{usageText(item)}</p>
        {failure && (
          <p className="mt-1 text-sm text-red-700 dark:text-red-300">{`Reading failed: ${failure.text}`}</p>
        )}
        {item.approval && (
          <p className="mt-1 text-xs text-[var(--ui-text-subtle)]">
            {`Approved by ${item.approval.byName ?? "a former member"} on `}
            <time dateTime={item.approval.at.toISOString()}>{formatDate(item.approval.at)}</time>
          </p>
        )}
      </div>
      <div className="flex shrink-0 flex-wrap items-start gap-2">
        <a
          href={`/org/${slug}/materials/${item.id}/open`}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Open file ${item.title}`}
          className="ui-btn ui-btn-secondary min-h-8 px-2.5 text-xs"
        >
          Open file
        </a>
        {!item.approval && item.readable && (
          <>
            <ActionForm
              action={approveMaterialAction.bind(null, slug, item.id)}
              submitLabel="Approve"
              submitAriaLabel={`Approve ${item.title}`}
              variant="compact"
              className="flex max-w-64 flex-col gap-2"
              confirm={approveDialog(item, "Approve this material?", "Approve")}
            />
            <ActionForm
              action={rejectMaterialAction.bind(null, slug, item.id)}
              submitLabel="Reject"
              submitAriaLabel={`Reject ${item.title}`}
              variant="compactDanger"
              className="flex max-w-64 flex-col gap-2"
              confirm={{
                title: "Reject this material?",
                description: `The assistant will not use “${item.title}”. The decision is recorded in the audit log. You can still approve the material later.`,
                confirmLabel: "Reject",
                pendingLabel: "Rejecting…",
              }}
            />
          </>
        )}
        {failure?.retry && item.notInUse !== "material_archived" && (
          <ActionForm
            action={approveMaterialAction.bind(null, slug, item.id)}
            submitLabel="Try again"
            submitAriaLabel={`Read ${item.title} again`}
            variant="compact"
            className="flex max-w-64 flex-col gap-2"
            confirm={approveDialog(item, "Read this file again?", "Try again")}
          />
        )}
        {item.approval && (
          <ActionForm
            action={withdrawMaterialAction.bind(null, slug, item.id)}
            submitLabel="Withdraw approval"
            submitAriaLabel={`Withdraw approval of ${item.title}`}
            variant="compactDanger"
            className="flex max-w-64 flex-col gap-2"
            confirm={{
              title: "Withdraw the approval?",
              description: `The assistant stops using “${item.title}” at once, and the text read from the file is deleted. The file itself stays in the course.`,
              confirmLabel: "Withdraw approval",
              pendingLabel: "Withdrawing…",
            }}
          />
        )}
      </div>
    </li>
  );
}

function approveDialog(item: ReviewItem, title: string, confirmLabel: string): ActionConfirm {
  return {
    title,
    description: `The text of “${item.title}” will be used to answer questions, and parts of it can be sent to the AI service.`,
    confirmLabel,
    pendingLabel: "Saving…",
    tone: "primary",
    fields: (
      <label className="flex items-start gap-2 text-sm text-[var(--ui-text)]">
        <input type="checkbox" name="confirmed" value="yes" required className="mt-0.5 size-4" />
        <span>
          I have checked the file. It contains no patient records, learner details, passwords or
          other personal or confidential data.
        </span>
      </label>
    ),
  };
}
