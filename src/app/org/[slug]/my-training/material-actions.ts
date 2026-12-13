"use server";

import { refresh } from "next/cache";
import { checkOrgPermission } from "@/server/authz/org-access";
import { idParam } from "@/server/training/common";
import { markFileDone, markVideoWatched } from "@/server/training/material-progress";
import { TRAINING_PAGE_PERMISSIONS } from "@/server/training/ui-permissions";
import { requestLogger } from "@/server/log/request";

/**
 * Stage 12.11: the video player reached the end of a video - mark it completed for the signed-in
 * learner. Same permission as the My training page (records:view-own); the database records
 * only for the caller and only for a video they may open now (drizzle/0041). Never throws to
 * the browser: a failed call just leaves the video "Started".
 */
export async function markVideoWatchedAction(
  slug: string,
  materialId: string,
): Promise<{ completed: boolean }> {
  if (!idParam.safeParse(materialId).success) return { completed: false };
  const access = await checkOrgPermission(slug, TRAINING_PAGE_PERMISSIONS.myTraining);
  if (access.status !== "ok") return { completed: false };
  try {
    const completed = await markVideoWatched({ user: access.user, org: access.org }, materialId);
    if (completed) refresh();
    return { completed };
  } catch (error) {
    (await requestLogger({ action: "markVideoWatched", slug })).error(
      { err: error },
      "Marking a video as watched failed",
    );
    return { completed: false };
  }
}

/**
 * "Mark as done" on a file the learner has opened (drizzle/0043: opening alone never completes
 * a file). Same permission and rules as markVideoWatchedAction; the database checks that the
 * file was opened first and that the caller may open it.
 */
export async function markFileDoneAction(
  slug: string,
  materialId: string,
): Promise<{ completed: boolean }> {
  if (!idParam.safeParse(materialId).success) return { completed: false };
  const access = await checkOrgPermission(slug, TRAINING_PAGE_PERMISSIONS.myTraining);
  if (access.status !== "ok") return { completed: false };
  try {
    const completed = await markFileDone({ user: access.user, org: access.org }, materialId);
    if (completed) refresh();
    return { completed };
  } catch (error) {
    (await requestLogger({ action: "markFileDone", slug })).error(
      { err: error },
      "Marking a file as done failed",
    );
    return { completed: false };
  }
}
