import { describe, expect, it } from "vitest";
import {
  countProgress,
  groupMaterials,
  materialState,
  toMyCourseMaterial,
  type MyCourseMaterial,
} from "@/server/training/material-progress";

/** Stage 12.11: pure helpers behind the My training program cards and course sections. */

let seq = 0;
function m(
  program: string,
  course: string,
  moduleId: string | null,
  done: boolean,
  opened = done,
): MyCourseMaterial {
  seq += 1;
  return {
    id: `m${seq}`,
    programId: program,
    programName: `Program ${program}`,
    courseId: course,
    courseName: `Course ${course}`,
    coursePosition: 0,
    moduleId,
    moduleName: moduleId ? `Module ${moduleId}` : null,
    modulePosition: moduleId ? 0 : null,
    title: `Material ${seq}`,
    description: null,
    fileName: "f.pdf",
    mimeType: "application/pdf",
    sizeBytes: 1,
    updatedAt: new Date(0),
    firstOpenedAt: opened ? new Date(1) : null,
    completedAt: done ? new Date(2) : null,
  };
}

describe("countProgress", () => {
  it("rounds down and is 0 for nothing", () => {
    expect(countProgress([])).toEqual({ completed: 0, total: 0, percent: 0 });
    expect(
      countProgress([m("p", "c", null, true), m("p", "c", null, false), m("p", "c", null, false)]),
    ).toEqual({
      completed: 1,
      total: 3,
      percent: 33,
    });
    // 199 of 200 is still 99%, never 100% before everything is done.
    const many = Array.from({ length: 200 }, (_, i) => m("p", "c", null, i > 0));
    expect(countProgress(many).percent).toBe(99);
  });
});

describe("materialState", () => {
  it("completed > started > not started", () => {
    expect(materialState(m("p", "c", null, true))).toBe("completed");
    expect(materialState(m("p", "c", null, false, true))).toBe("started");
    expect(materialState(m("p", "c", null, false))).toBe("not_started");
  });
});

describe("groupMaterials", () => {
  it("keeps the database order and groups by program, course and module", () => {
    const rows = [
      m("A", "c1", null, true),
      m("A", "c1", "x", false),
      m("A", "c1", "x", true),
      m("A", "c2", null, false),
      m("B", "c3", null, true),
    ];
    const groups = groupMaterials(rows);
    expect(groups.map((g) => g.programId)).toEqual(["A", "B"]);
    const [a, b] = groups;
    expect(a.progress).toEqual({ completed: 2, total: 4, percent: 50 });
    expect(a.courses.map((c) => c.courseId)).toEqual(["c1", "c2"]);
    expect(a.courses[0].sections.map((s) => [s.moduleId, s.items.length])).toEqual([
      [null, 1],
      ["x", 2],
    ]);
    expect(a.courses[0].progress.percent).toBe(66);
    expect(b.progress.percent).toBe(100);
  });
});

describe("toMyCourseMaterial", () => {
  it("maps database rows (string numbers and timestamps)", () => {
    const row = toMyCourseMaterial({
      material_id: "id",
      program_id: "p",
      program_name: "P",
      course_id: "c",
      course_name: "C",
      course_position: "2",
      module_id: null,
      module_name: null,
      module_position: null,
      title: "T",
      description: null,
      file_name: "f.pdf",
      mime_type: "application/pdf",
      size_bytes: "1024",
      updated_at: "2026-12-01T00:00:00Z",
      first_opened_at: null,
      completed_at: "2026-12-02T00:00:00Z",
    });
    expect(row.coursePosition).toBe(2);
    expect(row.sizeBytes).toBe(1024);
    expect(row.completedAt).toEqual(new Date("2026-12-02T00:00:00Z"));
    expect(row.firstOpenedAt).toBeNull();
  });
});
