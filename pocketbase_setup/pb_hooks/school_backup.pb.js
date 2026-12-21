/// <reference path="../pb_data/types.d.ts" />

/**
 * One school's data for "Back up data": the Master Admin page (any school) and
 * a school admin's Settings (their own school only).
 *
 *   POST /api/cbt/admin/backup  { action, ... }
 *
 *   check { school }                           -> { school, name, counts, in_exam }
 *   start { school, password }                 -> { ticket, name, counts }
 *   rows  { ticket, table, after, pictures }   -> { items, next }
 *
 * "school" is only read for the master admin. A school admin always gets the
 * school on their own account, whatever the request says.
 *
 * Reads only. The browser asks for small pages one after another and builds the
 * spreadsheets itself, so a backup never loads a whole school into memory here.
 *
 * Safeguards:
 *   - super_admin, or admin for their own school, read from the caller's own
 *     account here (profiles first, as everywhere else).
 *   - the password is asked again for every backup. 5 wrong tries lock it for
 *     15 minutes. The ticket it buys is tied to that account and that one
 *     school, and runs out after 3 hours.
 *   - only the tables listed below. Never included: passwords and sign-in keys,
 *     exam start / hall codes, sign-up codes, and private messages (nobody but
 *     the two people in a conversation can read those in the app either).
 *
 * Old rows can have a blank school_version. Those are placed by the exam or the
 * person they belong to, so they are not silently left out.
 *
 * NOTE: v0.21 runs each handler in an isolated runtime, so helpers live inside.
 */
routerAdd("POST", "/api/cbt/admin/backup", (c) => {
    const MAX_WRONG = 5;
    const LOCK_MS = 15 * 60 * 1000;
    const TICKET_MS = 3 * 60 * 60 * 1000;
    const EXAM_PAGE_BYTES = 2 * 1024 * 1024;

    // table -> rows per page, and the column naming the row's owner (used when
    // the row itself has no school).
    const TABLES = {
        users: { page: 200, owner: "id" },
        profiles: { page: 200, owner: "user" },
        exams: { page: 10, owner: "created_by" },
        results: { page: 100, owner: "student_id", exam: "exam_id" },
        result_rejections: { page: 100, owner: "student_id", exam: "exam_id" },
        score_sheets: { page: 50 },
        class_roster: { page: 200 },
        report_cards: { page: 100, owner: "student_id" },
        attendance: { page: 500, owner: "student_id" },
        student_records: { page: 100, owner: "user" },
        student_term_history: { page: 200 },
        fee_payments: { page: 200, owner: "student" },
        homework_assignments: { page: 100, owner: "created_by" },
        homework_submissions: { page: 100, owner: "student_id" },
        admission_sessions: { page: 100, owner: "created_by" },
        admission_candidates: { page: 200 },
        feed_posts: { page: 100, owner: "author" },
        app_settings: { page: 50 }
    };

    const info = $apis.requestInfo(c);
    const me = info.authRecord;
    if (!me) throw new UnauthorizedError("Sign in first.");
    const role = me.getString("role");
    if (role !== "super_admin" && role !== "admin") {
        throw new ForbiddenError("Only a school admin can back up the school's data.");
    }

    const d = info.data || {};
    const action = String(d.action || "");
    const store = $app.store();
    const dao = $app.dao();
    const ticketKey = "school_backup_ticket_" + me.getId();

    // A school admin's school, from their own account. Read on every call, so
    // someone moved to another school or no longer an admin stops at once.
    let ownSchool = "";
    if (role === "admin") {
        try {
            const rows = dao.findRecordsByFilter("profiles", "user = {:uid}", "", 1, 0, { uid: me.getId() });
            if (rows.length) ownSchool = (rows[0].getString("school_version") || "").trim();
        } catch (e) { /* no profile row */ }
        if (!ownSchool) ownSchool = (me.getString("school_version") || "").trim();
        if (!ownSchool) throw new ForbiddenError("Your account is not linked to a school.");
    }

    // SQL for "the school this row belongs to". Returns "" if the table is not
    // on this server.
    function schoolOf(table) {
        let fields;
        try {
            fields = dao.findCollectionByNameOrId(table).schema;
        } catch (e) {
            return "";
        }
        const person = (col) => "(SELECT COALESCE(NULLIF(p.school_version,''), NULLIF(u.school_version,'')) " +
            "FROM users u LEFT JOIN profiles p ON p.user = u.id WHERE u.id = " + col + " LIMIT 1)";
        const parts = [];
        const cfg = TABLES[table];
        // profiles is the trusted record of a person's school; users can be stale.
        if (table === "users") return "COALESCE(" + person("t.id") + ", '')";
        if (fields.getFieldByName("school_version")) parts.push("NULLIF(t.school_version,'')");
        if (cfg.exam) parts.push("(SELECT NULLIF(e.school_version,'') FROM exams e WHERE e.id = t." + cfg.exam + ")");
        if (cfg.owner) parts.push(person("t." + cfg.owner));
        parts.push("''");
        return "COALESCE(" + parts.join(", ") + ")";
    }

    function extra(table) {
        // Seeds and codes that open exams or accounts.
        return table === "app_settings"
            ? " AND t.key NOT LIKE '%code%' AND t.key NOT LIKE 'hall_check%'" : "";
    }

    function count(table, school) {
        const expr = schoolOf(table);
        if (!expr) return 0;
        const row = new DynamicModel({ n: 0 });
        dao.db().newQuery("SELECT COUNT(*) AS n FROM " + table + " t WHERE " + expr + " = {:s}" + extra(table))
            .bind({ s: school }).one(row);
        return row.n;
    }

    function findSchool() {
        const school = role === "admin" ? ownSchool : String(d.school || "").trim();
        if (!school) throw new BadRequestError("Choose a school.");
        try {
            const t = dao.findFirstRecordByFilter("tenants", "school_version = {:s}", { s: school });
            return { school: school, name: t.getString("name") || school };
        } catch (e) {
            // Some schools predate the tenants list; their own admin may still back up.
            if (role === "admin") return { school: school, name: school };
            throw new BadRequestError("That school was not found.");
        }
    }

    if (action === "check") {
        const s = findSchool();
        const counts = {};
        ["users", "exams", "results"].forEach((t) => { counts[t] = count(t, s.school); });
        // The server is shared, so the master admin sees every school's exams.
        // A school admin sees only their own school's.
        let inExam = 0;
        try {
            const since = new Date(Date.now() - 15 * 60 * 1000).toISOString().replace("T", " ");
            inExam = dao.findRecordsByFilter(
                "results",
                "updated >= {:since} && flags._status = 'in-progress'" + (role === "admin" ? " && exam_id.school_version = {:s}" : ""),
                "", 500, 0, { since: since, s: s.school }
            ).length;
        } catch (e) { /* a missing count must not block a backup */ }
        return c.json(200, { school: s.school, name: s.name, counts: counts, in_exam: inExam });
    }

    if (action === "start") {
        const s = findSchool();

        const tryKey = "school_backup_tries_" + me.getId();
        let tries = { n: 0, at: 0 };
        try { tries = JSON.parse(store.get(tryKey) || "") || tries; } catch (e) { /* first try */ }
        if (Date.now() - tries.at > LOCK_MS) tries = { n: 0, at: 0 };
        if (tries.n >= MAX_WRONG) {
            throw new ApiError(429, "Too many wrong passwords. Try again in 15 minutes.");
        }
        if (!me.validatePassword(String(d.password || ""))) {
            store.set(tryKey, JSON.stringify({ n: tries.n + 1, at: Date.now() }));
            throw new BadRequestError("That password is not correct.");
        }
        store.remove(tryKey);

        const counts = {};
        Object.keys(TABLES).forEach((t) => { counts[t] = count(t, s.school); });

        const ticket = $security.randomString(40);
        store.set(ticketKey, JSON.stringify({ ticket: ticket, school: s.school, until: Date.now() + TICKET_MS }));
        $app.logger().info("School backup started", "by", me.getId(), "role", role, "school", s.school);
        return c.json(200, { ticket: ticket, school: s.school, name: s.name, counts: counts });
    }

    if (action !== "rows") throw new BadRequestError("Unknown action.");

    let held = {};
    try { held = JSON.parse(store.get(ticketKey) || "") || {}; } catch (e) { /* none */ }
    if (!held.ticket || held.ticket !== String(d.ticket || "") || held.until < Date.now() ||
        (role === "admin" && held.school !== ownSchool)) {
        throw new ForbiddenError("This backup has expired. Start it again.");
    }

    const table = String(d.table || "");
    if (!Object.prototype.hasOwnProperty.call(TABLES, table)) throw new BadRequestError("Unknown table.");
    const expr = schoolOf(table);
    if (!expr) return c.json(200, { items: [], next: "" });

    const isExams = table === "exams";
    const limit = TABLES[table].page;
    const rows = arrayOf(new DynamicModel({ id: "", size: 0 }));
    dao.db().newQuery(
        "SELECT t.id, " + (isExams ? "LENGTH(t.questions)" : "0") + " AS size FROM " + table + " t " +
        "WHERE t.id > {:after} AND " + expr + " = {:s}" + extra(table) + " ORDER BY t.id LIMIT " + limit
    ).bind({ after: String(d.after || ""), s: held.school }).all(rows);

    // Exams carry their pictures inside them and can be several MB each.
    const ids = [];
    let bytes = 0;
    for (let i = 0; i < rows.length; i++) {
        if (ids.length && bytes + rows[i].size > EXAM_PAGE_BYTES) break;
        ids.push(rows[i].id);
        bytes += rows[i].size;
    }

    // Blanks every embedded picture but leaves its "data:" marker, so the
    // spreadsheet can still say a picture was there.
    function withoutPictures(text) {
        const out = [];
        let from = 0;
        for (;;) {
            const at = text.indexOf('"data:', from);
            if (at === -1) break;
            let end = text.indexOf('"', at + 6);
            if (end === -1) break;
            if (text.charAt(end - 1) === "\\") end--;
            out.push(text.slice(from, at + 6));
            from = end;
        }
        out.push(text.slice(from));
        return out.join("");
    }

    const items = [];
    if (ids.length) {
        dao.findRecordsByIds(table, ids).forEach((r) => {
            if (table === "users") r.ignoreEmailVisibility(true);
            const row = r.publicExport();
            if (isExams) {
                const text = r.getString("questions");
                row["questions"] = d.pictures === true ? text : withoutPictures(text);
            }
            items.push(row);
        });
    }

    const more = ids.length < rows.length || rows.length === limit;
    return c.json(200, { items: items, next: more ? ids[ids.length - 1] : "" });
});
