/// <reference path="../pb_data/types.d.ts" />

/**
 * Rescue copy — Master Admin page only.
 *
 * A zip of the whole server (every school, account, exam, result and uploaded
 * file), the same as PocketBase's own backups, so it can be put back with
 * PocketBase admin > Settings > Backups > Upload backup > Restore.
 *
 *   POST /api/cbt/admin/rescue  { action, ... }
 *     status                         -> { latest, data_mb, free_mb, in_exam }
 *     make  { password, anyway }     -> { latest, ticket }
 *     link  { password }             -> { latest, ticket }
 *   GET  /api/cbt/admin/rescue/download?ticket=...   (the file itself)
 *
 * Making it holds every save on the server until the zip is written (PocketBase
 * does this so the copy is consistent). Students' answers wait, they are not
 * lost, but the page refuses while students are in an exam unless the master
 * admin ticks "make it anyway".
 *
 * Safeguards:
 *   - super_admin only, read from the caller's own account here.
 *   - the password is asked again to make or download. 5 wrong tries lock it
 *     for 15 minutes (its own count, separate from the other pickers).
 *   - only one rescue copy is kept on the server; the older one is deleted once
 *     a new one is complete. Refuses when the disk is too full.
 *   - the download link is a random ticket that lasts 10 minutes. It is needed
 *     because a browser download cannot carry the sign-in header.
 *
 * NOTE: v0.21 runs each handler in an isolated runtime, so helpers live inside.
 */
routerAdd("POST", "/api/cbt/admin/rescue", (c) => {
    const PREFIX = "rescue-";
    const MAX_WRONG = 5;
    const LOCK_MS = 15 * 60 * 1000;
    const TICKET_MS = 10 * 60 * 1000;

    const info = $apis.requestInfo(c);
    const me = info.authRecord;
    if (!me) throw new UnauthorizedError("Sign in first.");
    if (me.getString("role") !== "super_admin") {
        throw new ForbiddenError("Only the master admin can make a rescue copy.");
    }

    const d = info.data || {};
    const action = String(d.action || "");
    const store = $app.store();

    function latest() {
        const fsys = $app.newBackupsFilesystem();
        try {
            let best = null;
            fsys.list("").forEach((f) => {
                if (f.key.indexOf(PREFIX) !== 0 || f.key.indexOf("/") !== -1) return;
                if (!best || f.key > best.name) {
                    best = { name: f.key, size: f.size, made: new Date(f.modTime.unixMilli()).toISOString() };
                }
            });
            return best;
        } finally {
            fsys.close();
        }
    }

    function dataBytes() {
        let total = 0;
        const walk = (dir) => {
            $os.readDir(dir).forEach((e) => {
                if (e.isDir()) {
                    if (e.name() !== "backups" && e.name() !== ".pb_temp_to_delete") walk(dir + "/" + e.name());
                } else {
                    total += e.info().size();
                }
            });
        };
        walk($app.dataDir());
        return total;
    }

    // -1 when the disk cannot be measured (not Linux).
    function freeBytes() {
        try {
            const out = $os.exec("df", "-Pk", $app.dataDir()).output();
            let text = "";
            for (let i = 0; i < out.length; i++) text += String.fromCharCode(out[i]);
            const lines = text.trim().split("\n");
            const cols = lines[lines.length - 1].trim().split(/\s+/);
            const kb = Number(cols[3]);
            return isFinite(kb) ? kb * 1024 : -1;
        } catch (e) {
            return -1;
        }
    }

    function inExam() {
        try {
            const since = new Date(Date.now() - 15 * 60 * 1000).toISOString().replace("T", " ");
            return $app.dao().findRecordsByFilter(
                "results", "updated >= {:since} && flags._status = 'in-progress'", "", 500, 0, { since: since }
            ).length;
        } catch (e) {
            return 0;
        }
    }

    function checkPassword() {
        const tryKey = "rescue_copy_tries_" + me.getId();
        let tries = { n: 0, at: 0 };
        try { tries = JSON.parse(store.get(tryKey) || "") || tries; } catch (e) { /* first try */ }
        if (Date.now() - tries.at > LOCK_MS) tries = { n: 0, at: 0 };
        if (tries.n >= MAX_WRONG) throw new ApiError(429, "Too many wrong passwords. Try again in 15 minutes.");
        if (!me.validatePassword(String(d.password || ""))) {
            store.set(tryKey, JSON.stringify({ n: tries.n + 1, at: Date.now() }));
            throw new BadRequestError("That password is not correct.");
        }
        store.remove(tryKey);
    }

    function ticketFor(name) {
        const ticket = $security.randomString(40);
        store.set("rescue_copy_dl_" + ticket, JSON.stringify({ name: name, until: Date.now() + TICKET_MS }));
        return ticket;
    }

    const mb = (bytes) => Math.round(bytes / 1048576);

    if (action === "status") {
        const free = freeBytes();
        return c.json(200, {
            latest: latest(),
            data_mb: mb(dataBytes()),
            free_mb: free < 0 ? null : mb(free),
            in_exam: inExam()
        });
    }

    if (action === "link") {
        checkPassword();
        const have = latest();
        if (!have) throw new BadRequestError("There is no rescue copy on the server yet.");
        return c.json(200, { latest: have, ticket: ticketFor(have.name) });
    }

    if (action !== "make") throw new BadRequestError("Unknown action.");
    checkPassword();

    const busyUntil = Number(store.get("rescue_copy_busy") || 0);
    if (busyUntil > Date.now()) throw new BadRequestError("A rescue copy is already being made. Wait for it to finish.");

    const students = inExam();
    if (students && d.anyway !== true) {
        throw new BadRequestError((students === 1 ? "1 student is" : students + " students are") +
            " in an exam. Wait until they finish, or tick \"Make it anyway\".");
    }

    // The zip needs room next to the data it copies.
    const need = dataBytes();
    const free = freeBytes();
    if (free >= 0 && free < need * 1.1 + 50 * 1048576) {
        throw new BadRequestError("The server's disk is too full to make a copy (" + mb(free) + " MB free, about " +
            mb(need) + " MB needed). Ask for the disk to be made bigger on Fly.");
    }

    const before = latest();
    const now = new Date();
    const pad = (n) => (n < 10 ? "0" : "") + n;
    const name = PREFIX + now.getUTCFullYear() + "-" + pad(now.getUTCMonth() + 1) + "-" + pad(now.getUTCDate()) +
        "-" + pad(now.getUTCHours()) + pad(now.getUTCMinutes()) + pad(now.getUTCSeconds()) + ".zip";

    store.set("rescue_copy_busy", String(Date.now() + 60 * 60 * 1000));
    const started = Date.now();
    try {
        $app.createBackup(c.request().context(), name);
    } catch (e) {
        $app.logger().error("Rescue copy failed", "by", me.getId(), "error", String(e));
        throw new BadRequestError("The copy could not be made: " + String(e).slice(0, 200));
    } finally {
        store.remove("rescue_copy_busy");
    }
    $app.logger().info("Rescue copy made", "by", me.getId(), "name", name, "seconds", Math.round((Date.now() - started) / 1000));

    // Keep only the new one, so copies cannot fill the disk.
    const fsys = $app.newBackupsFilesystem();
    try {
        fsys.list("").forEach((f) => {
            if (f.key !== name && f.key.indexOf(PREFIX) === 0 && f.key.indexOf("/") === -1) {
                try { fsys.delete(f.key); } catch (e) { /* try again next time */ }
            }
        });
    } finally {
        fsys.close();
    }

    const made = latest() || before;
    return c.json(200, { latest: made, ticket: ticketFor(name) });
});

routerAdd("GET", "/api/cbt/admin/rescue/download", (c) => {
    const ticket = String(c.queryParam("ticket") || "");
    const key = "rescue_copy_dl_" + ticket;
    let held = null;
    try { held = JSON.parse($app.store().get(key) || ""); } catch (e) { /* none */ }
    if (!ticket || ticket.length !== 40 || !held || held.until < Date.now()) {
        throw new ForbiddenError("This download link has expired. Ask for the copy again on the Master Admin page.");
    }
    const fsys = $app.newBackupsFilesystem();
    try {
        if (!fsys.exists(held.name)) throw new NotFoundError("That rescue copy is no longer on the server.");
        fsys.serve(c.response(), c.request(), held.name, held.name);
    } finally {
        fsys.close();
    }
    return null;
});
