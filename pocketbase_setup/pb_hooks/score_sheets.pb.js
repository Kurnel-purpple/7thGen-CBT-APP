/// <reference path="../pb_data/types.d.ts" />

/**
 * Record Scores — every write to score_sheets and class_roster.
 * Tables and field meanings: pb_migrations/1793000000_created_score_sheets.js.
 *
 *   POST /api/cbt/scores  { action, ... }
 *
 *   unlock        { code }                          -> { classes: [..] }
 *   save          { classLevel, code, subject, term, session, formType, max,
 *                   changes: {key: entry|null}, removed: {key: bool} } -> { sheet }
 *   roster_add    { classLevel, code, names: [..] } -> { added, skipped }
 *   roster_rename { id, code, name }
 *   roster_delete { id, code }                      (teachers: only a name they added)
 *   roster_move   { id, classLevel }                admins only
 *   roster_link   { id, userId | "" }               admins only
 *
 * Who: teachers and admins, for their own school only. The school always comes
 * from the caller's account, never from the request. Teachers must also send the
 * class code the admin gave them (the same code that opens Report Cards), and it
 * is checked on EVERY write, so changing the code in Report Cards cuts access
 * off at once.
 *
 * `save` carries only the children that changed and merges them into the stored
 * sheet inside a transaction, so two teachers on one sheet cannot wipe out each
 * other's marks.
 *
 * One route with an action switch, because v0.21 runs each handler in an
 * isolated runtime: helpers have to live inside the handler.
 */
routerAdd("POST", "/api/cbt/scores", (c) => {
    const info = $apis.requestInfo(c);
    const me = info.authRecord;
    if (!me) throw new UnauthorizedError("Sign in first.");
    const role = me.getString("role");
    const isAdmin = role === "admin" || role === "super_admin";
    if (!isAdmin && role !== "teacher") throw new ForbiddenError("Only teachers and administrators can record scores.");

    const d = info.data || {};
    const action = String(d.action || "");
    const root = $app.dao();

    // profiles is authoritative for the school; the users row may be blank.
    let school = "", myName = "";
    try {
        const p = root.findRecordsByFilter("profiles", "user = {:u}", "", 1, 0, { u: me.getId() });
        if (p.length) {
            school = (p[0].getString("school_version") || "").trim();
            myName = (p[0].getString("full_name") || "").trim();
        }
    } catch (err) { /* no profile row */ }
    if (!school) school = (me.getString("school_version") || "").trim();
    if (!school) throw new BadRequestError("Your account has no school assigned.");
    if (!myName) myName = me.getString("full_name") || me.getString("username") || "Teacher";

    const clean = (v, n) => String(v === undefined || v === null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n);
    const parse = (rec, f) => {
        try {
            const v = JSON.parse(rec.getString(f) || "{}");
            return v && typeof v === "object" && !Array.isArray(v) ? v : {};
        } catch (err) { return {}; }
    };

    // ---- class codes --------------------------------------------------
    const codes = () => {
        try {
            const rows = root.findRecordsByFilter("app_settings",
                "key = 'report_card_access_codes' && school_version = {:sv}", "-updated", 1, 0, { sv: school });
            return rows.length ? parse(rows[0], "value") : {};
        } catch (err) { return {}; }
    };
    // Guessing brake: 10 wrong codes per teacher in 5 minutes.
    const bucket = "scorecode:" + me.getId() + ":" + Math.floor(Date.now() / 300000);
    const store = $app.store();
    const brake = () => {
        if (Number(store.get(bucket) || 0) >= 10) throw new BadRequestError("Too many wrong codes. Wait 5 minutes and try again.");
    };
    const wrong = () => { store.set(bucket, Number(store.get(bucket) || 0) + 1); };
    const needClass = (classLevel) => {
        if (!classLevel) throw new BadRequestError("Choose a class.");
        if (isAdmin) return;
        brake();
        const real = String(codes()[classLevel] || "");
        if (!real || real !== clean(d.code, 20)) {
            wrong();
            throw new ForbiddenError("The code for " + classLevel + " is not right any more. Ask your school admin for the current one.");
        }
    };

    if (action === "unlock") {
        brake();
        const typed = clean(d.code, 20);
        const all = codes();
        const classes = Object.keys(all).filter((k) => typed && String(all[k]) === typed);
        if (!classes.length) {
            wrong();
            throw new BadRequestError("That code does not match any class. Check it with your school admin.");
        }
        return c.json(200, { classes: classes });
    }

    // ---- typed marks --------------------------------------------------
    if (action === "save") {
        const classLevel = clean(d.classLevel, 40);
        needClass(classLevel);
        const subject = clean(d.subject, 80);
        const term = clean(d.term, 20);
        const session = clean(d.session, 20);
        const formType = d.formType === "detailed" ? "detailed" : "simple";
        if (!subject) throw new BadRequestError("Choose a subject.");
        if (["1st Term", "2nd Term", "3rd Term"].indexOf(term) < 0) throw new BadRequestError("Choose a term.");
        const years = /^(\d{4})\/(\d{4})$/.exec(session);
        if (!years || Number(years[2]) !== Number(years[1]) + 1) throw new BadRequestError("Write the session like 2026/2027.");

        const FIELDS = ["ca", "exam", "ca1", "ca2", "obj", "theory"];
        const max = {};
        FIELDS.forEach((f) => {
            const n = Number((d.max || {})[f]);
            if (!isFinite(n) || n < 0 || n > 1000) throw new BadRequestError("Each 'out of' number must be between 0 and 1000.");
            max[f] = Math.round(n * 10) / 10;
        });

        const changes = d.changes && typeof d.changes === "object" ? d.changes : {};
        const removed = d.removed && typeof d.removed === "object" ? d.removed : {};
        const keys = Object.keys(changes);
        if (keys.length > 500 || Object.keys(removed).length > 500) throw new BadRequestError("Too many students in one save.");
        const goodKey = (k) => /^[a-z0-9]{15}$/i.test(k);

        // Every child must belong to this school.
        keys.concat(Object.keys(removed)).forEach((k) => {
            if (!goodKey(k)) throw new BadRequestError("A student in this list could not be recognised. Reload the page.");
            let ok = false;
            try { ok = root.findRecordById("class_roster", k).getString("school_version") === school; } catch (err) { /* not a roster name */ }
            if (!ok) {
                try {
                    ok = root.findRecordsByFilter("profiles", "user = {:u} && school_version = {:sv}", "", 1, 0, { u: k, sv: school }).length > 0;
                } catch (err) { ok = false; }
            }
            if (!ok) throw new BadRequestError("A student in this list is not in your school. Reload the page.");
        });

        const out = {};
        $app.dao().runInTransaction((tx) => {
            let rec = null;
            const found = tx.findRecordsByFilter("score_sheets",
                "school_version = {:sv} && class_level = {:c} && term = {:t} && session = {:s} && subject = {:sub}",
                "", 1, 0, { sv: school, c: classLevel, t: term, s: session, sub: subject });
            if (found.length) rec = found[0];
            else {
                rec = new Record(tx.findCollectionByNameOrId("score_sheets"));
                rec.set("school_version", school);
                rec.set("class_level", classLevel);
                rec.set("term", term);
                rec.set("session", session);
                rec.set("subject", subject);
            }
            const entries = found.length ? parse(rec, "entries") : {};
            const gone = found.length ? parse(rec, "removed") : {};

            keys.forEach((k) => {
                const e = changes[k];
                const row = {};
                if (e && typeof e === "object") {
                    FIELDS.forEach((f) => {
                        const v = e[f];
                        if (v === null || v === undefined || v === "") return;
                        const n = Number(v);
                        if (!isFinite(n) || n < 0) throw new BadRequestError("Scores must be numbers, 0 or more.");
                        row[f] = Math.round(n * 10) / 10;
                    });
                }
                if (Object.keys(row).length) entries[k] = row;
                else delete entries[k];
            });
            Object.keys(removed).forEach((k) => {
                if (removed[k]) gone[k] = true;
                else delete gone[k];
            });

            // The form in use must fit its own "out of" numbers, including marks
            // saved earlier when someone has since lowered one of them.
            const used = formType === "detailed" ? ["ca1", "ca2", "obj", "theory"] : ["ca", "exam"];
            const label = { ca: "CA", exam: "Exam", ca1: "1st CA", ca2: "2nd CA", obj: "Objective", theory: "Theory" };
            Object.keys(entries).forEach((k) => {
                if (gone[k]) return;
                used.forEach((f) => {
                    if (entries[k][f] !== undefined && entries[k][f] > max[f]) {
                        throw new BadRequestError("A " + label[f] + " score of " + entries[k][f] + " is more than the " + max[f] + " it is marked out of.");
                    }
                });
            });

            rec.set("form_type", formType);
            rec.set("max", max);
            rec.set("entries", entries);
            rec.set("removed", gone);
            rec.set("updated_by", me.getId());
            rec.set("updated_by_name", myName);
            tx.saveRecord(rec);
            out.sheet = {
                id: rec.getId(), class_level: classLevel, subject: subject, term: term, session: session,
                form_type: formType, max: max, entries: entries, removed: gone,
                updated: rec.getString("updated"), updated_by_name: myName
            };
        });
        return c.json(200, out);
    }

    // ---- children without accounts --------------------------------------
    const norm = (s) => String(s).toLowerCase().replace(/\s+/g, " ").trim();

    if (action === "roster_add") {
        const classLevel = clean(d.classLevel, 40);
        needClass(classLevel);
        const names = (Array.isArray(d.names) ? d.names : []).map((n) => clean(n, 120)).filter((n) => n.length >= 2);
        if (!names.length) throw new BadRequestError("Type at least one name.");
        if (names.length > 200) throw new BadRequestError("Add at most 200 names at a time.");
        const added = [], skipped = [];
        $app.dao().runInTransaction((tx) => {
            const col = tx.findCollectionByNameOrId("class_roster");
            const have = {};
            tx.findRecordsByFilter("class_roster", "school_version = {:sv} && class_level = {:c}", "", 1000, 0, { sv: school, c: classLevel })
                .forEach((r) => { have[norm(r.getString("full_name"))] = true; });
            tx.findRecordsByFilter("profiles", "school_version = {:sv} && class_level = {:c} && role = 'student'", "", 1000, 0, { sv: school, c: classLevel })
                .forEach((r) => { have[norm(r.getString("full_name"))] = true; });
            names.forEach((n) => {
                if (have[norm(n)]) { skipped.push(n); return; }
                have[norm(n)] = true;
                const r = new Record(col);
                r.set("school_version", school);
                r.set("class_level", classLevel);
                r.set("full_name", n);
                r.set("created_by", me.getId());
                tx.saveRecord(r);
                added.push({ id: r.getId(), full_name: n });
            });
        });
        return c.json(200, { added: added, skipped: skipped });
    }

    if (["roster_rename", "roster_delete", "roster_move", "roster_link"].indexOf(action) < 0) {
        throw new BadRequestError("Unknown action.");
    }

    let child = null;
    try { child = root.findRecordById("class_roster", clean(d.id, 15)); } catch (err) { child = null; }
    if (!child || child.getString("school_version") !== school) throw new NotFoundError("That student was not found.");
    const childId = child.getId();

    if (action === "roster_rename") {
        needClass(child.getString("class_level"));
        const name = clean(d.name, 120);
        if (name.length < 2) throw new BadRequestError("Type the student's name.");
        child.set("full_name", name);
        root.saveRecord(child);
        return c.json(200, { ok: true });
    }

    if (action === "roster_delete") {
        needClass(child.getString("class_level"));
        if (!isAdmin && child.getString("created_by") !== me.getId()) {
            throw new ForbiddenError("Only your school admin, or the teacher who added this name, can delete it.");
        }
        const key = child.getString("user") || childId;
        $app.dao().runInTransaction((tx) => {
            const sheets = tx.findRecordsByFilter("score_sheets", "school_version = {:sv} && entries ~ {:k}", "", 1000, 0, { sv: school, k: key });
            const others = sheets.filter((s) => s.getString("updated_by") !== me.getId() && parse(s, "entries")[key]);
            if (!isAdmin && others.length) {
                throw new ForbiddenError("Another teacher has recorded scores for this student. Ask your school admin to delete the name.");
            }
            // A linked child keeps the account, and the marks go with it.
            if (!child.getString("user")) {
                sheets.forEach((s) => {
                    const e = parse(s, "entries"), g = parse(s, "removed");
                    delete e[key]; delete g[key];
                    s.set("entries", e); s.set("removed", g);
                    tx.saveRecord(s);
                });
            }
            tx.deleteRecord(child);
        });
        return c.json(200, { ok: true });
    }

    if (!isAdmin) throw new ForbiddenError("Only your school admin can do this.");

    if (action === "roster_move") {
        const to = clean(d.classLevel, 40);
        if (!to) throw new BadRequestError("Choose the new class.");
        child.set("class_level", to);
        root.saveRecord(child);
        return c.json(200, { ok: true });
    }

    // roster_link: the account a parent signs in with to see this child's results.
    const userId = clean(d.userId, 15);
    let account = null;
    const from = child.getString("user") || childId;
    const to = userId || childId;
    if (userId) {
        let rows = [];
        try {
            rows = root.findRecordsByFilter("profiles", "user = {:u} && school_version = {:sv} && role = 'student'", "", 1, 0, { u: userId, sv: school });
        } catch (err) { rows = []; }
        if (!rows.length) throw new BadRequestError("That account is not a student account in your school.");
        account = rows[0];
        const its = account.getString("class_level").trim();
        if (its && its.replace(/\s+/g, "").toUpperCase() !== child.getString("class_level").replace(/\s+/g, "").toUpperCase()) {
            throw new BadRequestError("That account is in " + its + ", not " + child.getString("class_level") + ".");
        }
        const taken = root.findRecordsByFilter("class_roster", "user = {:u} && id != {:id}", "", 1, 0, { u: userId, id: childId });
        if (taken.length) throw new BadRequestError("That account is already linked to " + taken[0].getString("full_name") + ".");
    }
    if (from === to) return c.json(200, { ok: true });
    $app.dao().runInTransaction((tx) => {
        tx.findRecordsByFilter("score_sheets", "school_version = {:sv} && (entries ~ {:k} || removed ~ {:k})", "", 1000, 0, { sv: school, k: from })
            .forEach((s) => {
                const e = parse(s, "entries"), g = parse(s, "removed");
                // Never overwrite marks already typed against the account itself.
                if (e[from] !== undefined) { if (e[to] === undefined) e[to] = e[from]; delete e[from]; }
                if (g[from]) { g[to] = true; delete g[from]; }
                s.set("entries", e); s.set("removed", g);
                tx.saveRecord(s);
            });
        // Cards follow the child. Taking a link off must leave the account's own
        // cards alone, so there only the ones in this child's name move back.
        const own = from === childId ? "" : " && student_name = {:n}";
        tx.findRecordsByFilter("report_cards", "student_id = {:k} && school_version = {:sv}" + own, "", 200, 0,
            { k: from, sv: school, n: child.getString("full_name") })
            .forEach((r) => { r.set("student_id", to); tx.saveRecord(r); });
        child.set("user", userId);
        tx.saveRecord(child);
        // From here on the account's own class decides where the child is.
        if (account && !account.getString("class_level").trim()) {
            account.set("class_level", child.getString("class_level"));
            tx.saveRecord(account);
            const u = tx.findRecordById("users", userId);
            u.set("class_level", child.getString("class_level"));
            tx.saveRecord(u);
        }
    });
    return c.json(200, { ok: true });
}, $apis.requireRecordAuth());
