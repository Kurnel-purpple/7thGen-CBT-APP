/**
 * Exam Security — the school-wide switches an admin controls (Settings > Exam
 * Security): Proctoring for every exam, the Hall Code, and the Start Code.
 *
 * HALL CODE. WHY: students started an exam in the hall, walked out and
 * finished it on their phones. When it is on, every student taking any exam in
 * the school is asked for the same 6-digit hall code AT THE SAME MOMENT. The
 * admin chooses how often (5–10, 10–15, 15–25 minutes, ...). The invigilator
 * reads it off the admin page and writes it on the board; it is good for 5
 * minutes. The admin can pause the checks and resume them.
 *
 * The user's rules (2026-12-10, 2026-12-11):
 *   - Box on screen, computer ONLINE, 5 minutes run out → the attempt is
 *     forfeited: auto-submitted like a proctoring breach (answers and position
 *     kept, reason recorded) and only Grant Retake (teacher or admin) lets the
 *     student back in, continuing where they stopped.
 *   - Computer OFFLINE when the round ends, or the exam was CLOSED through a
 *     round (power cut, crash, or on purpose) → not forfeited, but BLOCKED: the
 *     exam stays covered until the invigilator types the unlock code on that
 *     computer (checked on the device, so it works with no internet), or the
 *     internet is back during a round and the student enters the hall code.
 *   - The exam timer keeps running throughout.
 *   - Every student is asked at every check (the old "not in your first 10
 *     minutes" rule was dropped when the start code arrived).
 *   - Paused (or switched off) while a check is running: that check is called
 *     off, nobody is forfeited for it.
 *
 * START CODE. A different 6-digit code, asked every time a student opens an
 * exam (first start, reload, reopen after a crash or a retake), BEFORE the
 * timer starts. The admin generates it on the Exam Security page when the
 * hall is ready; it works for as long as the admin chose (10 minutes unless
 * changed, 2–180), and a new one cancels the old
 * (user's call, 2026-12-11). A computer with no internet can't check a code
 * made on the spot, so there the invigilator types the hourly unlock code. A correct start code
 * also clears an exam paused by a missed hall check — the student has just
 * proved they are in the hall.
 *
 * HOW: round times come from a public per-school seed (app_settings
 * "hall_check") and are computed on every device, so all students get the box
 * within seconds of each other without asking the server. The codes are only
 * ever computed by the server (pb_hooks/hall_check.pb.js). For offline checks
 * the device holds slow, salted fingerprints of the codes, never the codes.
 *
 * The setting keeps `enabled` + `seed` for the installed apps from v2.1.3,
 * which only know a fixed 15–25 minute timetable: `enabled` is true for them
 * only while the checks run on exactly that timetable, so they never ask at
 * times the admin page doesn't show.
 *
 * PROCTORING: app_settings "proctoring_policy" → { enabled, mode }. While on,
 * every exam is proctored in that mode, whatever its teacher chose; while off,
 * each exam uses its own setting. Applied in takeExam.js.
 */
(function () {
    'use strict';

    const SETTING_KEY = 'hall_check';
    const POLICY_KEY = 'proctoring_policy';
    const ITER = 1000;                       // must match hall_check.pb.js
    const ROUND_MS = 5 * 60 * 1000;          // a hall code is good for 5 minutes
    const START_LIFE_PRESETS = [5, 10, 15, 30, 60];   // minutes a start code lasts (admin's choice; server default 10)
    const UNLOCK_WINDOW_MS = 60 * 60 * 1000; // the unlock code changes every hour
    const UNLOCK_LOOKBACK_MS = 6 * 60 * 60 * 1000;
    const DEFAULT_GAP = [15, 25];            // minutes between checks
    const LEGACY_GAP = [15, 25];             // the only timetable v2.1.3 apps know
    const PRESETS = [[5, 10], [10, 15], [15, 25], [25, 40]];
    const DAY_MS = 24 * 60 * 60 * 1000;
    const FORFEIT_GRACE_MS = 5 * 1000;       // the last tap in flight
    const POLL_MIN_MS = 2 * 60 * 1000;       // re-read the setting every 2–3 min
    const POLL_SPREAD_MS = 60 * 1000;
    const MAX_EVENTS = 80;

    // ------------------------------------------------------------------
    // SHA-256 / HMAC — plain JS, synchronous, so it works the same in the
    // browser, Electron (file://) and the Android WebView without depending
    // on crypto.subtle being available in that context.
    // ------------------------------------------------------------------
    const K = new Uint32Array([
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ]);

    function sha256(bytes) {
        const len = bytes.length;
        const bitLenHi = Math.floor(len / 0x20000000);
        const bitLenLo = (len << 3) >>> 0;
        const padded = new Uint8Array(((len + 9 + 63) >> 6) << 6);
        padded.set(bytes);
        padded[len] = 0x80;
        const end = padded.length;
        padded[end - 8] = (bitLenHi >>> 24) & 0xff;
        padded[end - 7] = (bitLenHi >>> 16) & 0xff;
        padded[end - 6] = (bitLenHi >>> 8) & 0xff;
        padded[end - 5] = bitLenHi & 0xff;
        padded[end - 4] = (bitLenLo >>> 24) & 0xff;
        padded[end - 3] = (bitLenLo >>> 16) & 0xff;
        padded[end - 2] = (bitLenLo >>> 8) & 0xff;
        padded[end - 1] = bitLenLo & 0xff;

        const H = new Uint32Array([
            0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
        ]);
        const W = new Uint32Array(64);
        const rotr = (x, n) => (x >>> n) | (x << (32 - n));

        for (let off = 0; off < end; off += 64) {
            for (let i = 0; i < 16; i++) {
                const j = off + i * 4;
                W[i] = (padded[j] << 24) | (padded[j + 1] << 16) | (padded[j + 2] << 8) | padded[j + 3];
            }
            for (let i = 16; i < 64; i++) {
                const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
                const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
                W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
            }
            let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
            for (let i = 0; i < 64; i++) {
                const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
                const ch = (e & f) ^ (~e & g);
                const t1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
                const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
                const maj = (a & b) ^ (a & c) ^ (b & c);
                const t2 = (S0 + maj) >>> 0;
                h = g; g = f; f = e; e = (d + t1) >>> 0;
                d = c; c = b; b = a; a = (t1 + t2) >>> 0;
            }
            H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
            H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
        }

        const out = new Uint8Array(32);
        for (let i = 0; i < 8; i++) {
            out[i * 4] = H[i] >>> 24;
            out[i * 4 + 1] = (H[i] >>> 16) & 0xff;
            out[i * 4 + 2] = (H[i] >>> 8) & 0xff;
            out[i * 4 + 3] = H[i] & 0xff;
        }
        return out;
    }

    function utf8(str) {
        return new TextEncoder().encode(String(str));
    }

    function hmacSha256(keyBytes, msgBytes) {
        let key = keyBytes.length > 64 ? sha256(keyBytes) : keyBytes;
        const k = new Uint8Array(64);
        k.set(key);
        const inner = new Uint8Array(64 + msgBytes.length);
        const outer = new Uint8Array(64 + 32);
        for (let i = 0; i < 64; i++) {
            inner[i] = k[i] ^ 0x36;
            outer[i] = k[i] ^ 0x5c;
        }
        inner.set(msgBytes, 64);
        outer.set(sha256(inner), 64);
        return sha256(outer);
    }

    function hashInt(seed, label) {
        const h = hmacSha256(utf8(seed), utf8(label));
        return ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 0;
    }

    function hexOf(bytes) {
        let s = '';
        for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
        return s;
    }

    // ------------------------------------------------------------------
    // Time — always the server-synced clock, so every device agrees on when
    // a round starts and which start code is current.
    // ------------------------------------------------------------------
    function now() {
        try {
            const d = window.dataService && window.dataService.getTrustedNow && window.dataService.getTrustedNow();
            if (d && !isNaN(d.getTime())) return d.getTime();
        } catch (e) { /* fall through */ }
        return Date.now();
    }

    function sleep(ms) {
        return new Promise((r) => setTimeout(r, ms));
    }

    // ------------------------------------------------------------------
    // The setting.
    // ------------------------------------------------------------------
    function clampGap(min, max) {
        let a = Math.round(Number(min));
        let b = Math.round(Number(max));
        if (!Number.isFinite(a)) a = DEFAULT_GAP[0];
        if (!Number.isFinite(b)) b = DEFAULT_GAP[1];
        a = Math.min(120, Math.max(5, a));
        b = Math.min(180, Math.max(a, b));
        return [a, b];
    }

    /** Any stored value (new or v2.1.3 shape) → the shape this file works with. */
    function normalize(value) {
        const v = value || {};
        const on = v.on !== undefined ? !!v.on : !!v.enabled;
        const gap = clampGap(v.minGap, v.maxGap);
        const s = {
            on,
            paused: !!v.paused,
            seed: v.seed || '',
            minGap: gap[0],
            maxGap: gap[1],
            activeSince: Number(v.activeSince) || 0,
            startCode: !!v.startCode
        };
        // `enabled` = the hall checks are running right now.
        s.enabled = !!(s.on && !s.paused && s.seed);
        return s;
    }

    // ------------------------------------------------------------------
    // The round timetable. Restarts each UTC day so it never has to be
    // walked from the beginning of time; cached. Rounds before activeSince
    // (when the checks were last switched on, resumed or re-timed) don't
    // count — they belong to a timetable that was not in force.
    // ------------------------------------------------------------------
    const dayCache = new Map();

    function ttOf(s) {
        return { seed: s.seed, minGap: s.minGap, maxGap: s.maxGap, activeSince: s.activeSince || 0 };
    }

    function roundsForDay(tt, day) {
        const key = tt.seed + ':' + tt.minGap + ':' + tt.maxGap + ':' + day;
        let starts = dayCache.get(key);
        if (!starts) {
            starts = [];
            const minMs = tt.minGap * 60 * 1000;
            const spreadS = (tt.maxGap - tt.minGap) * 60;
            const gap = (i) => minMs + (hashInt(tt.seed, 'gap:' + day + ':' + i) % (spreadS + 1)) * 1000;
            let t = day * DAY_MS + gap(0);
            let i = 1;
            while (t + ROUND_MS <= (day + 1) * DAY_MS) {
                starts.push(t);
                t += ROUND_MS + gap(i++);
            }
            if (dayCache.size > 8) dayCache.clear();
            dayCache.set(key, starts);
        }
        return tt.activeSince ? starts.filter((s) => s >= tt.activeSince) : starts;
    }

    /** The round running at time t, or null. */
    function roundAt(tt, t) {
        for (const s of roundsForDay(tt, Math.floor(t / DAY_MS))) {
            if (s <= t && t < s + ROUND_MS) return { start: s, end: s + ROUND_MS };
            if (s > t) break;
        }
        return null;
    }

    /** The next round starting after time t. */
    function nextRound(tt, t) {
        const day = Math.floor(t / DAY_MS);
        for (let d = day; d <= day + 1; d++) {
            for (const s of roundsForDay(tt, d)) {
                if (s > t) return { start: s, end: s + ROUND_MS };
            }
        }
        return null;
    }

    /** Every round that has fully ended in (from, to]. */
    function endedRounds(tt, from, to) {
        const out = [];
        const firstDay = Math.floor(Math.max(0, from - ROUND_MS) / DAY_MS);
        const lastDay = Math.floor(to / DAY_MS);
        for (let d = firstDay; d <= lastDay && out.length < 400; d++) {
            for (const s of roundsForDay(tt, d)) {
                if (s >= from && s + ROUND_MS + FORFEIT_GRACE_MS <= to) out.push(s);
            }
        }
        return out;
    }

    // Rounds whose start falls in [from, to].
    function roundsBetween(tt, from, to) {
        const out = [];
        for (let d = Math.floor(from / DAY_MS); d <= Math.floor(to / DAY_MS); d++) {
            for (const s of roundsForDay(tt, d)) if (s >= from && s <= to) out.push(s);
        }
        return out;
    }

    function isRound(tt, start) {
        return roundsForDay(tt, Math.floor(start / DAY_MS)).indexOf(start) !== -1;
    }

    function cleanDigits(v) {
        return String(v || '').replace(/\D/g, '').slice(0, 6);
    }

    function newSeed() {
        const bytes = new Uint8Array(32);
        (window.crypto || window.msCrypto).getRandomValues(bytes);
        return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    }

    function pb() {
        return window.dataService && window.dataService.pb;
    }

    // ------------------------------------------------------------------
    // Reading and saving school settings. Cached per school so an exam opened
    // while the connection is down still knows the timetable (and still asks).
    // ------------------------------------------------------------------
    function schoolId() {
        try {
            return (window.dataService && window.dataService.getSchoolContext().schoolVersion) || 'none';
        } catch (e) {
            return 'none';
        }
    }

    function cacheKey(key) {
        return 'cbt_setting_' + key + '_' + schoolId();
    }

    function readCache(key) {
        try {
            const raw = localStorage.getItem(cacheKey(key));
            return raw ? JSON.parse(raw) : null;
        } catch (e) {
            return null;
        }
    }

    function writeCache(key, value) {
        try {
            if (value) localStorage.setItem(cacheKey(key), JSON.stringify(value));
            else localStorage.removeItem(cacheKey(key));
        } catch (e) { /* storage full — the next online read will retry */ }
    }

    /**
     * The server's copy of a setting: the value, null when there is none, or
     * undefined when the server could not be reached (in time). Its own
     * request key, so a read can never be cancelled by another one in flight
     * — a cancelled read would look like "offline" to the forfeit check.
     */
    async function fetchSetting(key, timeoutMs) {
        const ds = window.dataService;
        if (!ds || !ds.pb || navigator.onLine === false) return undefined;
        const read = (async () => {
            try {
                const { filter } = ds._appSettingsFilter(key);
                const rec = await ds.pb.collection('app_settings').getFirstListItem(filter, { requestKey: null });
                return rec && rec.value != null ? rec.value : null;
            } catch (e) {
                return e && e.status === 404 ? null : undefined;
            }
        })();
        const value = timeoutMs ? await Promise.race([read, sleep(timeoutMs).then(() => undefined)]) : await read;
        if (value !== undefined) writeCache(key, value);
        return value;
    }

    /** The server's copy when it answers within timeoutMs, otherwise this device's last copy. */
    async function readSetting(key, timeoutMs) {
        let value = await fetchSetting(key, timeoutMs);
        if (value === undefined) value = readCache(key);
        return value || null;
    }

    /** Resolves to the normalized hall code / start code setting. */
    async function loadSetting(timeoutMs) {
        return normalize(await readSetting(SETTING_KEY, timeoutMs));
    }

    /** Resolves to { enabled, mode } — the school-wide proctoring override. */
    async function loadProctoringPolicy(timeoutMs) {
        const value = await readSetting(POLICY_KEY, timeoutMs);
        const mode = value && (value.mode === 'strict' ? 'strict' : 'warn');
        return { enabled: !!(value && value.enabled), mode: mode || 'warn' };
    }

    async function saveProctoringPolicy(policy) {
        const value = {
            enabled: !!policy.enabled,
            mode: policy.mode === 'strict' ? 'strict' : 'warn',
            updatedAt: new Date().toISOString()
        };
        await window.dataService.saveAppSetting(POLICY_KEY, value);
        writeCache(POLICY_KEY, value);
        return value;
    }

    /**
     * Change part of the hall code setting: { on, paused, minGap, maxGap,
     * startCode }. Switching the checks on, resuming them or changing how
     * often they come starts a fresh timetable from this moment.
     */
    async function saveSetting(patch) {
        if (typeof patch === 'boolean') patch = { on: patch };
        // fetchSetting, not dataService.getAppSetting: that one answers
        // "undefined" both when there is no setting yet and when offline.
        const raw = await fetchSetting(SETTING_KEY, 10000);
        if (raw === undefined) throw new Error('Could not read the current setting.');
        const cur = normalize(raw);
        const next = Object.assign({}, cur, patch || {});
        const gap = clampGap(next.minGap, next.maxGap);
        next.minGap = gap[0];
        next.maxGap = gap[1];
        if (!next.on) next.paused = false;
        const restarted = (next.on && !cur.on) || (cur.paused && !next.paused) ||
            next.minGap !== cur.minGap || next.maxGap !== cur.maxGap;
        const value = {
            on: !!next.on,
            paused: !!next.paused,
            seed: cur.seed || newSeed(),
            minGap: next.minGap,
            maxGap: next.maxGap,
            activeSince: restarted ? now() : cur.activeSince,
            startCode: !!next.startCode,
            updatedAt: new Date().toISOString()
        };
        // For the installed v2.1.3 apps (see the header).
        value.enabled = value.on && !value.paused &&
            value.minGap === LEGACY_GAP[0] && value.maxGap === LEGACY_GAP[1];
        await window.dataService.saveAppSetting(SETTING_KEY, value);
        writeCache(SETTING_KEY, value);
        return normalize(value);
    }

    // ------------------------------------------------------------------
    // Offline fingerprints of the unlock and start codes, kept per device
    // (not per exam), so an exam opened later today with no internet can
    // still check them. One batch covers several hours.
    // ------------------------------------------------------------------
    function verifiersKey() {
        return 'cbt_hc_verifiers_' + schoolId();
    }

    function readVerifiers() {
        try {
            return JSON.parse(localStorage.getItem(verifiersKey()) || 'null');
        } catch (e) {
            return null;
        }
    }

    function lastKey(obj) {
        const keys = Object.keys(obj || {}).map(Number);
        return keys.length ? Math.max.apply(null, keys) : -Infinity;
    }

    let fetchingVerifiers = null;

    /** Top up the fingerprints when they run low. Cheap when they don't. */
    function refreshVerifiers(setting) {
        if (!setting || (!setting.on && !setting.startCode)) return Promise.resolve();
        if (fetchingVerifiers || navigator.onLine === false || !pb()) return fetchingVerifiers || Promise.resolve();
        const t = now();
        const v = readVerifiers();
        // The unlock code serves both: a paused exam, and opening an exam on a
        // computer with no internet (a generated start code can't be checked
        // offline).
        if (v && v.unlock && (lastKey(v.unlock) + 1) * UNLOCK_WINDOW_MS - t > 60 * 60 * 1000) return Promise.resolve();
        fetchingVerifiers = pb().send('/api/cbt/hall-check/verifiers', { method: 'GET', query: { want: 'unlock' }, requestKey: null })
            .then((r) => {
                // Each batch has its own salt, so it replaces the last one.
                try { localStorage.setItem(verifiersKey(), JSON.stringify(r)); } catch (e) { /* ignore */ }
            })
            .catch((e) => console.warn('[HallCheck] could not fetch offline fingerprints:', e))
            .finally(() => { fetchingVerifiers = null; });
        return fetchingVerifiers;
    }

    /**
     * Check an hourly unlock code on the device: any from the hour before
     * `from` until now. Resolves true/false, or null when this device has
     * nothing to check against.
     */
    function verifyLocally(code, from) {
        const v = readVerifiers();
        const items = v && v.unlock;
        if (!items) return null;
        const t = now();
        const windows = [];
        const first = Math.floor(Math.max(from || t, t - UNLOCK_LOOKBACK_MS) / UNLOCK_WINDOW_MS) - 1;
        for (let w = first; w <= Math.floor((t + 60000) / UNLOCK_WINDOW_MS); w++) windows.push(w);
        let known = false;
        for (const w of windows) {
            if (!items[w]) continue;
            known = true;
            const key = utf8(v.salt + ':u' + w);
            let h = code;
            for (let i = 0; i < (v.iterations || ITER); i++) h = hexOf(hmacSha256(key, utf8(h)));
            if (h === items[w]) return true;
        }
        return known ? false : null;
    }

    // ------------------------------------------------------------------
    // Styles
    // ------------------------------------------------------------------
    const ICONS = {
        shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>',
        back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>',
        expand: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>',
        clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
        lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
        eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>',
        wifi: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M1.42 9a16 16 0 0 1 21.16 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" y1="20" x2="12.01" y2="20"/></svg>',
        pause: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>',
        play: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 3 20 12 6 21 6 3"/></svg>',
        key: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/></svg>'
    };

    function injectStyles() {
        if (document.getElementById('hall-check-styles')) return;
        const css = `
        .hc-overlay { position: fixed; inset: 0; z-index: 2147483000; display: flex; align-items: center; justify-content: center;
            padding: 16px; background: rgba(15, 17, 23, 0.82); backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px);
            font-family: 'Nunito', 'Figtree', sans-serif; }
        .hc-card { width: 100%; max-width: 420px; background: var(--accent, #fff); color: var(--text-primary, #202124);
            border-radius: 20px; box-shadow: 0 16px 48px rgba(0,0,0,0.3); padding: 28px 24px 24px; text-align: center; }
        [data-theme="dark"] .hc-card, .dark .hc-card { background: var(--dm-surface-2, #22263A); }
        .hc-icon { width: 56px; height: 56px; margin: 0 auto 14px; border-radius: 50%; display: flex; align-items: center; justify-content: center;
            background: var(--primary-light, #E8F0FE); color: var(--primary, #1A73E8); }
        .hc-icon svg { width: 28px; height: 28px; }
        .hc-title { font-family: 'DM Sans', 'Plus Jakarta Sans', sans-serif; font-size: 1.35rem; font-weight: 700; margin: 0 0 8px; }
        .hc-text { margin: 0 0 18px; color: var(--text-secondary, #5F6368); font-size: 0.95rem; line-height: 1.5; }
        .hc-input { width: 100%; box-sizing: border-box; font-size: 2rem; letter-spacing: 0.45em; text-align: center; padding: 12px 0 12px 0.45em;
            border: 2px solid var(--border, #E0E0E0); border-radius: 14px; background: transparent; color: inherit;
            font-family: 'DM Sans', monospace; font-weight: 700; outline: none; }
        .hc-input:focus { border-color: var(--primary, #1A73E8); }
        .hc-error { min-height: 1.3em; margin: 10px 0 0; color: #EA4335; font-weight: 700; font-size: 0.9rem; }
        .hc-btn { margin-top: 14px; width: 100%; min-height: 48px; border: none; border-radius: 50px; background: var(--primary, #1A73E8);
            color: #fff; font-weight: 700; font-size: 1rem; cursor: pointer; font-family: inherit; }
        .hc-btn:active { transform: scale(0.97); }
        .hc-btn[disabled] { opacity: 0.5; cursor: default; }
        .hc-countdown { margin-top: 14px; font-size: 0.85rem; color: var(--text-secondary, #5F6368); }
        .hc-countdown strong { color: var(--text-primary, #202124); font-variant-numeric: tabular-nums; }
        .hc-countdown.is-urgent strong { color: #EA4335; }
        .hc-leave { margin-top: 6px; }

        .hc-admin { position: fixed; inset: 0; z-index: 10050; display: flex; flex-direction: column;
            background: var(--bg, #F8F9FA); color: var(--text-primary, #202124); font-family: 'Nunito', 'Figtree', sans-serif; }
        .hc-admin-top { height: 64px; flex: 0 0 auto; display: flex; align-items: center; gap: 12px; padding: 0 20px;
            background: var(--accent, #fff); border-bottom: 1px solid var(--border, #E0E0E0); }
        [data-theme="dark"] .hc-admin-top { background: var(--dm-surface, #1A1D27); }
        .hc-admin-top h2 { margin: 0; font-family: 'DM Sans', 'Plus Jakarta Sans', sans-serif; font-size: 1.15rem; font-weight: 700; flex: 1; }
        .hc-iconbtn { width: 44px; height: 44px; border-radius: 50%; border: none; display: inline-flex; align-items: center; justify-content: center;
            background: var(--bg, #F1F3F4); color: var(--text-secondary, #5F6368); cursor: pointer; }
        .hc-iconbtn:hover { background: var(--primary-light, #E8F0FE); color: var(--primary, #1A73E8); }
        .hc-iconbtn svg { width: 20px; height: 20px; }
        .hc-admin-body { flex: 1; overflow-y: auto; padding: 32px 20px; display: flex; flex-direction: column; align-items: center; gap: 24px; }
        .hc-switch-row { width: 100%; max-width: 640px; display: flex; align-items: center; justify-content: space-between; gap: 16px;
            padding: 18px 0; border-bottom: 1px solid var(--border, #E0E0E0); }
        .hc-switch-row strong { display: block; font-size: 1rem; }
        .hc-switch-row .hc-desc { display: block; color: var(--text-secondary, #5F6368); font-size: 0.85rem; margin-top: 4px; line-height: 1.45; }
        .hc-more { display: none; }
        .hc-switch { position: relative; flex: 0 0 auto; width: 52px; height: 30px; border-radius: 30px; border: none; cursor: pointer;
            background: var(--border, #DADCE0); transition: background 0.2s ease; }
        .hc-switch::after { content: ''; position: absolute; top: 3px; left: 3px; width: 24px; height: 24px; border-radius: 50%;
            background: #fff; box-shadow: 0 1px 3px rgba(0,0,0,0.25); transition: transform 0.2s ease; }
        .hc-switch[aria-checked="true"] { background: var(--primary, #1A73E8); }
        .hc-switch[aria-checked="true"]::after { transform: translateX(22px); }
        .hc-switch[disabled] { opacity: 0.5; cursor: default; }
        .hc-code-wrap { width: 100%; max-width: 640px; text-align: center; }
        .hc-label { font-size: 12px; text-transform: uppercase; letter-spacing: 0.12em; color: var(--text-secondary, #5F6368); font-weight: 700; }
        .hc-code { margin: 10px 0 6px; font-family: 'DM Sans', monospace; font-weight: 700; color: var(--primary, #1A73E8);
            font-size: clamp(3.5rem, 14vw, 9rem); letter-spacing: 0.08em; line-height: 1; font-variant-numeric: tabular-nums; }
        .hc-code.is-start { font-size: clamp(2.6rem, 9vw, 5.5rem); color: var(--text-primary, #202124); }
        .hc-bar { height: 6px; border-radius: 6px; background: var(--border, #E0E0E0); overflow: hidden; max-width: 420px; margin: 18px auto 8px; }
        .hc-bar > div { height: 100%; background: var(--primary, #1A73E8); transition: width 1s linear; }
        .hc-note { color: var(--text-secondary, #5F6368); font-size: 0.9rem; line-height: 1.55; max-width: 560px; margin: 0 auto; }
        .hc-note strong { color: var(--text-primary, #202124); font-variant-numeric: tabular-nums; }
        .hc-idle { text-align: center; color: var(--text-secondary, #5F6368); }
        .hc-idle svg { width: 40px; height: 40px; opacity: 0.6; }
        .hc-idle .hc-idle-title { font-family: 'DM Sans', 'Plus Jakarta Sans', sans-serif; font-size: 1.2rem; font-weight: 700;
            color: var(--text-primary, #202124); margin: 10px 0 6px; }
        .hc-idle .hc-next { font-size: 2.4rem; font-weight: 700; font-family: 'DM Sans', monospace; color: var(--text-primary, #202124);
            font-variant-numeric: tabular-nums; margin: 6px 0; }
        .hc-hint { width: 100%; max-width: 640px; display: flex; gap: 10px; align-items: flex-start; padding-top: 18px;
            border-top: 1px solid var(--border, #E0E0E0); color: var(--text-secondary, #5F6368); font-size: 0.85rem; line-height: 1.5; }
        .hc-hint svg { width: 18px; height: 18px; flex: 0 0 auto; margin-top: 1px; }
        .hc-icon.is-blocked { background: rgba(249, 171, 0, 0.16); color: #E37400; }
        .hc-section { width: 100%; max-width: 640px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.12em;
            color: var(--text-secondary, #5F6368); font-weight: 700; margin-bottom: -14px; }
        .hc-seg { display: inline-flex; flex-wrap: wrap; border: 1px solid var(--border, #E0E0E0); border-radius: 50px; padding: 3px; gap: 2px; margin-top: 10px;
            background: var(--accent, #fff); }
        [data-theme="dark"] .hc-seg { background: var(--dm-surface, #1A1D27); }
        .hc-seg button { border: none; background: none; border-radius: 50px; padding: 8px 16px; min-height: 36px; font-weight: 700;
            font-family: inherit; font-size: 0.85rem; color: var(--text-secondary, #5F6368); cursor: pointer; white-space: nowrap; }
        .hc-seg button[aria-pressed="true"] { background: var(--primary, #1A73E8); color: #fff; }
        .hc-seg button[disabled] { opacity: 0.5; cursor: default; }
        .hc-settings { width: 100%; max-width: 640px; display: flex; flex-direction: column; gap: 4px; margin-top: -10px; }
        .hc-setting-line { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; padding: 10px 0; }
        .hc-setting-line > span { font-weight: 700; font-size: 0.92rem; }
        .hc-setting-line .hc-seg { margin-top: 0; }
        .hc-custom { display: flex; align-items: center; justify-content: flex-end; gap: 8px; flex-wrap: wrap; font-size: 0.9rem;
            color: var(--text-secondary, #5F6368); }
        .hc-custom[hidden], .hc-settings[hidden] { display: none; }
        .hc-start-actions { display: flex; justify-content: center; align-items: center; gap: 20px; flex-wrap: wrap; margin-top: 14px; }
        .hc-ghost.hc-danger { color: #EA4335; }
        .hc-gen { width: auto; padding: 0 28px; }
        .hc-custom input { width: 64px; min-height: 40px; box-sizing: border-box; border: 1px solid var(--border, #E0E0E0); border-radius: 10px;
            padding: 6px 8px; text-align: center; font: inherit; font-weight: 700; color: var(--text-primary, #202124); background: var(--accent, #fff); }
        [data-theme="dark"] .hc-custom input { background: var(--dm-surface, #1A1D27); }
        .hc-outline { display: inline-flex; align-items: center; justify-content: center; gap: 8px; min-height: 40px; padding: 0 18px; border-radius: 50px;
            border: 1.5px solid var(--primary, #1A73E8); color: var(--primary, #1A73E8); background: var(--accent, #fff);
            font: inherit; font-weight: 700; font-size: 0.88rem; cursor: pointer; }
        [data-theme="dark"] .hc-outline { background: transparent; }
        .hc-outline svg { width: 15px; height: 15px; }
        .hc-outline.is-paused { background: var(--primary, #1A73E8); color: #fff; }
        .hc-outline[disabled] { opacity: 0.5; cursor: default; }
        .hc-unlock { width: 100%; max-width: 640px; text-align: center; padding-top: 18px; border-top: 1px solid var(--border, #E0E0E0); }
        .hc-unlock-code { font-family: 'DM Sans', monospace; font-size: 2.2rem; font-weight: 700; letter-spacing: 0.15em; margin: 6px 0; }
        .hc-ghost { display: inline-flex; align-items: center; gap: 6px; font-weight: 700; font-size: 14px; color: var(--primary, #1A73E8);
            background: none; border: none; cursor: pointer; padding: 8px 0; min-height: 44px; font-family: inherit; }
        .hc-ghost:hover { opacity: 0.75; }
        .hc-ghost svg { width: 16px; height: 16px; }
        .hc-admin:fullscreen .hc-switch-row, .hc-admin:fullscreen .hc-hint, .hc-admin:fullscreen .hc-section,
        .hc-admin:fullscreen .hc-unlock, .hc-admin:fullscreen .hc-settings, .hc-admin:fullscreen [data-hc="proctor"] { display: none; }
        @media (max-width: 768px) {
            .hc-admin-top { height: 56px; padding: 0 12px; }
            .hc-admin-body { padding: 20px 16px; }
            /* Phones: switch on the title's row, description cut to two lines
               with a More link. The text block's children join the row's grid. */
            .hc-switch-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: 12px; align-items: center; }
            .hc-switch-row > div { display: contents; }
            .hc-switch-row strong { grid-column: 1; grid-row: 1; }
            .hc-switch-row .hc-switch { grid-column: 2; grid-row: 1; }
            .hc-switch-row .hc-desc, .hc-switch-row .hc-more, .hc-switch-row .hc-seg { grid-column: 1 / -1; justify-self: start; }
            .hc-switch-row .hc-desc { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; margin-top: 6px; }
            .hc-switch-row.is-open .hc-desc { display: block; -webkit-line-clamp: unset; }
            .hc-more { display: inline-flex; align-items: center; min-height: 32px; padding: 0; border: none; background: none;
                color: var(--primary, #1A73E8); font-weight: 700; font-size: 0.85rem; font-family: inherit; cursor: pointer; }
            .hc-more[hidden] { display: none; }
            .hc-setting-line { flex-direction: column; align-items: stretch; gap: 8px; }
            .hc-setting-line .hc-seg { align-self: flex-start; }
            .hc-custom { justify-content: flex-start; }
        }`;
        const style = document.createElement('style');
        style.id = 'hall-check-styles';
        style.textContent = css;
        document.head.appendChild(style);
    }

    function fmtClock(ms) {
        const s = Math.max(0, Math.ceil(ms / 1000));
        return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
    }

    function fmtCode(code) {
        return code ? code.slice(0, 3) + ' ' + code.slice(3) : '';
    }

    function fmtTime(ms) {
        return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }

    // A short two-note chime when a round starts, so an invigilator who has
    // looked away knows to write the new code up. The page was opened with a
    // click, so browsers allow the audio.
    function chime() {
        try {
            const Ctx = window.AudioContext || window.webkitAudioContext;
            if (!Ctx) return;
            const ctx = new Ctx();
            [[880, 0], [1175, 0.18]].forEach(([f, at]) => {
                const o = ctx.createOscillator();
                const g = ctx.createGain();
                o.frequency.value = f;
                o.connect(g); g.connect(ctx.destination);
                g.gain.setValueAtTime(0.0001, ctx.currentTime + at);
                g.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + at + 0.02);
                g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + at + 0.35);
                o.start(ctx.currentTime + at);
                o.stop(ctx.currentTime + at + 0.4);
            });
            setTimeout(() => ctx.close && ctx.close(), 1200);
        } catch (e) { /* no audio — the screen still changes */ }
    }

    // ------------------------------------------------------------------
    // ADMIN — Exam Security page
    // ------------------------------------------------------------------
    let admin = null;

    function adminCodesKey() {
        return 'cbt_hall_codes_' + schoolId();
    }

    // The day's codes, fetched in one go and kept on this computer, so the
    // page keeps showing codes if its internet drops during the exam.
    async function fetchAdminCodes() {
        if (!admin || (!admin.setting.on && !admin.setting.startCode)) return;
        const t = now();
        const rounds = admin.setting.on && admin.setting.seed
            ? roundsBetween(ttOf(admin.setting), t - ROUND_MS, t + 18 * 3600 * 1000).slice(0, 300)
            : [];
        const query = { extra: '1' };
        if (rounds.length) query.rounds = rounds.join(',');
        const r = await pb().send('/api/cbt/hall-code', { method: 'GET', query, requestKey: null });
        if (!admin) return;
        Object.assign(admin.codes, r.codes || {});
        Object.assign(admin.unlock, r.unlock || {});
        // keep the last day only
        const cutoff = t - 24 * 3600 * 1000;
        Object.keys(admin.codes).forEach((k) => { if (Number(k) < cutoff) delete admin.codes[k]; });
        Object.keys(admin.unlock).forEach((k) => { if ((Number(k) + 1) * UNLOCK_WINDOW_MS < cutoff) delete admin.unlock[k]; });
        admin.fetchedUntil = Math.min(
            rounds.length ? rounds[rounds.length - 1] : Infinity,
            (lastKey(admin.unlock) + 1) * UNLOCK_WINDOW_MS
        );
        admin.fetchedTimetable = ttKey(admin.setting);
        try {
            localStorage.setItem(adminCodesKey(), JSON.stringify({ codes: admin.codes, unlock: admin.unlock }));
        } catch (e) { /* ignore */ }
    }

    function ttKey(s) {
        return [s.seed, s.minGap, s.maxGap, s.activeSince].join(':');
    }

    async function openAdminPanel() {
        injectStyles();
        closeAdminPanel();

        // Every device must agree on when a round starts — get the server's
        // clock before drawing anything.
        try {
            if (window.dataService && window.dataService.syncServerTime && navigator.onLine !== false) {
                await window.dataService.syncServerTime();
            }
        } catch (e) { /* use the last known offset */ }

        const el = document.createElement('div');
        el.className = 'hc-admin';
        el.setAttribute('role', 'dialog');
        el.setAttribute('aria-label', 'Exam Security');
        el.innerHTML = `
            <div class="hc-admin-top">
                <button type="button" class="hc-iconbtn" data-hc="close" aria-label="Back">${ICONS.back}</button>
                <h2>Exam Security</h2>
                <button type="button" class="hc-iconbtn" data-hc="full" aria-label="Full screen" title="Full screen (for a projector)">${ICONS.expand}</button>
            </div>
            <div class="hc-admin-body">
                <div class="hc-section">Proctoring</div>
                <div class="hc-switch-row" data-hc="proctor">
                    <div>
                        <strong>Proctor every exam</strong>
                        <span class="hc-desc">Overrides each exam's own setting while on. Warn records leaving the exam and warns the student; Strict submits the exam the second time they leave. Turn it off and every exam goes back to what its teacher chose.</span>
                        <button type="button" class="hc-more" data-hc="more" aria-expanded="false">More</button>
                        <div class="hc-seg" role="group" aria-label="Proctoring mode" data-hc="mode">
                            <button type="button" data-mode="warn" aria-pressed="true">Warn</button>
                            <button type="button" data-mode="strict" aria-pressed="false">Strict</button>
                        </div>
                    </div>
                    <button type="button" class="hc-switch" role="switch" aria-checked="false" data-hc="pswitch" aria-label="Proctor every exam"></button>
                </div>

                <div class="hc-section">Start code</div>
                <div class="hc-switch-row">
                    <div>
                        <strong>Require a start code</strong>
                        <span class="hc-desc">Students must type a start code when they open an exam, and again whenever they reopen it. Their timer only starts once it's accepted. You generate the code here when the hall is ready, and choose how long it works.</span>
                        <button type="button" class="hc-more" data-hc="more" aria-expanded="false">More</button>
                    </div>
                    <button type="button" class="hc-switch" role="switch" aria-checked="false" data-hc="sswitch" aria-label="Require a start code"></button>
                </div>
                <div class="hc-settings" data-hc="ssettings" hidden>
                    <div class="hc-setting-line">
                        <span>Each code lasts</span>
                        <div class="hc-seg" role="group" aria-label="How long a start code lasts" data-hc="slife">
                            ${START_LIFE_PRESETS.map((m) => `<button type="button" data-life="${m}" aria-pressed="false">${m} min</button>`).join('')}
                            <button type="button" data-life="custom" aria-pressed="false">Custom</button>
                        </div>
                    </div>
                    <form class="hc-custom" data-hc="slifeform" hidden novalidate>
                        <label for="hc-life">Lasts</label>
                        <input id="hc-life" type="number" inputmode="numeric" min="2" max="180" data-hc="slifemin">
                        <span>minutes</span>
                        <button type="submit" class="hc-outline">Save</button>
                    </form>
                    <p class="hc-note" data-hc="slifenote" style="text-align:left;" hidden>Choosing how long a code lasts needs the latest server update. Until then each code lasts 10 minutes.</p>
                </div>
                <div data-hc="start" style="width:100%; display:flex; flex-direction:column; align-items:center;" hidden></div>

                <div class="hc-section">Hall code</div>
                <div class="hc-switch-row">
                    <div>
                        <strong>Require hall code during exams</strong>
                        <span class="hc-desc">Every student taking an exam is asked for the code at the same time. Online students who don't enter it within 5 minutes have their exam submitted and need a retake. Computers without internet are paused until you unlock them.</span>
                        <button type="button" class="hc-more" data-hc="more" aria-expanded="false">More</button>
                    </div>
                    <button type="button" class="hc-switch" role="switch" aria-checked="false" data-hc="switch" aria-label="Require hall code during exams"></button>
                </div>
                <div class="hc-settings" data-hc="settings" hidden>
                    <div class="hc-setting-line">
                        <span>Ask every</span>
                        <div class="hc-seg" role="group" aria-label="How often to ask" data-hc="gap">
                            ${PRESETS.map((p) => `<button type="button" data-gap="${p[0]}-${p[1]}" aria-pressed="false">${p[0]}&ndash;${p[1]} min</button>`).join('')}
                            <button type="button" data-gap="custom" aria-pressed="false">Custom</button>
                        </div>
                    </div>
                    <form class="hc-custom" data-hc="custom" hidden novalidate>
                        <label for="hc-gap-min">From</label>
                        <input id="hc-gap-min" type="number" inputmode="numeric" min="5" max="120" data-hc="gmin">
                        <label for="hc-gap-max">to</label>
                        <input id="hc-gap-max" type="number" inputmode="numeric" min="5" max="180" data-hc="gmax">
                        <span>minutes</span>
                        <button type="submit" class="hc-outline">Save</button>
                    </form>
                    <div class="hc-setting-line">
                        <span data-hc="pause-label">Checks are running</span>
                        <button type="button" class="hc-outline" data-hc="pause">${ICONS.pause} Pause checks</button>
                    </div>
                </div>
                <div data-hc="content" style="width:100%; display:flex; flex-direction:column; align-items:center; gap:24px;">
                    <p class="hc-note">Loading&hellip;</p>
                </div>
                <div class="hc-unlock" data-hc="unlock" hidden>
                    <div class="hc-label">Computer without internet?</div>
                    <p class="hc-note" style="margin-top:8px;">If a student's internet went off during a check, their exam is paused; and a computer with no internet can't check a start code. Either way, go to that computer and type the unlock code. Don't write it on the board.</p>
                    <div data-hc="unlock-area"></div>
                </div>
                <div class="hc-hint">${ICONS.wifi}<span>Keep this page open during exams &mdash; it chimes when a check starts. It downloads the day's codes when it opens, so it keeps working if this computer's internet drops.</span></div>
            </div>`;
        document.body.appendChild(el);
        admin = {
            el, setting: normalize(null), policy: { enabled: false, mode: 'warn' }, tick: null,
            codes: {}, unlock: {}, startCode: null, startLife: 10, lifeSupported: null, chimed: {}, view: '', startView: '', unlockHide: null
        };

        try {
            const cached = JSON.parse(localStorage.getItem(adminCodesKey()) || 'null');
            if (cached) {
                admin.codes = cached.codes || {};
                admin.unlock = cached.unlock || {};
            }
        } catch (e) { /* ignore */ }

        el.querySelector('[data-hc="close"]').onclick = closeAdminPanel;
        // Phones only (the link is hidden on wider screens): expand a clipped
        // description. Hidden when the text already fits in two lines.
        el.querySelectorAll('[data-hc="more"]').forEach((btn) => {
            const row = btn.closest('.hc-switch-row');
            const desc = row.querySelector('.hc-desc');
            btn.onclick = () => {
                const open = row.classList.toggle('is-open');
                btn.textContent = open ? 'Less' : 'More';
                btn.setAttribute('aria-expanded', open ? 'true' : 'false');
            };
            requestAnimationFrame(() => {
                if (getComputedStyle(btn).display !== 'none' && desc.scrollHeight <= desc.clientHeight + 1) btn.hidden = true;
            });
        });
        el.querySelector('[data-hc="full"]').onclick = () => {
            if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
            else if (el.requestFullscreen) el.requestFullscreen().catch(() => {});
        };

        const [setting, policy] = await Promise.all([
            loadSetting().catch(() => normalize(null)),
            loadProctoringPolicy().catch(() => ({ enabled: false, mode: 'warn' }))
        ]);
        if (!admin) return;
        admin.setting = setting;
        admin.policy = policy;
        renderPolicy();
        renderAdmin();
        wireAdminControls();
    }

    function saveFailed(e) {
        console.error('[ExamSecurity] could not save:', e);
        const msg = 'Could not save. Check your internet connection and try again.';
        if (window.Utils && Utils.showToast) Utils.showToast(msg, 'error');
        else alert(msg);
    }

    function wireAdminControls() {
        const el = admin.el;

        // Every hall code / start code control saves through here.
        const save = async (patch, controls) => {
            controls.forEach((b) => { b.disabled = true; });
            try {
                admin.setting = await saveSetting(patch);
                renderAdmin();
                return true;
            } catch (e) {
                saveFailed(e);
                return false;
            } finally {
                controls.forEach((b) => { b.disabled = false; });
            }
        };

        const sw = el.querySelector('[data-hc="switch"]');
        sw.onclick = () => save({ on: sw.getAttribute('aria-checked') !== 'true' }, [sw]);

        const ssw = el.querySelector('[data-hc="sswitch"]');
        ssw.onclick = () => save({ startCode: ssw.getAttribute('aria-checked') !== 'true' }, [ssw]);

        // How long a start code lasts. Saved on the server for the school and
        // applied to the live code too, so its countdown changes straight away.
        const lifeForm = el.querySelector('[data-hc="slifeform"]');
        const lifeButtons = [...el.querySelectorAll('[data-hc="slife"] button')];
        lifeButtons.forEach((b) => {
            b.onclick = () => {
                if (b.dataset.life === 'custom') {
                    lifeForm.hidden = false;
                    lifeForm.querySelector('[data-hc="slifemin"]').value = admin.startLife;
                    lifeButtons.forEach((x) => x.setAttribute('aria-pressed', x === b ? 'true' : 'false'));
                    lifeForm.querySelector('[data-hc="slifemin"]').focus();
                    return;
                }
                const m = Number(b.dataset.life);
                if (m === admin.startLife) return;
                startCodeAction('duration', null, m, lifeButtons);
            };
        });
        lifeForm.onsubmit = async (e) => {
            e.preventDefault();
            const m = Math.round(Number(lifeForm.querySelector('[data-hc="slifemin"]').value));
            if (!Number.isFinite(m) || m < 2 || m > 180) {
                const msg = 'A start code can last from 2 to 180 minutes.';
                if (window.Utils && Utils.showToast) Utils.showToast(msg, 'error'); else alert(msg);
                return;
            }
            await startCodeAction('duration', null, m, [...lifeForm.querySelectorAll('button, input'), ...lifeButtons]);
        };

        const pauseBtn = el.querySelector('[data-hc="pause"]');
        pauseBtn.onclick = () => save({ paused: !admin.setting.paused }, [pauseBtn]);

        const custom = el.querySelector('[data-hc="custom"]');
        const gapButtons = [...el.querySelectorAll('[data-hc="gap"] button')];
        gapButtons.forEach((b) => {
            b.onclick = () => {
                if (b.dataset.gap === 'custom') {
                    custom.hidden = false;
                    custom.querySelector('[data-hc="gmin"]').value = admin.setting.minGap;
                    custom.querySelector('[data-hc="gmax"]').value = admin.setting.maxGap;
                    gapButtons.forEach((x) => x.setAttribute('aria-pressed', x === b ? 'true' : 'false'));
                    custom.querySelector('[data-hc="gmin"]').focus();
                    return;
                }
                const [a, z] = b.dataset.gap.split('-').map(Number);
                if (a === admin.setting.minGap && z === admin.setting.maxGap) return;
                save({ minGap: a, maxGap: z }, gapButtons);
            };
        });
        custom.onsubmit = async (e) => {
            e.preventDefault();
            const a = Math.round(Number(custom.querySelector('[data-hc="gmin"]').value));
            const z = Math.round(Number(custom.querySelector('[data-hc="gmax"]').value));
            const bad = !Number.isFinite(a) || !Number.isFinite(z) || a < 5 || z < a || a > 120 || z > 180;
            if (bad) {
                const msg = 'Choose a gap of at least 5 minutes, with the second number not smaller than the first.';
                if (window.Utils && Utils.showToast) Utils.showToast(msg, 'error'); else alert(msg);
                return;
            }
            await save({ minGap: a, maxGap: z }, [...custom.querySelectorAll('button, input'), ...gapButtons]);
        };

        const psw = el.querySelector('[data-hc="pswitch"]');
        const savePolicy = async (next) => {
            const controls = [psw, ...el.querySelectorAll('[data-hc="mode"] button')];
            controls.forEach((b) => { b.disabled = true; });
            try {
                admin.policy = await saveProctoringPolicy(next);
                renderPolicy();
            } catch (e) {
                saveFailed(e);
            } finally {
                controls.forEach((b) => { b.disabled = false; });
            }
        };
        psw.onclick = () => savePolicy({ enabled: psw.getAttribute('aria-checked') !== 'true', mode: admin.policy.mode });
        el.querySelectorAll('[data-hc="mode"] button').forEach((b) => {
            b.onclick = () => {
                if (b.dataset.mode === admin.policy.mode) return;
                savePolicy({ enabled: admin.policy.enabled, mode: b.dataset.mode });
            };
        });
    }

    function renderPolicy() {
        if (!admin) return;
        const el = admin.el;
        el.querySelector('[data-hc="pswitch"]').setAttribute('aria-checked', admin.policy.enabled ? 'true' : 'false');
        el.querySelectorAll('[data-hc="mode"] button').forEach((b) => {
            b.setAttribute('aria-pressed', b.dataset.mode === admin.policy.mode ? 'true' : 'false');
        });
    }

    function renderAdmin() {
        if (!admin) return;
        const s = admin.setting;
        const el = admin.el;
        clearInterval(admin.tick);
        clearTimeout(admin.unlockHide);
        admin.view = '';
        admin.startView = '';

        el.querySelector('[data-hc="switch"]').setAttribute('aria-checked', s.on ? 'true' : 'false');
        el.querySelector('[data-hc="sswitch"]').setAttribute('aria-checked', s.startCode ? 'true' : 'false');
        el.querySelector('[data-hc="settings"]').hidden = !s.on;
        el.querySelector('[data-hc="unlock"]').hidden = !s.on && !s.startCode;
        el.querySelector('[data-hc="start"]').hidden = !s.startCode;
        el.querySelector('[data-hc="ssettings"]').hidden = !s.startCode;
        renderStartLife();

        // How often
        const preset = PRESETS.find((p) => p[0] === s.minGap && p[1] === s.maxGap);
        const custom = el.querySelector('[data-hc="custom"]');
        el.querySelectorAll('[data-hc="gap"] button').forEach((b) => {
            const on = preset ? b.dataset.gap === preset[0] + '-' + preset[1] : b.dataset.gap === 'custom';
            b.setAttribute('aria-pressed', on ? 'true' : 'false');
            if (b.dataset.gap === 'custom') b.innerHTML = preset ? 'Custom' : `Custom: ${s.minGap}&ndash;${s.maxGap} min`;
        });
        custom.hidden = true;

        // Pause
        const pauseBtn = el.querySelector('[data-hc="pause"]');
        pauseBtn.innerHTML = s.paused ? `${ICONS.play} Resume checks` : `${ICONS.pause} Pause checks`;
        pauseBtn.classList.toggle('is-paused', s.paused);
        el.querySelector('[data-hc="pause-label"]').textContent = s.paused ? 'Checks are paused' : 'Checks are running';

        if (s.on || s.startCode) renderUnlockHidden();
        if (s.startCode) loadStartCode();
        if (!s.on) {
            el.querySelector('[data-hc="content"]').innerHTML =
                `<p class="hc-note" style="text-align:center;">Hall code is off. Students can take exams from anywhere.<br>
                Turn it on before an exam starts so students who leave the hall can't finish it.</p>`;
        }
        if (!s.on && !s.startCode) return;

        fetchAdminCodes().catch((e) => console.warn('[HallCheck] could not load codes:', e));
        adminTick();
        admin.tick = setInterval(adminTick, 1000);
    }

    function renderUnlockHidden() {
        const area = admin.el.querySelector('[data-hc="unlock-area"]');
        area.innerHTML = `<button type="button" class="hc-ghost" data-hc="reveal">${ICONS.eye} Show unlock code</button>`;
        area.querySelector('[data-hc="reveal"]').onclick = () => {
            const t = now();
            const w = Math.floor(t / UNLOCK_WINDOW_MS);
            const code = admin.unlock[w];
            if (!code) {
                area.innerHTML = `<p class="hc-note">Couldn&rsquo;t load the unlock code &mdash; check this computer&rsquo;s internet. ` +
                    `<button type="button" class="hc-ghost" data-hc="reveal2">Back</button></p>`;
                area.querySelector('[data-hc="reveal2"]').onclick = renderUnlockHidden;
                fetchAdminCodes().catch(() => {});
                return;
            }
            area.innerHTML = `<div class="hc-unlock-code">${code}</div>
                <div class="hc-note">Unlocks any paused computer. Changes at ${fmtTime((w + 1) * UNLOCK_WINDOW_MS)}. Hides in 30 seconds.</div>`;
            clearTimeout(admin.unlockHide);
            admin.unlockHide = setTimeout(() => { if (admin) renderUnlockHidden(); }, 30000);
        };
    }

    function loadMissing() {
        if (admin.fetching || (admin.lastFail && Date.now() - admin.lastFail < 4000)) return;
        admin.fetching = true;
        fetchAdminCodes()
            .then(() => { if (admin) admin.lastFail = 0; })
            .catch((e) => {
                console.warn('[HallCheck] could not load the codes:', e);
                if (admin) admin.lastFail = Date.now();
            })
            .finally(() => { if (admin) admin.fetching = false; });
    }

    function adminTick() {
        if (!admin) return;
        const s = admin.setting;
        const t = now();

        // Top up the codes before they run out (the page may stay open all
        // day), and refetch when the timetable changes.
        if ((admin.fetchedUntil && admin.fetchedUntil - t < 2 * 3600 * 1000) ||
            (s.on && admin.fetchedTimetable && admin.fetchedTimetable !== ttKey(s))) {
            admin.fetchedUntil = 0;
            admin.fetchedTimetable = ttKey(s);
            loadMissing();
        }

        if (s.startCode) adminStartTick(t);
        if (s.on) adminHallTick(t);
    }

    // The admin's start code (server: /api/cbt/start-code). Re-read every 20 s
    // while shown, so two admin computers show the same code.
    async function loadStartCode() {
        if (!admin) return;
        admin.startPolledAt = Date.now();
        try {
            const r = await pb().send('/api/cbt/start-code', { method: 'GET', requestKey: null });
            if (!admin) return;
            admin.startCode = r && r.active ? { code: r.code, expiresAt: r.expiresAt, generatedAt: r.generatedAt } : null;
            admin.startFail = false;
            noteLifeSupport(r);
        } catch (e) {
            if (admin) admin.startFail = true;
        }
        if (admin) { admin.startView = ''; adminStartTick(now()); }
    }

    async function startCodeAction(action, btn, minutes, controls) {
        if (!admin) return;
        // A server without the length setting treats any action it doesn't
        // know as "generate" — so never send it 'duration'.
        if (action === 'duration' && admin.lifeSupported !== true) {
            renderStartLife();
            const msg = 'Choosing how long a code lasts needs the latest server update. Until then each code lasts 10 minutes.';
            if (window.Utils && Utils.showToast) Utils.showToast(msg, 'error'); else alert(msg);
            return;
        }
        const lock = controls || (btn ? [btn] : []);
        lock.forEach((b) => { b.disabled = true; });
        try {
            const body = { action, minutes: minutes || admin.startLife };
            const r = await pb().send('/api/cbt/start-code', { method: 'POST', body, requestKey: null });
            if (!admin) return;
            const wasLive = !!admin.startCode;
            admin.startCode = r && r.active ? { code: r.code, expiresAt: r.expiresAt, generatedAt: r.generatedAt } : null;
            admin.startEnded = action === 'cancel' ? 'cancelled'
                : (action === 'duration' && wasLive && !admin.startCode) ? 'expired' : '';
            admin.startView = '';
            noteLifeSupport(r, true);
            adminStartTick(now());
            if (controls) controls.forEach((b) => { if (b.isConnected) b.disabled = false; });
        } catch (e) {
            saveFailed(e);
            lock.forEach((b) => { if (b.isConnected) b.disabled = false; });
            if (controls) renderStartLife();
        }
    }

    // Only a server that has the length setting reports lifeMin. Without it,
    // codes last 10 minutes and the picker stays locked.
    function noteLifeSupport(r, force) {
        if (!admin || !r) return;
        const supported = r.lifeMin !== undefined && r.lifeMin !== null;
        const changed = admin.lifeSupported !== supported;
        admin.lifeSupported = supported;
        if (supported) setStartLife(r.lifeMin, force || changed);
        else setStartLife(10, true);
    }

    // The school's chosen length. Redrawn only when it changes, so a poll
    // doesn't undo a Custom box the admin is typing in.
    function setStartLife(m, force) {
        const v = Math.floor(Number(m));
        if (!admin || !Number.isFinite(v) || v < 2) return;
        if (v === admin.startLife && !force) return;
        admin.startLife = v;
        admin.startView = '';
        renderStartLife();
    }

    function renderStartLife() {
        if (!admin) return;
        const el = admin.el;
        const m = admin.startLife;
        const preset = START_LIFE_PRESETS.includes(m);
        el.querySelectorAll('[data-hc="slife"] button').forEach((b) => {
            const on = preset ? b.dataset.life === String(m) : b.dataset.life === 'custom';
            b.setAttribute('aria-pressed', on ? 'true' : 'false');
            if (b.dataset.life === 'custom') b.textContent = preset ? 'Custom' : `Custom: ${m} min`;
            b.disabled = admin.lifeSupported !== true;
        });
        el.querySelector('[data-hc="slifeform"]').hidden = true;
        el.querySelector('[data-hc="slifenote"]').hidden = admin.lifeSupported !== false;
    }

    function adminStartTick(t) {
        const box = admin.el.querySelector('[data-hc="start"]');
        if (Date.now() - (admin.startPolledAt || 0) > 20000) loadStartCode();
        const sc = admin.startCode;
        const live = sc && t < sc.expiresAt;
        if (sc && !live) { admin.startCode = null; admin.startEnded = 'expired'; }

        const view = live ? 'live:' + sc.code : 'none:' + (admin.startEnded || '') + (admin.startFail ? ':fail' : '');
        if (admin.startView !== view) {
            admin.startView = view;
            if (live) {
                box.innerHTML = `
                    <div class="hc-code-wrap">
                        <div class="hc-label">Start code &mdash; for students opening an exam</div>
                        <div class="hc-code is-start">${fmtCode(sc.code)}</div>
                        <div class="hc-bar"><div data-hc="sbar" style="width:100%"></div></div>
                        <div class="hc-note">Works for <strong data-hc="sleft">--</strong> more. Students who open an exam after that need a new code.</div>
                        <div class="hc-start-actions">
                            <button type="button" class="hc-outline" data-hc="sgen">Generate new code</button>
                            <button type="button" class="hc-ghost hc-danger" data-hc="scancel">Cancel code</button>
                        </div>
                    </div>`;
                box.querySelector('[data-hc="sgen"]').onclick = (e) => startCodeAction('generate', e.currentTarget);
                box.querySelector('[data-hc="scancel"]').onclick = (e) => startCodeAction('cancel', e.currentTarget);
            } else {
                const why = admin.startFail
                    ? 'Couldn&rsquo;t reach the server &mdash; check this computer&rsquo;s internet.'
                    : admin.startEnded === 'expired' ? 'The last start code has expired.'
                    : admin.startEnded === 'cancelled' ? 'The start code was cancelled.'
                    : 'No start code is active.';
                box.innerHTML = `
                    <div class="hc-code-wrap">
                        <div class="hc-label">Start code</div>
                        <p class="hc-note" style="margin:10px auto 14px;">${why} Students can&rsquo;t start an exam until you generate one. It works for ${admin.startLife} minute${admin.startLife === 1 ? '' : 's'}.</p>
                        <button type="button" class="hc-btn hc-gen" data-hc="sgen">Generate start code</button>
                    </div>`;
                box.querySelector('[data-hc="sgen"]').onclick = (e) => startCodeAction('generate', e.currentTarget);
            }
        }
        if (live) {
            const left = sc.expiresAt - t;
            const l = box.querySelector('[data-hc="sleft"]');
            const bar = box.querySelector('[data-hc="sbar"]');
            if (l) l.textContent = fmtClock(left);
            const span = (sc.generatedAt && sc.expiresAt > sc.generatedAt) ? sc.expiresAt - sc.generatedAt : admin.startLife * 60000;
            if (bar) bar.style.width = Math.min(100, left / span * 100).toFixed(1) + '%';
        }
    }

    function adminHallTick(t) {
        const s = admin.setting;
        const content = admin.el.querySelector('[data-hc="content"]');

        if (s.paused) {
            if (admin.view !== 'paused') {
                admin.view = 'paused';
                content.innerHTML = `
                    <div class="hc-idle">
                        ${ICONS.pause}
                        <div class="hc-idle-title">Hall checks are paused</div>
                        <div class="hc-note">No student is asked for the hall code until you resume.${s.startCode ? ' The start code still works as normal.' : ''}</div>
                    </div>`;
            }
            return;
        }

        const tt = ttOf(s);
        const cur = roundAt(tt, t);
        if (!cur) {
            const next = nextRound(tt, t);
            if (admin.view !== 'idle') {
                admin.view = 'idle';
                content.innerHTML = `
                    <div class="hc-idle">
                        ${ICONS.clock}
                        <div class="hc-idle-title">No hall check right now</div>
                        <div class="hc-note">The code appears here when students are asked for it. Next check in</div>
                        <div class="hc-next" data-hc="next">--:--</div>
                    </div>`;
            }
            const n = content.querySelector('[data-hc="next"]');
            if (n && next) n.textContent = fmtClock(next.start - t);
            return;
        }

        const viewKey = 'round:' + cur.start;
        if (admin.view !== viewKey) {
            admin.view = viewKey;
            content.innerHTML = `
                <div class="hc-code-wrap">
                    <div class="hc-label">Hall code &mdash; write this on the board</div>
                    <div class="hc-code" data-hc="code">&middot;&middot;&middot; &middot;&middot;&middot;</div>
                    <div class="hc-bar"><div data-hc="bar" style="width:100%"></div></div>
                    <div class="hc-note" data-hc="status">Students have <strong data-hc="left">--</strong> to enter it. The same code works for every student until then.</div>
                </div>`;
            if (!admin.chimed[cur.start]) { admin.chimed[cur.start] = true; chime(); }
        }

        const left = cur.end - t;
        const bar = content.querySelector('[data-hc="bar"]');
        const leftEl = content.querySelector('[data-hc="left"]');
        if (bar) bar.style.width = (left / ROUND_MS * 100).toFixed(1) + '%';
        if (leftEl) leftEl.textContent = fmtClock(left);

        const c = admin.codes[cur.start];
        if (c) {
            content.querySelector('[data-hc="code"]').textContent = fmtCode(c.code);
        } else {
            loadMissing();
            const st = content.querySelector('[data-hc="status"]');
            if (admin.lastFail && st) st.innerHTML = 'Couldn&rsquo;t load the code &mdash; check this computer&rsquo;s internet. Retrying&hellip;';
        }
    }

    function closeAdminPanel() {
        if (admin) { clearInterval(admin.tick); clearTimeout(admin.unlockHide); }
        if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
        if (admin && admin.el) admin.el.remove();
        admin = null;
    }

    // ------------------------------------------------------------------
    // STUDENT — shared pieces
    // ------------------------------------------------------------------
    function stateKey(examId, userId) {
        return 'cbt_hall_state_' + examId + '_' + userId;
    }

    function loadState(examId, userId) {
        try {
            const raw = localStorage.getItem(stateKey(examId, userId));
            return raw ? JSON.parse(raw) : null;
        } catch (e) {
            return null;
        }
    }

    function writeState(examId, userId, state) {
        try { localStorage.setItem(stateKey(examId, userId), JSON.stringify(state)); } catch (e) { /* ignore */ }
    }

    function freshState(t) {
        return { attemptStart: t, coveredUntil: 0, passed: [], blocked: null, forfeited: null, events: [], counts: {} };
    }

    function tidyState(state) {
        state.passed = state.passed || [];
        state.events = state.events || [];
        state.counts = state.counts || {};
        delete state.verifiers; // v2.1.3 kept them per attempt
        return state;
    }

    function pushEvent(state, type, round) {
        const at = new Date(now()).toISOString();
        state.events.push(round ? { type, at, round: new Date(round).toISOString() } : { type, at });
        if (state.events.length > MAX_EVENTS) state.events.splice(0, state.events.length - MAX_EVENTS);
        state.counts[type] = (state.counts[type] || 0) + 1;
    }

    function card(icon, iconClass, title, text, label, button, footer) {
        return `
            <form class="hc-card" autocomplete="off" novalidate>
                <div class="hc-icon ${iconClass}">${icon}</div>
                <h2 class="hc-title">${title}</h2>
                <p class="hc-text">${text}</p>
                <input class="hc-input" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="6" aria-label="${label}" data-hc="input">
                <p class="hc-error" data-hc="error" aria-live="polite"></p>
                <button type="submit" class="hc-btn" data-hc="btn">${button}</button>
                ${footer || ''}
            </form>`;
    }

    function buildOverlay(html) {
        const el = document.createElement('div');
        el.className = 'hc-overlay';
        el.setAttribute('role', 'dialog');
        el.setAttribute('aria-modal', 'true');
        el.innerHTML = html;
        document.body.appendChild(el);
        const input = el.querySelector('[data-hc="input"]');
        const err = el.querySelector('[data-hc="error"]');
        input.addEventListener('input', () => { input.value = cleanDigits(input.value); err.textContent = ''; });
        setTimeout(() => input.focus(), 50);
        return { el, input, err, btn: el.querySelector('[data-hc="btn"]'), form: el.querySelector('form') };
    }

    // ------------------------------------------------------------------
    // STUDENT — the start code, asked when the exam page opens
    // ------------------------------------------------------------------
    /**
     * Resolves once the student has entered the start code — straight away
     * when the school doesn't use one. The caller starts the timer after.
     * onLeave() is called if the student chooses to go back instead.
     */
    async function requireStartCode({ examId, userId, onLeave }) {
        let setting;
        try {
            setting = await loadSetting(4000);
        } catch (e) {
            setting = normalize(null);
        }
        if (!setting.startCode) return false;
        injectStyles();
        refreshVerifiers(setting);

        return new Promise((resolve) => {
            const ui = buildOverlay(card(ICONS.key, '', 'Start code',
                'Enter the code to start this exam. Your invigilator will give it to you. Your timer starts once the code is accepted.',
                'Start code', 'Start exam',
                `<button type="button" class="hc-ghost hc-leave" data-hc="leave">${ICONS.back} Back to dashboard</button>`));
            const leave = ui.el.querySelector('[data-hc="leave"]');
            leave.onclick = () => { if (typeof onLeave === 'function') onLeave(); };

            let wrong = 0;
            let coolUntil = 0;
            ui.form.onsubmit = async (e) => {
                e.preventDefault();
                if (ui.btn.disabled || Date.now() < coolUntil) return;
                const code = cleanDigits(ui.input.value);
                if (code.length !== 6) { ui.err.textContent = 'Enter all 6 digits.'; return; }
                ui.btn.disabled = true;
                ui.btn.textContent = 'Checking…';
                let res = 'offline';
                try {
                    if (navigator.onLine !== false) {
                        try {
                            const r = await pb().send('/api/cbt/hall-check/verify', {
                                method: 'POST', body: { kind: 'start', code }, requestKey: null
                            });
                            res = r && r.ok ? 'ok' : (r && (r.reason === 'too_many' || r.reason === 'no_code') ? r.reason : 'wrong');
                        } catch (err) {
                            res = 'offline';
                        }
                    }
                    if (res === 'offline') {
                        // No internet: only the invigilator's unlock code can be checked here.
                        res = verifyLocally(code, now()) === true ? 'ok' : 'offline';
                    }
                    if (res === 'ok') {
                        // The student has just proved they are in the hall: that
                        // covers any hall check missed while the exam was closed.
                        const t = now();
                        const state = tidyState(loadState(examId, userId) || freshState(t));
                        state.coveredUntil = t;
                        state.blocked = null;
                        pushEvent(state, 'start_code');
                        writeState(examId, userId, state);
                        ui.el.remove();
                        resolve(true);
                        return;
                    }
                    ui.input.value = '';
                    if (res === 'offline') {
                        ui.err.textContent = readVerifiers()
                            ? 'No internet, so the start code can’t be checked. Ask the invigilator to type the unlock code.'
                            : 'No internet, and this computer has no copy of today’s codes. Connect to the internet to start.';
                    } else if (res === 'no_code') {
                        ui.err.textContent = 'There is no start code right now. Ask the invigilator for a new one.';
                    } else if (res === 'too_many' || ++wrong >= 5) {
                        wrong = 0;
                        coolUntil = Date.now() + 30000;
                        ui.err.textContent = 'Too many wrong codes. Try again in 30 seconds.';
                        setTimeout(() => { if (ui.err.isConnected) ui.err.textContent = ''; }, 30000);
                    } else {
                        ui.err.textContent = 'That code is not right. Check with the invigilator and try again.';
                    }
                    ui.input.focus();
                } finally {
                    if (ui.btn.isConnected) { ui.btn.disabled = false; ui.btn.textContent = 'Start exam'; }
                }
            };
        });
    }

    // ------------------------------------------------------------------
    // STUDENT — hall checks during the exam
    // ------------------------------------------------------------------
    let run = null;
    let lastSummary = null;

    function saveState() {
        if (run) writeState(run.examId, run.userId, run.state);
    }

    function log(type, round) {
        if (!run) return;
        pushEvent(run.state, type, round);
        saveState();
    }

    // Rounds this attempt has to answer begin at the later of: the start of
    // the attempt, the last unlock / start code, and the current timetable.
    function answerFrom() {
        return Math.max(run.state.attemptStart, run.state.coveredUntil || 0, run.tt.activeSince || 0);
    }

    function isPassed(start) {
        return run.state.passed.indexOf(start) !== -1;
    }

    function nextPollAt() {
        return now() + POLL_MIN_MS + Math.floor(Math.random() * POLL_SPREAD_MS);
    }

    /**
     * Watch for rounds for as long as the exam page is open. Keeps watching
     * when hall code is off or paused, re-reading the setting every 2–3
     * minutes, so switching it on, pausing, resuming or changing the interval
     * reaches students already in an exam. Resolves true when checks are
     * running right now. onForfeit({ reason, events }) is called once when an
     * online student's round ends unanswered; the caller submits.
     */
    async function startForExam({ examId, userId, onForfeit }) {
        stop();
        let setting;
        try {
            setting = await loadSetting(4000);
        } catch (e) {
            setting = normalize(null);
        }
        injectStyles();
        const state = tidyState(loadState(examId, userId) || freshState(now()));
        run = {
            examId, userId, state, onForfeit,
            setting, tt: ttOf(setting),
            timer: null, overlay: null, overlayKind: null, shownFor: null, watched: {}, ending: null,
            prechecked: {}, nextPoll: nextPollAt(), polling: false,
            // each device re-reads the setting at its own moment before a round
            precheckLead: 10000 + Math.floor(Math.random() * 50000)
        };
        saveState();

        if (state.forfeited) {
            fireForfeit(state.forfeited.round, true);
            return true;
        }
        refreshVerifiers(setting);
        run.timer = setInterval(tick, 1000);
        tick();
        return setting.enabled;
    }

    function applySetting(s) {
        if (!run) return;
        const was = run.setting;
        run.setting = s;
        run.tt = ttOf(s);
        if (!s.on && run.state.blocked) {
            // Switched off: nothing to enforce any more.
            run.state.blocked = null;
            log('released_off');
        }
        if (s.enabled && !was.enabled) console.log('🛡️ Hall check: on for this school');
        if (!s.enabled && was.enabled) console.log('[HallCheck] ' + (s.on ? 'paused' : 'turned off') + ' by the admin');
        refreshVerifiers(s);
    }

    function poll() {
        if (!run || run.polling) return;
        run.polling = true;
        fetchSetting(SETTING_KEY, 8000)
            .then((v) => { if (run && v !== undefined) applySetting(normalize(v)); })
            .catch(() => { /* offline — carry on with what we have */ })
            .finally(() => { if (run) { run.polling = false; run.nextPoll = nextPollAt(); } });
    }

    function tick() {
        if (!run || run.state.forfeited || run.ending) return;
        const t = now();
        if (t >= run.nextPoll) poll();

        const s = run.setting;
        if (!s.on) {
            if (run.overlay) removeOverlay();
            return;
        }
        if (run.state.blocked) {
            if (run.overlayKind !== 'blocked') showBlocked();
            return;
        }
        if (!s.enabled) {
            // Paused: a check on screen is called off.
            if (run.overlay) removeOverlay();
            return;
        }
        const tt = run.tt;

        // A round that has ended unanswered.
        const missed = endedRounds(tt, answerFrom(), t).filter((r) => !isPassed(r));
        if (missed.length) {
            const r = missed[0];
            if (run.watched[r]) settleMissedRound(r);
            else block(r, 'closed'); // came and went while the exam was closed or the device asleep
            return;
        }

        const cur = roundAt(tt, t);
        if (cur && cur.start >= answerFrom() && !isPassed(cur.start)) {
            if (run.shownFor !== cur.start) showPrompt(cur);
            const cd = run.overlay && run.overlay.querySelector('[data-hc="left"]');
            if (cd) {
                const left = cur.end - t;
                cd.textContent = fmtClock(left);
                cd.parentElement.classList.toggle('is-urgent', left < 60000);
            }
            return;
        }
        // Keep the box up in the few seconds between a round ending and the
        // check above picking it up.
        const pending = run.shownFor && !isPassed(run.shownFor);
        if (run.overlay && !pending) removeOverlay();

        // Shortly before the next round, re-read the setting so a pause or a
        // switch-off reaches this device in time.
        const next = nextRound(tt, t);
        if (next && !run.prechecked[next.start] && t >= next.start - run.precheckLead) {
            run.prechecked[next.start] = true;
            run.nextPoll = 0;
        }
    }

    /**
     * The box was on screen when the round ended. Ask the server for the
     * setting: no answer means no internet → pause, not forfeit. An answer
     * that says the checks were paused, switched off or re-timed (so this
     * round no longer exists) calls it off. Otherwise: forfeit.
     */
    function settleMissedRound(r) {
        run.ending = r;
        fetchSetting(SETTING_KEY, 8000).then((v) => {
            if (!run) return;
            run.ending = null;
            if (v === undefined) { block(r, 'offline'); return; }
            applySetting(normalize(v));
            if (!run.setting.enabled || !isRound(run.tt, r)) {
                if (!isPassed(r)) run.state.passed.push(r);
                log('called_off', r);
                removeOverlay();
                return;
            }
            fireForfeit(r, false);
        });
    }

    function removeOverlay() {
        if (run && run.overlay) run.overlay.remove();
        if (run) { run.overlay = null; run.overlayKind = null; run.shownFor = null; }
    }

    function mount(html, kind) {
        removeOverlay();
        const ui = buildOverlay(html);
        run.overlay = ui.el;
        run.overlayKind = kind;
        return ui;
    }

    function showPrompt(round) {
        if (run.state.asked !== round.start) {
            run.state.asked = round.start;
            log('asked', round.start);
        }
        const ui = mount(card(ICONS.shield, '', 'Hall check',
            'Enter the 6-digit hall code on the board. Your exam timer is still running.',
            'Hall code', 'Continue',
            `<div class="hc-countdown">If the code isn't entered in <strong data-hc="left">${fmtClock(round.end - now())}</strong> your exam will be submitted.</div>`), 'prompt');
        run.shownFor = round.start;
        // Remembered apart from shownFor (which clears with the box): this round
        // was on screen while the page was alive, so ending it unanswered is a
        // forfeit, not a closed exam.
        run.watched[round.start] = true;

        ui.form.onsubmit = async (e) => {
            e.preventDefault();
            if (!run || ui.btn.disabled) return;
            const code = cleanDigits(ui.input.value);
            if (code.length !== 6) { ui.err.textContent = 'Enter all 6 digits.'; return; }
            ui.btn.disabled = true;
            ui.btn.textContent = 'Checking…';
            try {
                const res = await checkCode(code, round.start, round.start);
                if (!run) return;
                if (res === 'ok') { pass(round.start); return; }
                log('wrong', round.start);
                ui.err.textContent = res === 'offline'
                    ? 'No internet, so the code can’t be checked. Stay put — if it doesn’t come back, the invigilator will unlock your exam.'
                    : res === 'too_many'
                        ? 'Too many wrong codes. Wait a moment, then check the board again.'
                        : 'That code is not right. Check the board and try again.';
                ui.input.value = '';
                ui.input.focus();
            } finally {
                if (ui.btn.isConnected) { ui.btn.disabled = false; ui.btn.textContent = 'Continue'; }
            }
        };
    }

    /**
     * Check a code typed into either box. Online: the server, which accepts the
     * running round's hall code or a recent unlock code. Offline: only an
     * unlock code can be checked, against the fingerprints on this device.
     * Resolves 'ok' | 'wrong' | 'too_many' | 'offline'.
     */
    async function checkCode(code, round, unlockFrom) {
        if (navigator.onLine !== false) {
            try {
                const cur = roundAt(run.tt, now());
                const r = await pb().send('/api/cbt/hall-check/verify', {
                    method: 'POST',
                    body: { kind: 'any', round: cur ? cur.start : round, from: unlockFrom, code },
                    requestKey: null
                });
                if (r && r.ok) return 'ok';
                return r && r.reason === 'too_many' ? 'too_many' : 'wrong';
            } catch (e) {
                // fall through to the offline check
            }
        }
        return verifyLocally(code, unlockFrom) === true ? 'ok' : 'offline';
    }

    function pass(round) {
        if (!isPassed(round)) run.state.passed.push(round);
        if (run.state.passed.length > 200) run.state.passed.splice(0, run.state.passed.length - 200);
        log('passed', round);
        removeOverlay();
    }

    function block(round, why) {
        run.state.blocked = { round, why, at: new Date(now()).toISOString() };
        log(why === 'offline' ? 'paused_offline' : 'paused_closed', round);
        showBlocked();
    }

    function showBlocked() {
        const b = run.state.blocked;
        const text = b.why === 'offline'
            ? 'This computer had no internet when the hall check ended, so your exam is paused. Ask the invigilator to type the unlock code. Your timer is still running.'
            : 'Your exam was closed during a hall check, so it is paused. Ask the invigilator to type the unlock code. Your timer is still running.';
        const ui = mount(card(ICONS.lock, 'is-blocked', 'Exam paused', text, 'Unlock code', 'Unlock',
            '<div class="hc-countdown">If a hall check is running and your internet is back, you can enter the hall code instead.</div>'), 'blocked');

        let wrong = 0;
        let coolUntil = 0;
        ui.form.onsubmit = async (e) => {
            e.preventDefault();
            if (!run || ui.btn.disabled) return;
            if (Date.now() < coolUntil) return;
            const code = cleanDigits(ui.input.value);
            if (code.length !== 6) { ui.err.textContent = 'Enter all 6 digits.'; return; }
            ui.btn.disabled = true;
            ui.btn.textContent = 'Checking…';
            try {
                const cur = run.setting.enabled ? roundAt(run.tt, now()) : null;
                const res = await checkCode(code, cur ? cur.start : b.round, b.round);
                if (!run) return;
                if (res === 'ok') {
                    run.state.blocked = null;
                    // Everything up to now is covered by the invigilator's unlock;
                    // a round still running counts as answered.
                    run.state.coveredUntil = now();
                    if (cur) run.state.passed.push(cur.start);
                    log('unlocked', b.round);
                    removeOverlay();
                    return;
                }
                wrong += 1;
                ui.input.value = '';
                if (res === 'offline' && !readVerifiers()) {
                    ui.err.textContent = 'This computer needs internet to check the code.';
                } else if (res === 'too_many' || wrong >= 5) {
                    wrong = 0;
                    coolUntil = Date.now() + 30000;
                    ui.err.textContent = 'Too many wrong codes. Try again in 30 seconds.';
                    setTimeout(() => { if (ui.err.isConnected) ui.err.textContent = ''; }, 30000);
                } else {
                    ui.err.textContent = 'That code is not right.';
                }
            } finally {
                if (ui.btn.isConnected) { ui.btn.disabled = false; ui.btn.textContent = 'Unlock'; }
            }
        };
    }

    function fireForfeit(round, already) {
        if (!run) return;
        if (!already) {
            run.state.forfeited = { round, at: new Date(now()).toISOString() };
            log('forfeited', round);
        }
        clearInterval(run.timer);
        removeOverlay();
        const cb = run.onForfeit;
        const events = (run.state.events || []).slice(-20);
        if (typeof cb === 'function') {
            try { cb({ reason: 'hall_code', round: new Date(round).toISOString(), events }); } catch (e) { console.error(e); }
        }
    }

    /** What happened during this attempt, for the result's flags. Null if checks never ran. */
    function summary() {
        if (!run) return lastSummary;
        const c = run.state.counts || {};
        return {
            asked: c.asked || 0,
            passed: c.passed || 0,
            wrong: c.wrong || 0,
            pausedOffline: c.paused_offline || 0,
            pausedClosed: c.paused_closed || 0,
            unlocked: c.unlocked || 0,
            calledOff: c.called_off || 0,
            startCodes: c.start_code || 0,
            pausedAtSubmit: !!run.state.blocked,
            forfeited: !!run.state.forfeited,
            events: (run.state.events || []).slice(-MAX_EVENTS)
        };
    }

    /** Stop watching and take any box down. State is kept until clearState(). */
    function stop() {
        if (!run) return;
        lastSummary = summary();
        clearInterval(run.timer);
        removeOverlay();
        run = null;
    }

    function clearState(examId, userId) {
        try { localStorage.removeItem(stateKey(examId, userId)); } catch (e) { /* ignore */ }
    }

    /** Student dashboard: keep this device's copy of the setting and offline fingerprints current. */
    async function prefetch() {
        const s = await loadSetting();
        await refreshVerifiers(s);
        return s;
    }

    window.HallCheck = {
        openAdminPanel,
        closeAdminPanel,
        loadSetting,
        saveSetting,
        loadProctoringPolicy,
        saveProctoringPolicy,
        prefetch,
        requireStartCode,
        startForExam,
        stop,
        summary,
        clearState,
        isActive: () => !!run,
        // for tests
        _roundAt: (s, t) => roundAt(ttOf(normalize(s)), t),
        _nextRound: (s, t) => nextRound(ttOf(normalize(s)), t),
        _endedRounds: (s, a, b) => endedRounds(ttOf(normalize(s)), a, b),
        _sha256: sha256,
        _verifyLocally: verifyLocally,
        _pollNow: () => { if (run) run.nextPoll = 0; }
    };
})();
