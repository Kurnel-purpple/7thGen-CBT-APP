/// <reference path="../pb_data/types.d.ts" />

/**
 * POST /api/cbt/exams/delete   { examId, dryRun? }
 *
 * Deletes an exam together with its student results, in one transaction.
 *
 * WHY a route: results.exam_id is a REQUIRED relation without cascade, so an
 * exam can't be deleted while any result points at it — and the results
 * deleteRule is admin-only (protecting grades). A teacher deleting their own
 * exam therefore always failed with "Make sure that the record is not part of
 * a required relation reference". This route checks the caller may delete
 * the exam, then removes the results and the exam with server privileges.
 *
 * Who may delete:
 *   - the teacher who created the exam
 *   - an admin of the exam's school
 *   - a super_admin
 *
 * dryRun: true → nothing is deleted; returns { results, admissionSessions }
 * so the confirmation can say what will go with it.
 *
 * Exams used by an admission session are refused: candidates' records hang
 * off those sessions, and silently deleting them is not a teacher's call.
 *
 * NOTE: v0.21 runs each handler in an isolated goja runtime — everything the
 * handler needs is defined inside it.
 */
routerAdd("POST", "/api/cbt/exams/delete", (c) => {
    const info = $apis.requestInfo(c);
    const caller = info.authRecord;
    if (!caller) throw new UnauthorizedError("You must be signed in.");

    const role = caller.getString("role");
    if (role !== "teacher" && role !== "admin" && role !== "super_admin") {
        throw new ForbiddenError("Only teachers and administrators can delete exams.");
    }

    const data = info.data || {};
    const examId = (data.examId || "").toString().trim();
    const dryRun = data.dryRun === true || data.dryRun === "true";
    if (!examId) throw new BadRequestError("Missing the exam to delete.");

    const dao = $app.dao();

    let exam;
    try {
        exam = dao.findRecordById("exams", examId);
    } catch (e) {
        throw new NotFoundError("That exam no longer exists.");
    }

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
    const creator = exam.getString("created_by");
    let allowed = role === "super_admin" || (creator && creator === callerId);
    if (!allowed && role === "admin") {
        const callerSchool = schoolOf(callerId);
        const examSchool = exam.getString("school_version") || schoolOf(creator);
        allowed = !!callerSchool && callerSchool === examSchool;
    }
    if (!allowed) {
        throw new ForbiddenError("You can only delete your own exams (or, as an admin, exams in your own school).");
    }

    function countWhere(collection, filter) {
        let total = 0;
        const page = 500;
        for (let offset = 0; offset < 100000; offset += page) {
            let rows;
            try {
                rows = dao.findRecordsByFilter(collection, filter, "", page, offset, { id: examId });
            } catch (e) {
                return total; // collection missing on this deploy
            }
            total += rows.length;
            if (rows.length < page) break;
        }
        return total;
    }

    const resultCount = countWhere("results", "exam_id = {:id}");
    const admissionCount = countWhere("admission_sessions", "exam_id = {:id}");

    if (dryRun) {
        return c.json(200, { results: resultCount, admissionSessions: admissionCount });
    }

    if (admissionCount > 0) {
        throw new BadRequestError("This exam is used by an admission session. Remove it from Admissions first, then delete it.");
    }

    let deleted = 0;
    dao.runInTransaction((txDao) => {
        // Delete in pages until none are left (each pass re-reads from the top).
        for (let guard = 0; guard < 1000; guard++) {
            const rows = txDao.findRecordsByFilter("results", "exam_id = {:id}", "", 200, 0, { id: examId });
            if (rows.length === 0) break;
            for (let i = 0; i < rows.length; i++) {
                txDao.deleteRecord(rows[i]);
                deleted++;
            }
        }
        txDao.deleteRecord(txDao.findRecordById("exams", examId));
    });

    console.log("[exam_delete] " + callerId + " (" + role + ") deleted exam " + examId + " with " + deleted + " result(s)");
    return c.json(200, { success: true, deletedResults: deleted });
}, $apis.requireRecordAuth());
