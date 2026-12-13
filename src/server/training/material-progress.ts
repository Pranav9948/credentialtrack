import "server-only";
import { sql } from "drizzle-orm";
import { withDbContext } from "@/server/db/context";
import { VIDEO_MIME_TYPES } from "@/lib/file-rules";
import { dbContext, type OrgActor } from "./common";

/**
 * A learner's own progress through the course materials (Stage 12.11, My training).
 *
 * PostgreSQL decides everything (drizzle/0041_material_progress.sql): app.my_materials returns
 * only the materials the CALLING learner may open now (app.learner_can_view_material), in
 * course and module order, with their own progress; app.record_material_progress records only
 * for the caller and only for those materials. Opening alone never completes anything
 * (drizzle/0043): a file is completed when the learner presses "Mark as done" after opening it;
 * a video only when the player reports it was watched to the end.
 *
 * Shown to the learner only. It does not count toward requirements, eligibility, hours or
 * certificates.
 */

export interface MyCourseMaterial {
  id: string;
  programId: string;
  programName: string;
  courseId: string;
  courseName: string;
  coursePosition: number;
  moduleId: string | null;
  moduleName: string | null;
  modulePosition: number | null;
  title: string;
  description: string | null;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  updatedAt: Date;
  /** First time this learner opened (or started) it; null = not opened yet. */
  firstOpenedAt: Date | null;
  /** null = not completed yet. */
  completedAt: Date | null;
}

type Row = {
  material_id: string;
  program_id: string;
  program_name: string;
  course_id: string;
  course_name: string;
  course_position: number | string;
  module_id: string | null;
  module_name: string | null;
  module_position: number | string | null;
  title: string;
  description: string | null;
  file_name: string;
  mime_type: string;
  size_bytes: number | string;
  updated_at: Date | string;
  first_opened_at: Date | string | null;
  completed_at: Date | string | null;
};

const toDate = (v: Date | string) => (v instanceof Date ? v : new Date(v));
const toDateOrNull = (v: Date | string | null) => (v === null ? null : toDate(v));

/** Maps one row of app.my_materials (pure; exported for tests). */
export function toMyCourseMaterial(r: Row): MyCourseMaterial {
  return {
    id: r.material_id,
    programId: r.program_id,
    programName: r.program_name,
    courseId: r.course_id,
    courseName: r.course_name,
    coursePosition: Number(r.course_position),
    moduleId: r.module_id,
    moduleName: r.module_name,
    modulePosition: r.module_position === null ? null : Number(r.module_position),
    title: r.title,
    description: r.description,
    fileName: r.file_name,
    mimeType: r.mime_type,
    sizeBytes: Number(r.size_bytes),
    updatedAt: toDate(r.updated_at),
    firstOpenedAt: toDateOrNull(r.first_opened_at),
    completedAt: toDateOrNull(r.completed_at),
  };
}

/** The caller's openable materials with their own progress, in program/course/module order. */
export async function listMyCourseMaterials(actor: OrgActor): Promise<MyCourseMaterial[]> {
  return withDbContext(
    dbContext(actor),
    async (tx) => {
      const result = await tx.execute<Row>(
        sql`SELECT * FROM app.my_materials(${actor.org.id}::uuid)`,
      );
      return result.rows.map(toMyCourseMaterial);
    },
    { accessMode: "read only" },
  );
}

/**
 * The video player reached the end of a video: mark it completed for the caller. Returns
 * whether it is completed now (false: not a material the caller may open, or not a video).
 */
export async function markVideoWatched(actor: OrgActor, materialId: string): Promise<boolean> {
  return withDbContext(dbContext(actor), async (tx) => {
    const result = await tx.execute<{ completed_at: Date | string | null }>(
      sql`SELECT app.record_material_progress(${actor.org.id}::uuid, ${materialId}::uuid, 'video_watched') AS completed_at`,
    );
    return (result.rows[0]?.completed_at ?? null) !== null;
  });
}

/**
 * "Mark as done" on a FILE the caller has already opened: mark it completed for the caller.
 * Returns whether it is completed now (false: not opened yet, a video, or not a material the
 * caller may open). The database decides (drizzle/0043).
 */
export async function markFileDone(actor: OrgActor, materialId: string): Promise<boolean> {
  return withDbContext(dbContext(actor), async (tx) => {
    const result = await tx.execute<{ completed_at: Date | string | null }>(
      sql`SELECT app.record_material_progress(${actor.org.id}::uuid, ${materialId}::uuid, 'marked_done') AS completed_at`,
    );
    return (result.rows[0]?.completed_at ?? null) !== null;
  });
}

// ---------------------------------------------------------------------------- grouping

export type MaterialState = "completed" | "started" | "not_started";

export function materialState(m: Pick<MyCourseMaterial, "firstOpenedAt" | "completedAt">) {
  if (m.completedAt) return "completed" as const;
  if (m.firstOpenedAt) return "started" as const;
  return "not_started" as const;
}

export const isVideo = (mimeType: string) => VIDEO_MIME_TYPES.includes(mimeType);

export interface ProgressCount {
  completed: number;
  total: number;
  /** Whole percent, rounded down (100 only when everything is completed). */
  percent: number;
}

export function countProgress(items: Pick<MyCourseMaterial, "completedAt">[]): ProgressCount {
  const total = items.length;
  const completed = items.filter((m) => m.completedAt !== null).length;
  return { completed, total, percent: total === 0 ? 0 : Math.floor((completed / total) * 100) };
}

export interface CourseGroup {
  courseId: string;
  courseName: string;
  /** Materials of the course itself first, then one section per module (in order). */
  sections: { moduleId: string | null; moduleName: string | null; items: MyCourseMaterial[] }[];
  items: MyCourseMaterial[];
  progress: ProgressCount;
}

export interface ProgramGroup {
  programId: string;
  programName: string;
  courses: CourseGroup[];
  items: MyCourseMaterial[];
  progress: ProgressCount;
}

/** Groups the (already ordered) rows by program, course and module, keeping the order. */
export function groupMaterials(rows: MyCourseMaterial[]): ProgramGroup[] {
  const programs = new Map<string, ProgramGroup>();
  for (const m of rows) {
    let p = programs.get(m.programId);
    if (!p) {
      p = {
        programId: m.programId,
        programName: m.programName,
        courses: [],
        items: [],
        progress: countProgress([]),
      };
      programs.set(m.programId, p);
    }
    p.items.push(m);
    let c = p.courses.find((x) => x.courseId === m.courseId);
    if (!c) {
      c = {
        courseId: m.courseId,
        courseName: m.courseName,
        sections: [],
        items: [],
        progress: countProgress([]),
      };
      p.courses.push(c);
    }
    c.items.push(m);
    let s = c.sections.find((x) => x.moduleId === m.moduleId);
    if (!s) {
      s = { moduleId: m.moduleId, moduleName: m.moduleName, items: [] };
      c.sections.push(s);
    }
    s.items.push(m);
  }
  for (const p of programs.values()) {
    p.progress = countProgress(p.items);
    for (const c of p.courses) c.progress = countProgress(c.items);
  }
  return [...programs.values()];
}
