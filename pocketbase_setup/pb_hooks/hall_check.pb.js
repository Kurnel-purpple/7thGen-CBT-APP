/// <reference path="../pb_data/types.d.ts" />

/**
 * Hall check — the server half.
 *
 * During an exam every student in a school is asked for the same 6-digit hall
 * code at the same moment (a "round", 5 minutes long). The invigilator reads it
 * off the admin page and writes it on the board.
 *
 *   - Online and the 5 minutes run out with the box still up → the attempt is
 *     forfeited (client side, through the proctoring auto-submit + Grant
 *     Retake path).
 *   - No internet at the end of the round, or the exam was closed through it →
 *     NOT forfeited: the exam stays blocked until the invigilator types that
 *     round's UNLOCK code on the computer (works with no internet), or the
 *     internet returns while a round is running and the student enters the code.
 *
 * WHEN rounds happen is worked out on each device from a public per-school seed
 * (app_settings "hall_check"), so every device agrees without asking the
 * server. WHAT the codes are is only ever computed here, from a server-only
 * key, so nothing on a student's device can produce them.
 *
 *   GET  /api/cbt/hall-code?rounds=<ms,ms,...>        admin: hall + unlock codes
 *        for those rounds (the admin page fetches the day's in one go, so it
 *        keeps working if the admin computer's internet drops later)
 *   GET  /api/cbt/hall-check/verifiers?rounds=<ms,...> student: a slow,
 *        salted fingerprint of each round's UNLOCK code, so the device can
 *        check an unlock code with no internet without holding the code
 *   POST /api/cbt/hall-check/verify  { kind: 'hall'|'unlock'|'any', round, rounds, code }
 *
 * ACCEPTED WEAKNESS: an offline check can always be brute-forced by someone who
 * extracts the fingerprints from the device and runs a program over the million
 * possible codes. The fingerprint is iterated to make that slow, and it only
 * helps a student who is already blocked. The user accepted this so that a
 * genuine internet failure doesn't cost a hall full of students their exams.
 *
 * Cost: one small request per student per round, one at exam start for the
 * fingerprints, one per admin page per day — far less than answer autosave.
 *
 * NOTE: v0.21 runs each handler in an isolated runtime, so the code maths is
 * repeated in each handler on purpose — a shared top-level function would be
 * "not defined" at runtime (see result_school_stamp.pb.js).
 */

// Fingerprint iterations. The client repeats exactly this (hallCheck.js).
// 1000 keeps the server cost per student in the tens of milliseconds.

routerAdd("GET", "/api/cbt/hall-code", (c) => {
    const ROUND_MS = 5 * 60 * 1000;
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
        .slice(0, 150);
    if (!rounds.length) throw new BadRequestError("Missing rounds.");

    const key = ($os.getenv("HALL_CODE_KEY") || $app.settings().recordAuthToken.secret) + ":hall-code";
    const digits = (hex) => String(parseInt(hex.slice(0, 8), 16) % 1000000).padStart(6, "0");
    const codes = {};
    for (const r of rounds) {
        codes[r] = {
            code: digits($security.hs256(school + ":" + r, key)),
            unlock: digits($security.hs256(school + ":" + r + ":unlock", key)),
            endsAt: r + ROUND_MS
        };
    }
    return c.json(200, { codes: codes });
}, $apis.requireRecordAuth());


routerAdd("GET", "/api/cbt/hall-check/verifiers", (c) => {
    const ITER = 1000;
    const auth = $apis.requestInfo(c).authRecord;
    if (!auth) throw new UnauthorizedError("Sign in first.");
    const school = auth.getString("school_version");
    if (!school) throw new BadRequestError("Your account has no school.");

    const now = Date.now();
    // Only rounds from a little in the past to the next few hours — enough for
    // one exam, never a whole term's worth.
    const rounds = String(c.queryParam("rounds") || "")
        .split(",").map((x) => Math.floor(Number(x)))
        .filter((x) => Number.isFinite(x) && x >= now - 6 * 3600 * 1000 && x <= now + 10 * 3600 * 1000)
        .slice(0, 40);

    const key = ($os.getenv("HALL_CODE_KEY") || $app.settings().recordAuthToken.secret) + ":hall-code";
    const digits = (hex) => String(parseInt(hex.slice(0, 8), 16) % 1000000).padStart(6, "0");
    const salt = $security.randomString(16);
    const items = {};
    for (const r of rounds) {
        let h = digits($security.hs256(school + ":" + r + ":unlock", key));
        for (let i = 0; i < ITER; i++) h = $security.hs256(h, salt + ":" + r);
        items[r] = h;
    }
    return c.json(200, { salt: salt, iterations: ITER, items: items });
}, $apis.requireRecordAuth());


routerAdd("POST", "/api/cbt/hall-check/verify", (c) => {
    const ROUND_MS = 5 * 60 * 1000;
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

    // Unlock code: any round from the last 6 hours (the invigilator may get to
    // a blocked computer after the next round has begun).
    if (kind === "unlock" || kind === "any") {
        const rounds = (Array.isArray(data.rounds) ? data.rounds : [])
            .map((x) => Math.floor(Number(x)))
            .filter((x) => Number.isFinite(x) && x <= now + GRACE_MS && x >= now - 6 * 3600 * 1000)
            .slice(0, 80);
        for (const r of rounds) {
            if (digits($security.hs256(school + ":" + r + ":unlock", key)) === entered) {
                store.remove(bucket);
                return c.json(200, { ok: true, kind: "unlock" });
            }
        }
    }

    return c.json(200, { ok: false, reason: "wrong", triesLeft: MAX_TRIES - tries - 1 });
}, $apis.requireRecordAuth());
