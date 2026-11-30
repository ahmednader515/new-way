/* eslint-disable @typescript-eslint/no-require-imports */
// Uses an isolated embedded PostgreSQL instance, never DATABASE_URL.
// Install @electric-sql/pglite locally, or set PGLITE_MODULE_PATH to an external install.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");
const { randomUUID } = require("node:crypto");
const ts = require("typescript");
const { PGlite } = require(process.env.PGLITE_MODULE_PATH || "@electric-sql/pglite");
const root = path.join(__dirname, "..");

function loadFunctions(file, names, globals) {
  const source = fs.readFileSync(path.join(root, file), "utf8");
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const functions = ast.statements.filter((s) => ts.isFunctionDeclaration(s) && names.includes(s.name?.text))
    .map((s) => s.getText(ast)).join("\n");
  const context = vm.createContext({ exports: {}, ...globals });
  vm.runInContext(ts.transpile(functions, { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }), context);
  return context.exports;
}

test("activation access survives course maintenance", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(fs.readFileSync(path.join(root, "scripts/init-neon-all.sql"), "utf8"));
  const sql = (parts, ...values) => {
    const text = parts.reduce((result, part, i) => result + (i ? `$${i}` : "") + part, "");
    return { text, values, then: (ok, fail) => db.query(text, values).then((r) => r.rows).then(ok, fail) };
  };
  sql.transaction = (queries) => db.transaction(async (tx) => {
    const rows = [];
    for (const query of queries) rows.push((await tx.query(query.text, query.values)).rows);
    return rows;
  });
  const content = loadFunctions("lib/course-content.ts", ["saveCourseContent", "validateContentIds"], { sql, randomUUID });
  const access = loadFunctions("lib/db.ts", ["useActivationCode", "deleteActivationCodes", "getAllowedLessonIdsForUserCourse", "getAllowedQuizIdsForUserCourse"], { sql, generateId: randomUUID });
  async function fixture() {
    await db.exec(`TRUNCATE "User", "Course" CASCADE;
      INSERT INTO "User" (id,email,password_hash,name) VALUES ('student','test@example.invalid','test','Student');
      INSERT INTO "Course" (id,title,slug,description) VALUES ('course','Course','course','Description');
      INSERT INTO "Lesson" (id,course_id,title,slug) VALUES ('lesson','course','Lesson','original-link'), ('lesson2','course','Lesson 2','original-link-2');
      INSERT INTO "Quiz" (id,course_id,title) VALUES ('quiz','course','Quiz');
      INSERT INTO "ActivationCode" (id,course_id,code) VALUES ('scoped','course','SCOPED'),('full','course','FULL');
      INSERT INTO "ActivationCodeLesson" VALUES ('scoped','lesson');
      INSERT INTO "ActivationCodeQuiz" VALUES ('scoped','quiz');`);
  }
  const count = async (table) => (await db.query(`SELECT COUNT(*)::int AS n FROM "${table}"`)).rows[0].n;
  const lesson = { id: "lesson", title: "Edited lesson", videoUrl: "https://example.invalid/new-video" };
  const quiz = { id: "quiz", title: "Edited quiz", questions: [{ type: "TRUE_FALSE", questionText: "Updated question?", options: [{ text: "True", isCorrect: true }] }] };

  await t.test("reproduces the old edit bug: cascading deletion destroys scoped access", async () => {
    await fixture();
    await access.useActivationCode("scoped", "student");
    await db.exec(`DELETE FROM "Lesson" WHERE course_id='course'; DELETE FROM "Quiz" WHERE course_id='course';`);
    assert.equal((await access.getAllowedLessonIdsForUserCourse("student", "course")).length, 0);
    assert.equal((await access.getAllowedQuizIdsForUserCourse("student", "course")).length, 0);
  });
  await t.test("editing, reordering and adding content keeps redeemed access and lesson URLs", async () => {
    await fixture();
    await access.useActivationCode("scoped", "student");
    await db.exec(`INSERT INTO "QuizAttempt" (id,user_id,quiz_id,score,total_questions) VALUES ('attempt','student','quiz',1,1);`);
    await content.saveCourseContent("course", [{ id: "lesson2", title: "Reordered" }, lesson, { title: "New lesson" }], [quiz], [{ type: "quiz", index: 0 }, { type: "lesson", index: 1 }]);
    assert.equal((await access.getAllowedLessonIdsForUserCourse("student", "course"))[0], "lesson");
    assert.equal((await access.getAllowedQuizIdsForUserCourse("student", "course"))[0], "quiz");
    assert.equal(await count("Enrollment"), 0, "a scoped code must not grant the whole course");
    assert.equal(await count("QuizAttempt"), 1);
    assert.equal(await count("Lesson"), 3);
    const saved = (await db.query(`SELECT title,slug,"order" FROM "Lesson" WHERE id='lesson'`)).rows[0];
    assert.deepEqual(saved, { title: "Edited lesson", slug: "original-link", order: 1 });
  });
  await t.test("failed content saves roll back edits and preserve access", async () => {
    await fixture();
    await access.useActivationCode("scoped", "student");
    await assert.rejects(content.saveCourseContent("course", [lesson], [{ ...quiz, questions: [{ type: "INVALID", questionText: "fail" }] }]));
    assert.equal(await count("Lesson"), 2);
    assert.equal((await db.query(`SELECT title FROM "Lesson" WHERE id='lesson'`)).rows[0].title, "Lesson");
    assert.equal((await access.getAllowedLessonIdsForUserCourse("student", "course"))[0], "lesson");
    assert.equal((await access.getAllowedQuizIdsForUserCourse("student", "course"))[0], "quiz");
  });
  await t.test("omitted content stays intact; explicit removal only deletes omitted items", async () => {
    await fixture();
    await content.saveCourseContent("course", undefined, undefined);
    assert.equal(await count("Lesson"), 2);
    await content.saveCourseContent("course", [lesson], undefined);
    assert.equal(await count("Lesson"), 1);
    assert.equal(await count("Quiz"), 1);
  });
  await t.test("redeemed codes survive bulk deletion while unused codes are deleted", async () => {
    await fixture();
    await access.useActivationCode("scoped", "student");
    assert.equal(await access.deleteActivationCodes(["scoped", "full"]), 1);
    assert.equal((await access.getAllowedLessonIdsForUserCourse("student", "course"))[0], "lesson");
    assert.equal((await access.getAllowedQuizIdsForUserCourse("student", "course"))[0], "quiz");
  });
  await t.test("full-course redemption persists enrollment and prevents reuse", async () => {
    await fixture();
    const result = await access.useActivationCode("full", "student");
    assert.equal(result.courseId, "course");
    assert.equal(result.lessonIds.length, 0);
    assert.equal(await count("Enrollment"), 1);
    assert.equal(await access.useActivationCode("full", "student"), null);
  });
  await t.test("enrollment failure leaves the code available for retry", async () => {
    await fixture();
    await db.exec(`CREATE FUNCTION reject_enrollment() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated failure'; END $$;
      CREATE TRIGGER reject_enrollment BEFORE INSERT ON "Enrollment" FOR EACH ROW EXECUTE FUNCTION reject_enrollment();`);
    await assert.rejects(access.useActivationCode("full", "student"), /simulated failure/);
    const row = (await db.query(`SELECT used_at,used_by_user_id FROM "ActivationCode" WHERE id='full'`)).rows[0];
    assert.deepEqual(row, { used_at: null, used_by_user_id: null });
    await db.exec(`DROP TRIGGER reject_enrollment ON "Enrollment"; DROP FUNCTION reject_enrollment();`);
    assert.ok(await access.useActivationCode("full", "student"));
  });
  await t.test("unavailable scope tables fail without consuming a code or granting full access", async () => {
    await fixture();
    await db.exec(`ALTER TABLE "ActivationCodeQuiz" RENAME TO "UnavailableScope";`);
    try {
      await assert.rejects(access.useActivationCode("scoped", "student"));
      assert.equal(await count("Enrollment"), 0);
      assert.equal((await db.query(`SELECT used_at FROM "ActivationCode" WHERE id='scoped'`)).rows[0].used_at, null);
    } finally {
      await db.exec(`ALTER TABLE "UnavailableScope" RENAME TO "ActivationCodeQuiz";`);
    }
  });
  await t.test("identity validation rejects foreign, stale and duplicate IDs", () => {
    const existing = [{ id: "lesson" }];
    assert.equal(content.validateContentIds([lesson, { title: "New" }], existing), true);
    assert.equal(content.validateContentIds([{ id: "foreign" }], existing), false);
    assert.equal(content.validateContentIds([lesson, lesson], existing), false);
  });
});

test("course update API rejects old editors and invalid identities before writing", async () => {
  const writes = [];
  const source = fs.readFileSync(path.join(root, "app/api/dashboard/courses/[id]/route.ts"), "utf8");
  const { validateContentIds } = loadFunctions("lib/course-content.ts", ["validateContentIds"], {});
  const modules = {
    "next/server": { NextResponse: { json: (body, options = {}) => ({ body, status: options.status ?? 200 }) } },
    "next-auth": { getServerSession: async () => ({ user: { id: "admin", role: "ADMIN" } }) },
    "@/lib/auth": { authOptions: {} },
    "@/lib/permissions": { canManageCourse: () => true },
    "@/lib/db": {
      getCourseById: async () => ({ id: "course" }),
      getCourseForEdit: async () => ({ lessons: [{ id: "lesson" }], quizzes: [{ id: "quiz" }] }),
      updateCourse: async () => writes.push("metadata"),
    },
    "@/lib/course-content": { validateContentIds, saveCourseContent: async (...args) => writes.push(args) },
  };
  const context = vm.createContext({ exports: {}, require: (name) => {
    assert.ok(modules[name], `Unexpected dependency ${name}`);
    return modules[name];
  } });
  vm.runInContext(ts.transpile(source, { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }), context);
  const send = (body) => context.exports.PUT({ json: async () => body }, { params: Promise.resolve({ id: "course" }) });
  const body = { titleAr: "Title", titleEn: "Title", descriptionAr: "Description", descriptionEn: "Description", lessons: [{ id: "lesson", title: "Edited" }] };
  assert.equal((await send(body)).status, 409);
  assert.equal(writes.length, 0);
  assert.equal((await send({ ...body, contentIdentityVersion: 1, lessons: [{ id: "foreign" }] })).status, 400);
  assert.equal(writes.length, 0);
  assert.equal((await send({ ...body, contentIdentityVersion: 1 })).status, 200);
  assert.equal(writes[1][1][0].id, "lesson");
});
