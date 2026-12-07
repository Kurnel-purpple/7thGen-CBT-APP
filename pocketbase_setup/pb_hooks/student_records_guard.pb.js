/// <reference path="../pb_data/types.d.ts" />

/**
 * Server-side guard for student_records and student_term_history.
 *
 * The collection rules (1792800000_created_student_records.js) decide WHO may
 * touch these rows: admins of the same school, and super admins. This hook
 * decides WHAT gets written, which rules cannot express:
 *
 *   student_records CREATE  - school_version and created_by come from the
 *                             caller, never the request body.
 *   student_records UPDATE  - school_version, created_by and created_by_name
 *                             are frozen to the stored row.
 *   both, `user` link       - the linked account must be a student of the
 *                             same school. Without this an admin could attach
 *                             another school's student account and read that
 *                             child's report cards through the student file.
 *   student_term_history    - school_version is copied from the parent record,
 *                             and the parent must belong to the caller's school.
 *
 * DO NOT FACTOR THE LOOKUPS OUT INTO SHARED TOP-LEVEL FUNCTIONS: PocketBase's
 * JSVM runs each handler in an isolated context and cannot see this file's
 * outer scope (see fees_guard.pb.js). The repetition is deliberate.
 */

// ---------------------------------------------------------------------------
// student_records CREATE
// ---------------------------------------------------------------------------
onRecordBeforeCreateRequest((e) => {
    const info = $apis.requestInfo(e.httpContext);
    const caller = info.authRecord;
    if (!caller) return; // the collection rule refuses anonymous creates

    const role = (caller.getString("role") || "").trim();
    if (role !== "admin" && role !== "super_admin") {
        throw new ForbiddenError("Only a school admin can add student records.");
    }

    // profiles is authoritative for school_version; users may be blank.
    let sv = "";
    let name = "";
    try {
        const rows = $app.dao().findRecordsByFilter("profiles", "user = {:uid}", "", 1, 0, { uid: caller.getId() });
        if (rows.length > 0) {
            sv = (rows[0].getString("school_version") || "").trim();
            name = (rows[0].getString("full_name") || "").trim();
        }
    } catch (err) { /* no profile row */ }
    if (!sv) sv = (caller.getString("school_version") || "").trim();
    if (role === "super_admin" && !sv) sv = (e.record.getString("school_version") || "").trim();
    if (!name) name = (caller.getString("full_name") || caller.getString("name") || caller.getString("username") || "Admin").trim();

    if (!sv) {
        throw new BadRequestError("Your account has no school assigned, so this record would be invisible. Set your School ID first.");
    }

    e.record.set("school_version", sv);
    e.record.set("created_by", caller.getId());
    e.record.set("created_by_name", name);
    if (!e.record.getString("status")) e.record.set("status", "active");

    const linked = (e.record.getString("user") || "").trim();
    if (linked) {
        let ok = false;
        try {
            const rows = $app.dao().findRecordsByFilter("profiles", "user = {:uid}", "", 1, 0, { uid: linked });
            if (rows.length > 0) {
                ok = (rows[0].getString("school_version") || "").trim() === sv
                    && (rows[0].getString("role") || "student") === "student";
            }
        } catch (err) { ok = false; }
        if (!ok) throw new BadRequestError("That student account is not in your school.");
        const dupes = $app.dao().findRecordsByFilter("student_records", "user = {:uid} && school_version = {:sv}", "", 1, 0, { uid: linked, sv: sv });
        if (dupes.length > 0) throw new BadRequestError("That student account is already linked to another record.");
    }
}, "student_records");

// ---------------------------------------------------------------------------
// student_records UPDATE
// ---------------------------------------------------------------------------
onRecordBeforeUpdateRequest((e) => {
    const info = $apis.requestInfo(e.httpContext);
    const caller = info.authRecord;
    if (!caller) return;

    const role = (caller.getString("role") || "").trim();
    if (role !== "admin" && role !== "super_admin") {
        throw new ForbiddenError("Only a school admin can edit student records.");
    }

    const original = e.record.originalCopy();
    const frozen = ["school_version", "created_by", "created_by_name"];
    for (let i = 0; i < frozen.length; i++) {
        e.record.set(frozen[i], original.get(frozen[i]));
    }
    const sv = (original.getString("school_version") || "").trim();

    const linked = (e.record.getString("user") || "").trim();
    const before = (original.getString("user") || "").trim();
    if (linked && linked !== before) {
        let ok = false;
        try {
            const rows = $app.dao().findRecordsByFilter("profiles", "user = {:uid}", "", 1, 0, { uid: linked });
            if (rows.length > 0) {
                ok = (rows[0].getString("school_version") || "").trim() === sv
                    && (rows[0].getString("role") || "student") === "student";
            }
        } catch (err) { ok = false; }
        if (!ok) throw new BadRequestError("That student account is not in your school.");
        const dupes = $app.dao().findRecordsByFilter(
            "student_records", "user = {:uid} && school_version = {:sv} && id != {:id}", "", 1, 0,
            { uid: linked, sv: sv, id: e.record.getId() }
        );
        if (dupes.length > 0) throw new BadRequestError("That student account is already linked to another record.");
    }
}, "student_records");

// ---------------------------------------------------------------------------
// student_term_history CREATE / UPDATE - school comes from the parent record
// ---------------------------------------------------------------------------
onRecordBeforeCreateRequest((e) => {
    const info = $apis.requestInfo(e.httpContext);
    const caller = info.authRecord;
    if (!caller) return;
    const role = (caller.getString("role") || "").trim();
    if (role !== "admin" && role !== "super_admin") {
        throw new ForbiddenError("Only a school admin can add past results.");
    }

    let parent = null;
    try { parent = $app.dao().findRecordById("student_records", e.record.getString("record")); } catch (err) { parent = null; }
    if (!parent) throw new BadRequestError("Student record not found.");
    const sv = (parent.getString("school_version") || "").trim();

    if (role !== "super_admin") {
        let mine = "";
        try {
            const rows = $app.dao().findRecordsByFilter("profiles", "user = {:uid}", "", 1, 0, { uid: caller.getId() });
            if (rows.length > 0) mine = (rows[0].getString("school_version") || "").trim();
        } catch (err) { /* no profile row */ }
        if (!mine) mine = (caller.getString("school_version") || "").trim();
        if (!mine || mine !== sv) throw new ForbiddenError("That student is not in your school.");
    }

    e.record.set("school_version", sv);
    e.record.set("entered_by", caller.getId());
}, "student_term_history");

onRecordBeforeUpdateRequest((e) => {
    const original = e.record.originalCopy();
    // A past term belongs to one student and one school for good.
    e.record.set("record", original.get("record"));
    e.record.set("school_version", original.get("school_version"));
    e.record.set("entered_by", original.get("entered_by"));
}, "student_term_history");
