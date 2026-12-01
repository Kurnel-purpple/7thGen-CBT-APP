/// <reference path="../pb_data/types.d.ts" />

/**
 * Keep users.school_version in step with profiles.school_version.
 *
 * WHY: the exams (and results) rules compare against the AUTH record —
 * `school_version = @request.auth.school_version` — but a school is usually
 * assigned on the PROFILE: a student who signs up without a join code gets a
 * blank users.school_version, and when an admin later sets their School ID it
 * lands on the profile only (admins may not write other users' auth records).
 * The student then logs in fine and sees "No exams available", while every
 * classmate sees them. mirror_profile_class.pb.js already does this for class;
 * this does it for school.
 *
 *   1. Profile created / updated with a school → copy it to the users record.
 *   2. Sign-in with a blank users.school_version → fill it from the profile
 *      before the response goes out, so existing accounts heal themselves on
 *      their next login (and the app caches the right school straight away).
 *
 * Never copies a BLANK profile school: "Unregister Student" clears the profile
 * to take a student off school lists, and that must not be widened into
 * locking the account out. Never blocks a save or a sign-in.
 *
 * NOTE: v0.21 runs each handler in an isolated goja runtime — no shared outer
 * scope, so each handler carries its own lookup.
 */

onRecordAfterCreateRequest((e) => {
    try {
        const sv = (e.record.getString("school_version") || "").trim();
        if (!sv) return;
        const userId = e.record.getString("user") || e.record.getId();
        const user = $app.dao().findRecordById("users", userId);
        if (user && (user.getString("school_version") || "").trim() !== sv) {
            user.set("school_version", sv);
            $app.dao().saveRecord(user);
        }
    } catch (err) {
        console.log("[mirror_profile_school] create mirror skipped:", err);
    }
}, "profiles");

onRecordAfterUpdateRequest((e) => {
    try {
        const sv = (e.record.getString("school_version") || "").trim();
        if (!sv) return;
        const userId = e.record.getString("user") || e.record.getId();
        const user = $app.dao().findRecordById("users", userId);
        if (user && (user.getString("school_version") || "").trim() !== sv) {
            user.set("school_version", sv);
            $app.dao().saveRecord(user);
        }
    } catch (err) {
        console.log("[mirror_profile_school] update mirror skipped:", err);
    }
}, "profiles");

onRecordAuthRequest((e) => {
    try {
        const current = (e.record.getString("school_version") || "").trim();
        if (current) return;

        const dao = $app.dao();
        const uid = e.record.getId();
        let sv = "";
        // The profile linked by `user`, then the canonical one whose id is the
        // user id (older rows have a blank user field). First non-blank wins.
        try {
            const rows = dao.findRecordsByFilter("profiles", "user = {:uid}", "-updated", 10, 0, { uid: uid });
            for (let i = 0; i < rows.length && !sv; i++) sv = (rows[i].getString("school_version") || "").trim();
        } catch (err) { /* none */ }
        if (!sv) {
            try {
                const p = dao.findRecordById("profiles", uid);
                sv = (p.getString("school_version") || "").trim();
            } catch (err) { /* none */ }
        }
        if (!sv) return;

        const user = dao.findRecordById("users", uid);
        user.set("school_version", sv);
        dao.saveRecord(user);
        e.record.set("school_version", sv); // so this sign-in's response carries it
        console.log("[mirror_profile_school] healed blank school on sign-in for " + uid);
    } catch (err) {
        console.log("[mirror_profile_school] sign-in heal skipped:", err);
    }
}, "users");
