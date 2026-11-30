import { sql } from "./db";
import { randomUUID } from "node:crypto";

export type LessonInput = { id?: string; title: string; titleAr?: string; videoUrl?: string; content?: string; pdfUrl?: string; acceptsHomework?: boolean; homeworkImageUrl?: string };
type QuestionInput = { type: "MULTIPLE_CHOICE" | "ESSAY" | "TRUE_FALSE"; questionText: string; questionImageUrl?: string; options?: { text: string; isCorrect: boolean }[] };
export type QuizInput = { id?: string; title: string; timeLimitMinutes?: number | null; questions: QuestionInput[] };
export type ContentOrderEntry = { type: "lesson" | "quiz"; index: number };

/** Validate identities before any course writes. Missing IDs are only valid for new content. */
export function validateContentIds(items: { id?: string }[], existing: Record<string, unknown>[]): boolean {
  const allowed = new Set(existing.map((item) => item.id));
  const seen = new Set<string>();
  return items.every((item) => {
    if (item.id === undefined) return true;
    if (typeof item.id !== "string" || !allowed.has(item.id) || seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

/** Keep lesson/quiz identities so editing content preserves redeemed codes and student records. */
export async function saveCourseContent(
  courseId: string,
  lessons: LessonInput[] | undefined,
  quizzes: QuizInput[] | undefined,
  contentOrder: ContentOrderEntry[] = [],
): Promise<void> {
  const lessonIds = lessons?.map((lesson) => lesson.id ?? randomUUID());
  const quizIds = quizzes?.map((quiz) => quiz.id ?? randomUUID());
  const queries = [];
  for (const [i, lesson] of (lessons ?? []).entries()) {
    const id = lessonIds![i];
    const position = contentOrder.findIndex((item) => item.type === "lesson" && item.index === i);
    const order = position >= 0 ? position : i;
    // IDs are validated against the course before this function is called.
    queries.push(sql`
      INSERT INTO "Lesson" (id, course_id, title, title_ar, slug, content, video_url, pdf_url, "order", accepts_homework, homework_image_url)
      VALUES (${id}, ${courseId}, ${lesson.title.trim()}, ${lesson.titleAr?.trim() || null}, ${`lesson-${id}`},
              ${lesson.content?.trim() || null}, ${lesson.videoUrl?.trim() || null}, ${lesson.pdfUrl?.trim() || null},
              ${order}, ${!!lesson.acceptsHomework}, ${lesson.homeworkImageUrl?.trim() || null})
      ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, title_ar = EXCLUDED.title_ar,
        content = EXCLUDED.content, video_url = EXCLUDED.video_url, pdf_url = EXCLUDED.pdf_url,
        "order" = EXCLUDED."order", accepts_homework = EXCLUDED.accepts_homework,
        homework_image_url = EXCLUDED.homework_image_url, updated_at = NOW()
      WHERE "Lesson".course_id = ${courseId}
    `);
  }
  if (lessonIds) queries.push(sql`DELETE FROM "Lesson" WHERE course_id = ${courseId} AND NOT (id = ANY(${lessonIds}::text[]))`);
  for (const [i, quiz] of (quizzes ?? []).entries()) {
    const id = quizIds![i];
    const position = contentOrder.findIndex((item) => item.type === "quiz" && item.index === i);
    const order = position >= 0 ? position : (lessons?.length ?? 0) + i;
    const minutes = quiz.timeLimitMinutes;
    const limit = typeof minutes === "number" && Number.isFinite(minutes) && minutes >= 1 ? minutes : null;
    queries.push(sql`
      INSERT INTO "Quiz" (id, course_id, title, "order", time_limit_minutes)
      VALUES (${id}, ${courseId}, ${quiz.title.trim()}, ${order}, ${limit})
      ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, "order" = EXCLUDED."order",
        time_limit_minutes = EXCLUDED.time_limit_minutes, updated_at = NOW()
      WHERE "Quiz".course_id = ${courseId}
    `);
    queries.push(sql`DELETE FROM "Question" WHERE quiz_id = ${id}`);
    for (const [qi, question] of (quiz.questions ?? []).entries()) {
      const questionId = randomUUID();
      queries.push(sql`
        INSERT INTO "Question" (id, quiz_id, type, question_text, question_image_url, "order")
        VALUES (${questionId}, ${id}, ${question.type}, ${question.questionText?.trim() || ""},
                ${question.questionImageUrl?.trim() || null}, ${qi + 1})
      `);
      if (question.type === "MULTIPLE_CHOICE" || question.type === "TRUE_FALSE") {
        for (const option of question.options ?? []) {
          queries.push(sql`
            INSERT INTO "QuestionOption" (id, question_id, text, is_correct)
            VALUES (${randomUUID()}, ${questionId}, ${option.text?.trim() || ""}, ${!!option.isCorrect})
          `);
        }
      }
    }
  }
  if (quizIds) queries.push(sql`DELETE FROM "Quiz" WHERE course_id = ${courseId} AND NOT (id = ANY(${quizIds}::text[]))`);
  if (queries.length) await sql.transaction(queries);
}
