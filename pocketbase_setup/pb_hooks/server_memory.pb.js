/// <reference path="../pb_data/types.d.ts" />

/**
 * Server memory picker — Master Admin page only.
 *
 *   POST /api/cbt/admin/server-memory  { action, ... }
 *
 *   status                      -> { boot, running_mb, in_use_mb, configured, sizes, in_exam }
 *   ping                        -> { boot, running_mb }   (polled while the server restarts)
 *   set    { size, password }   -> { accepted, boot, size }
 *
 * Fly can only change a machine's memory by restarting it, so `set` takes the
 * whole app offline for a short while, for every school.
 *
 * Safeguards:
 *   - super_admin only, read from the caller's own account record here. The page
 *     hiding itself is not the protection.
 *   - the password is asked again for every change, so a stolen or forgotten
 *     signed-in session is not enough. 5 wrong tries lock it for 15 minutes.
 *   - only the sizes listed below. App and machine come from Fly's own
 *     environment, never from the request, and memory is the only value changed.
 *   - the Fly key is the secret FLY_SCALE_TOKEN. It is never returned or logged.
 *
 *     fly tokens create deploy -a gen7-cbt-app --name "memory picker"
 *     fly secrets set FLY_SCALE_TOKEN="<the key>" -a gen7-cbt-app
 *
 * fly.toml must NOT have a [[vm]] section: with one, every `fly deploy` would
 * put its size back over the one picked here.
 *
 * NOTE: v0.21 runs each handler in an isolated runtime, so helpers live inside.
 */
routerAdd("POST", "/api/cbt/admin/server-memory", (c) => {
    const SIZES = [256, 512, 1024, 2048];
    const MAX_WRONG = 5;
    const LOCK_MS = 15 * 60 * 1000;

    const info = $apis.requestInfo(c);
    const me = info.authRecord;
    if (!me) throw new UnauthorizedError("Sign in first.");
    if (me.getString("role") !== "super_admin") {
        throw new ForbiddenError("Only the master admin can change the server's memory.");
    }

    const d = info.data || {};
    const action = String(d.action || "");
    const store = $app.store();

    // New on every start, so the page can tell a restarted server from one
    // that is still about to go down.
    let boot = store.get("server_memory_boot");
    if (!boot) {
        boot = $security.randomString(12);
        store.set("server_memory_boot", boot);
    }

    const appName = $os.getenv("FLY_APP_NAME");
    const machineId = $os.getenv("FLY_MACHINE_ID");
    const token = String($os.getenv("FLY_SCALE_TOKEN") || "").trim();
    const runningMb = Number($os.getenv("FLY_VM_MEMORY_MB")) || 0;
    const configured = !!(appName && machineId && token);

    if (action === "ping") {
        return c.json(200, { boot: boot, running_mb: runningMb });
    }

    if (action === "status") {
        let inUse = 0;
        try {
            const bytes = $os.readFile("/proc/meminfo");
            let text = "";
            for (let i = 0; i < bytes.length && i < 400; i++) text += String.fromCharCode(bytes[i]);
            const total = /MemTotal:\s+(\d+)/.exec(text);
            const free = /MemAvailable:\s+(\d+)/.exec(text);
            if (total && free) inUse = Math.round((Number(total[1]) - Number(free[1])) / 1024);
        } catch (e) { /* not Linux (local testing) */ }

        let inExam = 0;
        try {
            const since = new Date(Date.now() - 15 * 60 * 1000).toISOString().replace("T", " ");
            inExam = $app.dao().findRecordsByFilter(
                "results", "updated >= {:since} && flags._status = 'in-progress'", "", 500, 0, { since: since }
            ).length;
        } catch (e) { /* a missing count must not hide the picker */ }

        return c.json(200, {
            boot: boot, running_mb: runningMb, in_use_mb: inUse,
            configured: configured, sizes: SIZES, in_exam: inExam
        });
    }

    if (action !== "set") throw new BadRequestError("Unknown action.");

    const size = Number(d.size);
    if (SIZES.indexOf(size) === -1) throw new BadRequestError("Choose one of the listed sizes.");

    const tryKey = "server_memory_tries_" + me.getId();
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

    if (!configured) throw new BadRequestError("The Fly key has not been added to the server yet.");

    const busyUntil = Number(store.get("server_memory_busy") || 0);
    if (busyUntil > Date.now()) throw new BadRequestError("A memory change is already under way.");
    store.set("server_memory_busy", String(Date.now() + 2 * 60 * 1000));

    const url = ($os.getenv("FLY_API_HOSTNAME") || "https://api.machines.dev") +
        "/v1/apps/" + encodeURIComponent(appName) + "/machines/" + encodeURIComponent(machineId);
    const headers = {
        "Authorization": token.indexOf("FlyV1 ") === 0 ? token : "Bearer " + token,
        "Content-Type": "application/json"
    };

    function stop(message) {
        store.remove("server_memory_busy");
        throw new BadRequestError(message);
    }

    function call(method, body) {
        let res;
        try {
            res = $http.send({ url: url, method: method, headers: headers, body: body || "", timeout: 45 });
        } catch (e) {
            stop("Fly did not answer. Wait a minute, reload this page and check the size before trying again.");
        }
        if (res.statusCode === 401 || res.statusCode === 403) {
            stop("Fly refused the key. It may have expired or been removed. Create a new one.");
        }
        if (res.statusCode < 200 || res.statusCode > 299) {
            let why = "";
            try { why = String((JSON.parse(res.raw) || {}).error || "").slice(0, 200); } catch (e) { /* not JSON */ }
            $app.logger().error("Server memory change failed", "status", res.statusCode, "reason", why);
            stop("Fly could not make the change" + (why ? ": " + why : " (code " + res.statusCode + ")") + ".");
        }
        try { return JSON.parse(res.raw); } catch (e) { return {}; }
    }

    const machine = call("GET");
    // An update replaces the machine's whole configuration, so anything short of
    // the full current one (disk, ports, health checks) must not be sent back.
    if (!machine.config || !machine.config.guest || !machine.config.image || !(machine.config.mounts || []).length) {
        stop("Fly did not return the server's full settings, so nothing was changed.");
    }
    const before = machine.config.guest.memory_mb;
    if (before === size) stop("The server is already set to that size.");

    machine.config.guest.memory_mb = size;
    $app.logger().info("Server memory change", "by", me.getId(), "from", before, "to", size);
    call("POST", JSON.stringify({ config: machine.config }));

    return c.json(200, { accepted: true, boot: boot, size: size });
});
