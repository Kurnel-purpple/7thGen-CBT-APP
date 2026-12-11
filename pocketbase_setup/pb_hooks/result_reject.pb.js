/// <reference path="../pb_data/types.d.ts" />

/**
 * POST /api/cbt/results/reject   { resultId, reason }
 *
 * A teacher "bounces" a student's submitted exam (from the green dot on the
 * exam card). The submission is deleted, so the exam comes back to the
 * student as a new exam to take again from scratch — full time, no saved
 * answers. The reason is stored in result_rejections, where the student (and
 * only that student, plus their school's staff) can read it.
 *
 * WHY a route: the results deleteRule is admin-only (it protects grades), so a
 * teacher's browser can't delete the row itself — the same reason exam delete
 * is a route (exam_delete.pb.js).
 *
 * Who may reject:
 *   - the teacher who created the exam
 *   - an admin of the exam's school
 *   - a super_admin
 *
 * Only finished attempts. An attempt still in progress already has its own
 * actions (Auto Submit, Grant Retake).
 *
 * NOTE: v0.21 runs each handler in an isolated goja runtime — everything the
 * handler needs is defined inside it.
 */
routerAdd("POST", "/api/cbt/results/reject", (c) => {
    const info = $apis.requestInfo(c);
    const caller = info.authRecord;
    if (!caller) throw new UnauthorizedError("You must be signed in.");

    const role = caller.getString("role");
    if (role !== "teacher" && role !== "admin" && role !== "super_admin") {
        throw new ForbiddenError("Only teachers and administrators can reject a submission.");
    }

    const data = info.data || {};
    const resultId = String(data.resultId || "").trim();
    const reason = String(data.reason || "").replace(/\s+/g, " ").trim().slice(0, 500);
    if (!resultId) throw new BadRequestError("Missing the submission to reject.");
    if (reason.length < 3) throw new BadRequestError("Write the reason the student will see.");

    const dao = $app.dao();

    let result;
    try {
        result = dao.findRecordById("results", resultId);
    } catch (e) {
        throw new NotFoundError("That submission no longer exists. It may already have been rejected.");
    }

    let flags = {};
    try { flags = JSON.parse(result.getString("flags") || "{}") || {}; } catch (e) { flags = {}; }
    const breached = !!(flags._proctor && flags._proctor.breached);
    if (flags._status === "in-progress" && !breached) {
        throw new BadRequestError("This student hasn't submitted yet. Use Grant Retake on the in-progress list instead.");
    }

    const examId = result.getString("exam_id");
    let exam = null;
    try { exam = dao.findRecordById("exams", examId); } catch (e) { exam = null; }

    function schoolOf(userId) {
        if (!userId) return "";
        try {
            const u = dao.findRecordById("users", userId);
            const sv = u.getString("school_version");
            if (sv) return sv;
        } catch (e) { /* fall through to profile */ }
        try {
            const rows = dao.findRecordsByFilter("profiles", "user = {:uid}", "", 1, 0, { uid: userId });
            if (rows.length > 0) return rows[0].getString("school_version");
        } catch (e) { /* none */ }
        return "";
    }

    const callerId = caller.getId();
    const creator = exam ? exam.getString("created_by") : "";
    const school = result.getString("school_version") || (exam && exam.getString("school_version")) || schoolOf(creator);
    let allowed = role === "super_admin" || (!!creator && creator === callerId);
    if (!allowed && role === "admin") {
        const callerSchool = schoolOf(callerId);
        allowed = !!callerSchool && callerSchool === school;
    }
    if (!allowed) {
        throw new ForbiddenError("Only the exam's teacher or an administrator of the school can reject this submission.");
    }

    const studentId = result.getString("student_id");
    let studentName = String(flags._studentName || "");
    if (!studentName) {
        try { studentName = dao.findRecordById("users", studentId).getString("name"); } catch (e) { /* keep blank */ }
    }

    let answers = {};
    try { answers = JSON.parse(result.getString("answers") || "{}") || {}; } catch (e) { answers = {}; }

    dao.runInTransaction((txDao) => {
        const col = txDao.findCollectionByNameOrId("result_rejections");
        const row = new Record(col);
        row.set("student_id", studentId);
        row.set("student_name", studentName.slice(0, 160));
        row.set("exam_id", examId);
        row.set("exam_title", exam ? exam.getString("title").slice(0, 300) : "");
        row.set("reason", reason);
        row.set("rejected_by", callerId);
        row.set("rejected_by_name", (caller.getString("name") || "").slice(0, 160));
        row.set("previous_score", result.getFloat("score"));
        row.set("previous_total", result.getFloat("total_points"));
        row.set("previous_submitted_at", result.getString("submitted_at"));
        row.set("previous_attempt", { answers: answers, flags: flags });
        row.set("school_version", school);
        txDao.saveRecord(row);
        txDao.deleteRecord(result);
    });

    console.log("[result_reject] " + callerId + " (" + role + ") rejected result " + resultId + " of exam " + examId);
    return c.json(200, { success: true });
}, $apis.requireRecordAuth());
