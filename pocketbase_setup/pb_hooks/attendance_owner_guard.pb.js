/// <reference path="../pb_data/types.d.ts" />

/**
 * Attendance sheets belong to the teacher who created them.
 *
 * The app only ever shows a teacher their own sheets (Sheets, Mark, Register and
 * History all filter by teacher_id), but that is a UI filter, not enforcement. The
 * collection rules from 1791500700 scope sheets and marks to the SCHOOL, so any
 * teacher in the same school could still edit or delete a colleague's sheet, or
 * rewrite its marks, by calling the API directly. This closes that.
 *
 *   - a teacher may change, delete, and write marks on ONLY their own sheets
 *   - a teacher's new sheet is always owned by them, whatever teacher_id was sent
 *   - ownership (teacher_id) cannot be handed to someone else by a teacher
 *   - admin and super_admin keep full access to every sheet in the school, so the
 *     school can oversee attendance and take over a departed teacher's sheets
 *
 * READS ARE DELIBERATELY UNTOUCHED. Students read their own marks, and a form
 * register reads the subject sheets of its class to draw its progress rings.
 *
 * Why a hook and not a collection rule: a mark only stores sheet_id as text, so a
 * rule cannot reach the sheet's owner. Requests with no auth record (PocketBase
 * dashboard superusers) are left alone, as everywhere else in pb_hooks.
 *
 * DO NOT FACTOR THE REPEATED CHECKS INTO TOP-LEVEL FUNCTIONS — PocketBase's JSVM
 * runs each handler in isolation and cannot see this file's outer scope. See the
 * note in feed_guard.pb.js.
 */

// ---------------------------------------------------------------------------
// attendance_sheets — CREATE: the creator owns the sheet
// ---------------------------------------------------------------------------
onRecordBeforeCreateRequest((e) => {
    const caller = $apis.requestInfo(e.httpContext).authRecord;
    if (!caller) return;

    const role = (caller.getString("role") || "").trim();
    if (role === "admin" || role === "super_admin") {
        // An admin may create a sheet on a teacher's behalf; default to themself.
        if (!(e.record.getString("teacher_id") || "").trim()) {
            e.record.set("teacher_id", caller.getId());
        }
        return;
    }
    e.record.set("teacher_id", caller.getId());
}, "attendance_sheets");

// ---------------------------------------------------------------------------
// attendance_sheets — UPDATE: owner or admin; owner cannot be changed by a teacher
// ---------------------------------------------------------------------------
onRecordBeforeUpdateRequest((e) => {
    const caller = $apis.requestInfo(e.httpContext).authRecord;
    if (!caller) return;

    const role = (caller.getString("role") || "").trim();
    if (role === "admin" || role === "super_admin") return;

    const original = e.record.originalCopy();
    if ((original.getString("teacher_id") || "").trim() !== caller.getId()) {
        throw new ForbiddenError("You can only edit attendance sheets you created.");
    }
    e.record.set("teacher_id", original.getString("teacher_id"));
}, "attendance_sheets");

// ---------------------------------------------------------------------------
// attendance_sheets — DELETE: owner or admin
// ---------------------------------------------------------------------------
onRecordBeforeDeleteRequest((e) => {
    const caller = $apis.requestInfo(e.httpContext).authRecord;
    if (!caller) return;

    const role = (caller.getString("role") || "").trim();
    if (role === "admin" || role === "super_admin") return;

    if ((e.record.getString("teacher_id") || "").trim() !== caller.getId()) {
        throw new ForbiddenError("You can only delete attendance sheets you created.");
    }
}, "attendance_sheets");

// ---------------------------------------------------------------------------
// attendance_marks — CREATE: only on a sheet the caller owns
// ---------------------------------------------------------------------------
onRecordBeforeCreateRequest((e) => {
    const caller = $apis.requestInfo(e.httpContext).authRecord;
    if (!caller) return;

    const role = (caller.getString("role") || "").trim();
    if (role === "admin" || role === "super_admin") return;

    const sheetId = (e.record.getString("sheet_id") || "").trim();
    if (!sheetId) throw new BadRequestError("Missing attendance sheet.");

    let sheet = null;
    try {
        sheet = $app.dao().findRecordById("attendance_sheets", sheetId);
    } catch (err) {
        throw new BadRequestError("That attendance sheet no longer exists.");
    }
    if ((sheet.getString("teacher_id") || "").trim() !== caller.getId()) {
        throw new ForbiddenError("You can only mark attendance on sheets you created.");
    }
}, "attendance_marks");

// ---------------------------------------------------------------------------
// attendance_marks — UPDATE: caller must own the sheet before AND after
// ---------------------------------------------------------------------------
onRecordBeforeUpdateRequest((e) => {
    const caller = $apis.requestInfo(e.httpContext).authRecord;
    if (!caller) return;

    const role = (caller.getString("role") || "").trim();
    if (role === "admin" || role === "super_admin") return;

    // Checking both stops a mark being moved off a colleague's sheet onto one's
    // own, or the reverse.
    const ids = [
        (e.record.originalCopy().getString("sheet_id") || "").trim(),
        (e.record.getString("sheet_id") || "").trim()
    ];
    for (let i = 0; i < ids.length; i++) {
        if (!ids[i]) throw new BadRequestError("Missing attendance sheet.");
        let sheet = null;
        try {
            sheet = $app.dao().findRecordById("attendance_sheets", ids[i]);
        } catch (err) {
            throw new BadRequestError("That attendance sheet no longer exists.");
        }
        if ((sheet.getString("teacher_id") || "").trim() !== caller.getId()) {
            throw new ForbiddenError("You can only change attendance on sheets you created.");
        }
    }
}, "attendance_marks");

// ---------------------------------------------------------------------------
// attendance_marks — DELETE: caller must own the sheet
// ---------------------------------------------------------------------------
onRecordBeforeDeleteRequest((e) => {
    const caller = $apis.requestInfo(e.httpContext).authRecord;
    if (!caller) return;

    const role = (caller.getString("role") || "").trim();
    if (role === "admin" || role === "super_admin") return;

    const sheetId = (e.record.getString("sheet_id") || "").trim();
    let sheet = null;
    try {
        sheet = $app.dao().findRecordById("attendance_sheets", sheetId);
    } catch (err) {
        // The sheet is gone. Deleting a sheet removes its marks straight after
        // (deleteAttendanceSheet), so its owner must be able to clear these
        // leftovers; they are no longer anyone's record.
        return;
    }
    if ((sheet.getString("teacher_id") || "").trim() !== caller.getId()) {
        throw new ForbiddenError("You can only clear attendance on sheets you created.");
    }
}, "attendance_marks");
