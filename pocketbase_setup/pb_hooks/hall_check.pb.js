/// <reference path="../pb_data/types.d.ts" />

/**
 * Exam Security — the server half of the hall code and the start code.
 *
 * HALL CODE. During an exam every student in a school is asked for the same
 * 6-digit hall code at the same moment (a "round", 5 minutes long). The
 * invigilator reads it off the admin page and writes it on the board.
 *
 *   - Online and the 5 minutes run out with the box still up → the attempt is
 *     forfeited (client side, through the proctoring auto-submit + Grant
 *     Retake path).
 *   - No internet at the end of the round, or the exam was closed through it →
 *     NOT forfeited: the exam stays blocked until the invigilator types the
 *     UNLOCK code on the computer (works with no internet), or the internet
 *     returns while a round is running and the student enters the code.
 *
 * START CODE (added 2026-12-11). Asked every time a student opens an exam,
 * before the timer starts. The ADMIN generates it on the Exam Security page
 * and it works for as long as the admin chose (2–180 minutes, default 10);
 * generating a new one cancels the old one, and
 * none works until the admin generates one. Only the moment it was generated
 * is stored (app_settings "start_code" → { generatedAt, lifeMin, cancelled }); the code
 * itself is derived here from that moment and a server-only key, so students
 * (who can read app_settings) can't work it out. The minutes are counted
 * from generatedAt here — a stored expiry is never trusted.
 * A computer with no internet can't check a code made on the spot, so there
 * the invigilator types the hourly UNLOCK code instead (checked on the device).
 *
 * UNLOCK CODE. Changes every hour on the clock. It used to belong to a round;
 * now that the admin can change how often rounds come, a round-based code
 * could differ between a computer that saw the change and one that was
 * offline when it happened. An hourly code doesn't depend on the timetable.
 *
 * WHEN rounds happen is worked out on each device from a public per-school
 * seed (app_settings "hall_check"), so every device agrees without asking the
 * server. WHAT the codes are is only ever computed here, from a server-only
 * key, so nothing on a student's device can produce them.
 *
 *   GET  /api/cbt/hall-code?rounds=<ms,...>[&extra=1]   admin
 *        hall codes for those rounds; with extra=1 also the day's hourly
 *        unlock codes (fetched in one go, so the page keeps working if the
 *        admin computer's internet drops later)
 *   GET  /api/cbt/start-code                            admin: the active one
 *   POST /api/cbt/start-code  { action: 'generate' | 'duration' | 'cancel', minutes? }   admin
 *   GET  /api/cbt/hall-check/verifiers?want=unlock      student
 *        slow, salted fingerprints of the hourly unlock codes for the next
 *        few hours, so the device can check them with no internet without
 *        holding the codes
 *   POST /api/cbt/hall-check/verify  { kind, round?, from?, code }
 *        kind: 'hall' | 'unlock' | 'start' | 'any' (= hall or unlock);
 *        'start' accepts the generated start code or the unlock code
 *
 * OLDER APPS (v2.1.3 and before) send `rounds` lists and expect round-based
 * unlock codes. Those requests are still answered the old way, and the new
 * hourly unlock code is accepted from them as well when they are online.
 *
 * ACCEPTED WEAKNESS: an offline check can always be brute-forced by someone who
 * extracts the fingerprints from the device and runs a program over the million
 * possible codes. The fingerprint is iterated to make that slow. The user
 * accepted this so a genuine internet failure doesn't cost a hall full of
 * students their exams.
 *
 * NOTE: v0.21 runs each handler in an isolated runtime, so the code maths is
 * repeated in each handler on purpose — a shared top-level function would be
 * "not defined" at runtime (see result_school_stamp.pb.js).
 */

routerAdd("GET", "/api/cbt/hall-code", (c) => {
    const ROUND_MS = 5 * 60 * 1000;
    const UNLOCK_MS = 60 * 60 * 1000;
    const auth = $apis.requestInfo(c).authRecord;
    if (!auth) throw new UnauthorizedError("Sign in first.");
    const role = auth.getString("role");
    if (role !== "admin" && role !== "super_admin") {
        throw new ForbiddenError("Only an administrator can see the hall code.");
    }
    const school = auth.getString("school_version");
    if (!school) throw new BadRequestError("Your account has no school.");

    const now = Date.now();
    const rounds = String(c.queryParam("rounds") || c.queryParam("round") || "")
        .split(",").map((x) => Math.floor(Number(x)))
        .filter((x) => Number.isFinite(x) && x > 0 && Math.abs(x - now) <= 36 * 3600 * 1000)
        .slice(0, 300);

    const key = ($os.getenv("HALL_CODE_KEY") || $app.settings().recordAuthToken.secret) + ":hall-code";
    const digits = (hex) => String(parseInt(hex.slice(0, 8), 16) % 1000000).padStart(6, "0");
    const codes = {};
    for (const r of rounds) {
        codes[r] = {
            code: digits($security.hs256(school + ":" + r, key)),
            // round-based unlock, for apps from v2.1.3 and before
            unlock: digits($security.hs256(school + ":" + r + ":unlock", key)),
            endsAt: r + ROUND_MS
        };
    }
    const out = { codes: codes };

    if (c.queryParam("extra") === "1") {
        const unlock = {};
        const firstU = Math.floor((now - 6 * 3600 * 1000) / UNLOCK_MS);
        const lastU = Math.floor((now + 18 * 3600 * 1000) / UNLOCK_MS);
        for (let w = firstU; w <= lastU; w++) {
            unlock[w] = digits($security.hs256(school + ":unlock:" + w, key));
        }
        out.unlock = unlock;
        out.unlockWindowMs = UNLOCK_MS;
    }
    return c.json(200, out);
}, $apis.requireRecordAuth());


routerAdd("GET", "/api/cbt/hall-check/verifiers", (c) => {
    const ITER = 1000;
    const UNLOCK_MS = 60 * 60 * 1000;
    const auth = $apis.requestInfo(c).authRecord;
    if (!auth) throw new UnauthorizedError("Sign in first.");
    const school = auth.getString("school_version");
    if (!school) throw new BadRequestError("Your account has no school.");

    const now = Date.now();
    const key = ($os.getenv("HALL_CODE_KEY") || $app.settings().recordAuthToken.secret) + ":hall-code";
    const digits = (hex) => String(parseInt(hex.slice(0, 8), 16) % 1000000).padStart(6, "0");
    const salt = $security.randomString(16);
    const slow = (code, label) => {
        let h = code;
        for (let i = 0; i < ITER; i++) h = $security.hs256(h, salt + ":" + label);
        return h;
    };

    // Apps from v2.1.3 and before: fingerprints of round-based unlock codes.
    const legacy = String(c.queryParam("rounds") || "");
    if (legacy) {
        const rounds = legacy.split(",").map((x) => Math.floor(Number(x)))
            .filter((x) => Number.isFinite(x) && x >= now - 6 * 3600 * 1000 && x <= now + 10 * 3600 * 1000)
            .slice(0, 40);
        const items = {};
        for (const r of rounds) items[r] = slow(digits($security.hs256(school + ":" + r + ":unlock", key)), String(r));
        return c.json(200, { salt: salt, iterations: ITER, items: items });
    }

    const want = String(c.queryParam("want") || "unlock").split(",");
    const out = { salt: salt, iterations: ITER, unlockWindowMs: UNLOCK_MS };
    if (want.indexOf("unlock") !== -1) {
        // From 6 hours back (an exam already paused) to 8 hours ahead.
        const unlock = {};
        const first = Math.floor((now - 6 * 3600 * 1000) / UNLOCK_MS);
        const last = Math.floor((now + 8 * 3600 * 1000) / UNLOCK_MS);
        for (let w = first; w <= last; w++) unlock[w] = slow(digits($security.hs256(school + ":unlock:" + w, key)), "u" + w);
        out.unlock = unlock;
    }
    return c.json(200, out);
}, $apis.requireRecordAuth());


routerAdd("POST", "/api/cbt/hall-check/verify", (c) => {
    const ROUND_MS = 5 * 60 * 1000;
    const UNLOCK_MS = 60 * 60 * 1000;
    const GRACE_MS = 60 * 1000;          // clock drift + the last tap
    const MAX_TRIES = 10;                // per student per 5-minute bucket

    const auth = $apis.requestInfo(c).authRecord;
    if (!auth) throw new UnauthorizedError("Sign in first.");
    const school = auth.getString("school_version");
    if (!school) throw new BadRequestError("Your account has no school.");

    const data = $apis.requestInfo(c).data || {};
    const kind = String(data.kind || "hall");
    const entered = String(data.code || "").replace(/\D/g, "");
    const now = Date.now();

    // Brute-force brake. Rounds are chosen by the client, so the limit is per
    // student per time bucket rather than per round — otherwise a script could
    // invent fresh rounds for fresh tries.
    const bucket = "hallcheck:" + auth.getId() + ":" + Math.floor(now / ROUND_MS);
    const store = $app.store();
    const tries = Number(store.get(bucket) || 0);
    if (tries >= MAX_TRIES) return c.json(200, { ok: false, reason: "too_many" });
    store.set(bucket, tries + 1);

    const key = ($os.getenv("HALL_CODE_KEY") || $app.settings().recordAuthToken.secret) + ":hall-code";
    const digits = (hex) => String(parseInt(hex.slice(0, 8), 16) % 1000000).padStart(6, "0");
    if (entered.length !== 6) return c.json(200, { ok: false, reason: "wrong" });

    // Start code: the one the admin generated, for as long as the admin chose
    // (+30 s for the last tap). The hourly unlock code also opens an exam —
    // that is what the invigilator types on a computer that was offline when
    // it was opened.
    if (kind === "start") {
        let active = null;
        try {
            const rows = $app.dao().findRecordsByFilter("app_settings",
                "key = 'start_code' && school_version = {:sv}", "-updated", 1, 0, { sv: school });
            if (rows.length) active = JSON.parse(rows[0].getString("value") || "null");
        } catch (e) { active = null; }
        const gen = active ? Math.floor(Number(active.generatedAt)) : NaN;
        // Codes made before the choice existed have no lifeMin: 10 minutes.
        const lifeMin = Math.min(180, Math.max(2, Math.floor(Number(active && active.lifeMin)) || 10));
        const live = Number.isFinite(gen) && !active.cancelled && now >= gen - GRACE_MS && now <= gen + lifeMin * 60000 + 30 * 1000;
        if (live && digits($security.hs256(school + ":start:" + gen, key)) === entered) {
            store.remove(bucket);
            return c.json(200, { ok: true, kind: "start" });
        }
        const w = Math.floor(now / UNLOCK_MS);
        for (const x of [w - 1, w]) {
            if (digits($security.hs256(school + ":unlock:" + x, key)) === entered) {
                store.remove(bucket);
                return c.json(200, { ok: true, kind: "unlock" });
            }
        }
        return c.json(200, { ok: false, reason: live ? "wrong" : "no_code", triesLeft: MAX_TRIES - tries - 1 });
    }

    // Hall code: only the round that is running right now.
    if (kind === "hall" || kind === "any") {
        const round = Math.floor(Number(data.round));
        if (Number.isFinite(round) && round > 0 &&
            now >= round - GRACE_MS && now <= round + ROUND_MS + GRACE_MS &&
            digits($security.hs256(school + ":" + round, key)) === entered) {
            store.remove(bucket);
            return c.json(200, { ok: true, kind: "hall" });
        }
    }

    if (kind === "unlock" || kind === "any") {
        const rounds = (Array.isArray(data.rounds) ? data.rounds : [])
            .map((x) => Math.floor(Number(x)))
            .filter((x) => Number.isFinite(x) && x <= now + GRACE_MS && x >= now - 6 * 3600 * 1000)
            .slice(0, 80);

        // Hourly unlock code: any hour from the one before the pause (the
        // invigilator may have read it just before the hour turned) to now.
        let from = Math.floor(Number(data.from));
        if (!Number.isFinite(from) && rounds.length) from = Math.min.apply(null, rounds);
        if (!Number.isFinite(from)) from = now;
        from = Math.max(from, now - 6 * 3600 * 1000);
        const lastW = Math.floor((now + GRACE_MS) / UNLOCK_MS);
        for (let w = Math.floor(from / UNLOCK_MS) - 1; w <= lastW; w++) {
            if (digits($security.hs256(school + ":unlock:" + w, key)) === entered) {
                store.remove(bucket);
                return c.json(200, { ok: true, kind: "unlock" });
            }
        }

        // Round-based unlock codes, for apps from v2.1.3 and before.
        for (const r of rounds) {
            if (digits($security.hs256(school + ":" + r + ":unlock", key)) === entered) {
                store.remove(bucket);
                return c.json(200, { ok: true, kind: "unlock" });
            }
        }
    }

    return c.json(200, { ok: false, reason: "wrong", triesLeft: MAX_TRIES - tries - 1 });
}, $apis.requireRecordAuth());


/**
 * The admin's start code. GET returns the active one (any admin of the school
 * sees the same code, on any computer) and how long codes last.
 * POST { action: 'generate', minutes } makes a new code that works for that
 * long and cancels the old one; { action: 'duration', minutes } changes how
 * long codes last, including the code that is live now; { action: 'cancel' }
 * ends it now. Stored as app_settings "start_code" →
 * { generatedAt, lifeMin, cancelled }. minutes: 2–180, default 10.
 */
routerAdd("GET", "/api/cbt/start-code", (c) => {
    const auth = $apis.requestInfo(c).authRecord;
    if (!auth) throw new UnauthorizedError("Sign in first.");
    const role = auth.getString("role");
    if (role !== "admin" && role !== "super_admin") throw new ForbiddenError("Only an administrator can see the start code.");
    const school = auth.getString("school_version");
    if (!school) throw new BadRequestError("Your account has no school.");

    let active = null;
    try {
        const rows = $app.dao().findRecordsByFilter("app_settings",
            "key = 'start_code' && school_version = {:sv}", "-updated", 1, 0, { sv: school });
        if (rows.length) active = JSON.parse(rows[0].getString("value") || "null");
    } catch (e) { active = null; }
    const now = Date.now();
    const lifeMin = Math.min(180, Math.max(2, Math.floor(Number(active && active.lifeMin)) || 10));
    const gen = active ? Math.floor(Number(active.generatedAt)) : NaN;
    if (!Number.isFinite(gen) || active.cancelled || now > gen + lifeMin * 60000) {
        return c.json(200, { active: false, now: now, lifeMin: lifeMin });
    }
    const key = ($os.getenv("HALL_CODE_KEY") || $app.settings().recordAuthToken.secret) + ":hall-code";
    const digits = (hex) => String(parseInt(hex.slice(0, 8), 16) % 1000000).padStart(6, "0");
    return c.json(200, {
        active: true, now: now, lifeMin: lifeMin,
        code: digits($security.hs256(school + ":start:" + gen, key)),
        generatedAt: gen, expiresAt: gen + lifeMin * 60000
    });
}, $apis.requireRecordAuth());


routerAdd("POST", "/api/cbt/start-code", (c) => {
    const auth = $apis.requestInfo(c).authRecord;
    if (!auth) throw new UnauthorizedError("Sign in first.");
    const role = auth.getString("role");
    if (role !== "admin" && role !== "super_admin") throw new ForbiddenError("Only an administrator can make a start code.");
    const school = auth.getString("school_version");
    if (!school) throw new BadRequestError("Your account has no school.");
    const data = $apis.requestInfo(c).data || {};
    const action = String(data.action || "generate");

    const dao = $app.dao();
    let row = null;
    try {
        const rows = dao.findRecordsByFilter("app_settings",
            "key = 'start_code' && school_version = {:sv}", "-updated", 1, 0, { sv: school });
        if (rows.length) row = rows[0];
    } catch (e) { row = null; }
    if (!row) {
        row = new Record(dao.findCollectionByNameOrId("app_settings"));
        row.set("key", "start_code");
        row.set("school_version", school);
    }
    let prev = null;
    try { prev = JSON.parse(row.getString("value") || "null"); } catch (e) { prev = null; }

    // How long codes last: the minutes sent, else the school's last choice, else 10.
    let lifeMin = Math.floor(Number(prev && prev.lifeMin)) || 10;
    if (data.minutes !== undefined && data.minutes !== null && data.minutes !== "") {
        const m = Math.floor(Number(data.minutes));
        if (!Number.isFinite(m) || m < 2 || m > 180) {
            throw new BadRequestError("A start code can last from 2 to 180 minutes.");
        }
        lifeMin = m;
    }
    lifeMin = Math.min(180, Math.max(2, lifeMin));

    const now = Date.now();
    const key = ($os.getenv("HALL_CODE_KEY") || $app.settings().recordAuthToken.secret) + ":hall-code";
    const digits = (hex) => String(parseInt(hex.slice(0, 8), 16) % 1000000).padStart(6, "0");

    if (action === "cancel") {
        row.set("value", { generatedAt: 0, lifeMin: lifeMin, cancelled: true, by: auth.getId(), at: now });
        dao.saveRecord(row);
        return c.json(200, { active: false, now: now, lifeMin: lifeMin });
    }

    if (action === "duration") {
        // Same code, new length — the live code's countdown changes with it.
        const value = Object.assign({}, prev || { generatedAt: 0, cancelled: true }, { lifeMin: lifeMin });
        row.set("value", value);
        dao.saveRecord(row);
        const gen = Math.floor(Number(value.generatedAt));
        if (!gen || value.cancelled || now > gen + lifeMin * 60000) {
            return c.json(200, { active: false, now: now, lifeMin: lifeMin });
        }
        return c.json(200, {
            active: true, now: now, lifeMin: lifeMin,
            code: digits($security.hs256(school + ":start:" + gen, key)),
            generatedAt: gen, expiresAt: gen + lifeMin * 60000
        });
    }

    // A new moment = a new code. Never the same millisecond twice.
    let gen = now;
    if (prev && Number(prev.generatedAt) >= gen) gen = Number(prev.generatedAt) + 1;
    row.set("value", { generatedAt: gen, lifeMin: lifeMin, cancelled: false, by: auth.getId() });
    dao.saveRecord(row);

    return c.json(200, {
        active: true, now: now, lifeMin: lifeMin,
        code: digits($security.hs256(school + ":start:" + gen, key)),
        generatedAt: gen, expiresAt: gen + lifeMin * 60000
    });
}, $apis.requireRecordAuth());
