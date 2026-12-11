/// <reference path="../pb_data/types.d.ts" />

/**
 * result_rejections — a teacher "bounced" a student's submitted exam.
 *
 * WHY (2026-12-11): a teacher can reject a submission from the exam card's
 * green dot. The submission is deleted so the exam comes back to the student
 * as a new exam, taken again from scratch — and the student must see WHY.
 * The reason can't live on the exam record: every student in the class reads
 * that record, so they would all see each other's reasons. One row per
 * rejection here, readable by that student and their school's staff only.
 *
 * The row also keeps the rejected attempt (score, answers, flags), so a
 * rejection is never a silent loss of a student's work: the school can see
 * what was thrown away and by whom.
 *
 * Rows are written ONLY by the server (pb_hooks/result_reject.pb.js), which
 * checks the caller is the exam's teacher or an admin of its school. No
 * create/update/delete rule, so nobody can forge or erase one from a browser.
 */

const SUPER = '@request.auth.role = "super_admin"';
const STAFF_HERE = '((@request.auth.role = "teacher" || @request.auth.role = "admin") && school_version = @request.auth.school_version)';
const READ = '@request.auth.id != "" && (student_id = @request.auth.id || ' + SUPER + ' || ' + STAFF_HERE + ')';

function text(id, name, max) {
    return {
        "system": false, "id": id, "name": name, "type": "text", "required": false,
        "presentable": false, "unique": false,
        "options": { "min": null, "max": max || null, "pattern": "" }
    };
}
function number(id, name) {
    return {
        "system": false, "id": id, "name": name, "type": "number", "required": false,
        "presentable": false, "unique": false, "options": { "min": null, "max": null, "noDecimal": false }
    };
}
function json(id, name, max) {
    return {
        "system": false, "id": id, "name": name, "type": "json", "required": false,
        "presentable": false, "unique": false, "options": { "maxSize": max }
    };
}

migrate((db) => {
    const dao = new Dao(db);
    const collection = new Collection({
        "id": "resultreject001",
        "created": "2026-12-11 00:00:00.000Z",
        "updated": "2026-12-11 00:00:00.000Z",
        "name": "result_rejections",
        "type": "base",
        "system": false,
        "schema": [
            // Plain ids, not relations: the rejection must outlive the result
            // (deleted on purpose) and survive the exam being deleted later.
            text("rrj_student0", "student_id", 40),
            text("rrj_studnm00", "student_name", 160),
            text("rrj_exam0000", "exam_id", 40),
            text("rrj_examtit0", "exam_title", 300),
            text("rrj_reason00", "reason", 500),
            text("rrj_by000000", "rejected_by", 40),
            text("rrj_bynm0000", "rejected_by_name", 160),
            number("rrj_score000", "previous_score"),
            number("rrj_total000", "previous_total"),
            text("rrj_subat000", "previous_submitted_at", 40),
            json("rrj_snap0000", "previous_attempt", 2000000),
            text("rrj_schver00", "school_version", null)
        ],
        "indexes": [
            "CREATE INDEX `idx_rrj_student` ON `result_rejections` (`student_id`)",
            "CREATE INDEX `idx_rrj_exam` ON `result_rejections` (`exam_id`)"
        ],
        "listRule": READ,
        "viewRule": READ,
        "createRule": null,
        "updateRule": null,
        "deleteRule": null,
        "options": {}
    });
    return dao.saveCollection(collection);
}, (db) => {
    const dao = new Dao(db);
    return dao.deleteCollection(dao.findCollectionByNameOrId("resultreject001"));
});
