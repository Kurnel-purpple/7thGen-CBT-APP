/// <reference path="../pb_data/types.d.ts" />

/**
 * Former students (profiles.enrollment_status = "non_student") keep their login
 * so they can look back at their own results — a graduate checking an old score,
 * say — and NOTHING else: no available exams, no feed, no attendance, homework,
 * fees or messages.
 *
 * The app hides those pages, but hiding is not enforcement — a former student
 * with the network tab open could still list exams or post to the feed. This is
 * the enforcement.
 *
 *   exams    list: refused. view: allowed only for an exam the student has a
 *            result for, because the result review page loads it for the
 *            question text.
 *   results  untouched. An attempt queued offline while the student was still
 *            enrolled must still be able to sync, or it is lost.
 *   others   list/view and create refused.
 *
 * Only callers whose role is "student" pay for the profile lookup; staff
 * requests return immediately.
 *
 * KNOWN LIMIT: realtime subscriptions are authorised by collection rules, which
 * cannot see profiles. A former student who hand-crafts a subscription could
 * still receive exam change events. The app never subscribes for them.
 *
 * DO NOT FACTOR THE REPEATED CHECK INTO A TOP-LEVEL FUNCTION — PocketBase's JSVM
 * runs each handler in isolation (see feed_guard.pb.js).
 */

// ---------------------------------------------------------------------------
// exams — LIST: refused
// ---------------------------------------------------------------------------
onRecordsListRequest((e) => {
    const caller = $apis.requestInfo(e.httpContext).authRecord;
    if (!caller || caller.getString("role") !== "student") return;

    let status = "";
    try {
        const rows = $app.dao().findRecordsByFilter("profiles", "user = {:uid}", "", 1, 0, { uid: caller.getId() });
        if (rows.length > 0) status = rows[0].getString("enrollment_status");
    } catch (err) { /* no profile: treat as enrolled */ }
    if (status !== "non_student") return;

    throw new ForbiddenError("This account is no longer enrolled, so exams are not available. Your past results are still in Results.");
}, "exams");

// ---------------------------------------------------------------------------
// exams — VIEW: only an exam the student already has a result for
// ---------------------------------------------------------------------------
onRecordViewRequest((e) => {
    const caller = $apis.requestInfo(e.httpContext).authRecord;
    if (!caller || caller.getString("role") !== "student") return;

    let status = "";
    try {
        const rows = $app.dao().findRecordsByFilter("profiles", "user = {:uid}", "", 1, 0, { uid: caller.getId() });
        if (rows.length > 0) status = rows[0].getString("enrollment_status");
    } catch (err) { /* no profile: treat as enrolled */ }
    if (status !== "non_student") return;

    let taken = [];
    try {
        taken = $app.dao().findRecordsByFilter(
            "results", "exam_id = {:ex} && student_id = {:st}", "", 1, 0,
            { ex: e.record.getId(), st: caller.getId() }
        );
    } catch (err) { taken = []; }
    if (taken.length > 0) return;

    throw new ForbiddenError("This account is no longer enrolled, so exams are not available.");
}, "exams");

// ---------------------------------------------------------------------------
// Everything else a student can read — LIST and VIEW refused
// ---------------------------------------------------------------------------
onRecordsListRequest((e) => {
    const caller = $apis.requestInfo(e.httpContext).authRecord;
    if (!caller || caller.getString("role") !== "student") return;

    let status = "";
    try {
        const rows = $app.dao().findRecordsByFilter("profiles", "user = {:uid}", "", 1, 0, { uid: caller.getId() });
        if (rows.length > 0) status = rows[0].getString("enrollment_status");
    } catch (err) { /* no profile: treat as enrolled */ }
    if (status !== "non_student") return;

    throw new ForbiddenError("This account is no longer enrolled. Only your past results are available.");
}, "feed_posts", "feed_interactions", "attendance", "attendance_sheets", "attendance_marks",
   "subject_registrations", "homework_assignments", "homework_submissions", "messages", "fee_payments");

onRecordViewRequest((e) => {
    const caller = $apis.requestInfo(e.httpContext).authRecord;
    if (!caller || caller.getString("role") !== "student") return;

    let status = "";
    try {
        const rows = $app.dao().findRecordsByFilter("profiles", "user = {:uid}", "", 1, 0, { uid: caller.getId() });
        if (rows.length > 0) status = rows[0].getString("enrollment_status");
    } catch (err) { /* no profile: treat as enrolled */ }
    if (status !== "non_student") return;

    throw new ForbiddenError("This account is no longer enrolled. Only your past results are available.");
}, "feed_posts", "feed_interactions", "attendance", "attendance_sheets", "attendance_marks",
   "subject_registrations", "homework_assignments", "homework_submissions", "messages", "fee_payments");

// ---------------------------------------------------------------------------
// Writes a former student could otherwise still make — CREATE refused
// ---------------------------------------------------------------------------
onRecordBeforeCreateRequest((e) => {
    const caller = $apis.requestInfo(e.httpContext).authRecord;
    if (!caller || caller.getString("role") !== "student") return;

    let status = "";
    try {
        const rows = $app.dao().findRecordsByFilter("profiles", "user = {:uid}", "", 1, 0, { uid: caller.getId() });
        if (rows.length > 0) status = rows[0].getString("enrollment_status");
    } catch (err) { /* no profile: treat as enrolled */ }
    if (status !== "non_student") return;

    throw new ForbiddenError("This account is no longer enrolled. Only your past results are available.");
}, "feed_posts", "feed_interactions", "feed_reports", "subject_registrations",
   "homework_submissions", "messages", "fee_payments");
