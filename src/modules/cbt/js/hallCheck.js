/**
 * Exam Security — the school-wide switches an admin controls (Settings > Exam
 * Security): Hall Code, and Proctoring for every exam.
 *
 * HALL CODE. WHY: students started an exam in the hall, walked out and
 * finished it on their phones. When it is on, every student taking any exam in
 * the school is asked for the same 6-digit hall code AT THE SAME MOMENT, every
 * 15–25 minutes. The invigilator reads it off the admin page and writes it on
 * the board; it is good for 5 minutes.
 *
 * The user's rules (2026-12-10):
 *   - Box on screen, computer ONLINE, 5 minutes run out → the attempt is
 *     forfeited: auto-submitted like a proctoring breach (answers and position
 *     kept, reason recorded) and only Grant Retake (teacher or admin) lets the
 *     student back in, continuing where they stopped.
 *   - Computer OFFLINE when the round ends, or the exam was CLOSED through a
 *     round (power cut, crash, or on purpose) → not forfeited, but BLOCKED: the
 *     exam stays covered until the invigilator types the round's unlock code on
 *     that computer (checked on the device, so it works with no internet), or
 *     the internet is back during a round and the student enters the hall code.
 *     A student outside the hall gains nothing: blocked is blocked.
 *   - The exam timer keeps running throughout.
 *   - A round that starts within a student's first 10 minutes is skipped.
 *
 * HOW: round times come from a public per-school seed (app_settings
 * "hall_check" → { enabled, seed }) and are computed on every device, so all
 * students get the box within seconds of each other without asking the
 * server. The codes are only ever computed by the server
 * (pb_hooks/hall_check.pb.js). For offline unlocks the device holds a slow,
 * salted fingerprint of each round's unlock code, never the code itself.
 *
 * PROCTORING: app_settings "proctoring_policy" → { enabled, mode }. While on,
 * every exam is proctored in that mode, whatever its teacher chose; while off,
 * each exam uses its own setting. Applied in takeExam.js.
 */
(function () {
    'use strict';

    const SETTING_KEY = 'hall_check';
    const POLICY_KEY = 'proctoring_policy';
    const UNLOCK_ITER = 1000;                // must match hall_check.pb.js
    const UNLOCK_LOOKBACK_MS = 6 * 60 * 60 * 1000;
    const ROUND_MS = 5 * 60 * 1000;          // a code is good for 5 minutes
    const MIN_GAP_MS = 15 * 60 * 1000;       // quiet time between rounds: 15–25 min
    const GAP_SPREAD_S = 10 * 60;            // + 0..600 s
    const SKIP_FIRST_MS = 10 * 60 * 1000;    // don't ask in a student's first 10 min
    const DAY_MS = 24 * 60 * 60 * 1000;
    const FORFEIT_GRACE_MS = 5 * 1000;       // the last tap in flight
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

    // ------------------------------------------------------------------
    // Time — always the server-synced clock, so every device agrees on when
    // a round starts.
    // ------------------------------------------------------------------
    function now() {
        try {
            const d = window.dataService && window.dataService.getTrustedNow && window.dataService.getTrustedNow();
            if (d && !isNaN(d.getTime())) return d.getTime();
        } catch (e) { /* fall through */ }
        return Date.now();
    }

    // ------------------------------------------------------------------
    // The round timetable. Restarts each UTC day so it never has to be
    // walked from the beginning of time; ~50 rounds a day, cached.
    // ------------------------------------------------------------------
    const dayCache = new Map();

    function roundsForDay(seed, day) {
        const key = seed + ':' + day;
        if (dayCache.has(key)) return dayCache.get(key);
        const starts = [];
        const gap = (i) => MIN_GAP_MS + (hashInt(seed, 'gap:' + day + ':' + i) % (GAP_SPREAD_S + 1)) * 1000;
        let t = day * DAY_MS + gap(0);
        let i = 1;
        while (t + ROUND_MS <= (day + 1) * DAY_MS) {
            starts.push(t);
            t += ROUND_MS + gap(i++);
        }
        if (dayCache.size > 6) dayCache.clear();
        dayCache.set(key, starts);
        return starts;
    }

    /** The round running at time t, or null. */
    function roundAt(seed, t) {
        const starts = roundsForDay(seed, Math.floor(t / DAY_MS));
        for (const s of starts) {
            if (s <= t && t < s + ROUND_MS) return { start: s, end: s + ROUND_MS };
            if (s > t) break;
        }
        return null;
    }

    /** The next round starting after time t. */
    function nextRound(seed, t) {
        const day = Math.floor(t / DAY_MS);
        for (let d = day; d <= day + 1; d++) {
            for (const s of roundsForDay(seed, d)) {
                if (s > t) return { start: s, end: s + ROUND_MS };
            }
        }
        return null;
    }

    /** Every round that has fully ended in (from, to]. */
    function endedRounds(seed, from, to) {
        const out = [];
        const firstDay = Math.floor(Math.max(0, from - ROUND_MS) / DAY_MS);
        const lastDay = Math.floor(to / DAY_MS);
        for (let d = firstDay; d <= lastDay && out.length < 400; d++) {
            for (const s of roundsForDay(seed, d)) {
                if (s >= from && s + ROUND_MS + FORFEIT_GRACE_MS <= to) out.push(s);
            }
        }
        return out;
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
    // The school setting. Cached per school so an exam opened while the
    // connection is down still knows the timetable (and still asks).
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
     * A school setting: the server's copy when it answers within timeoutMs,
     * otherwise the last copy this device saw.
     */
    async function readSetting(key, timeoutMs) {
        let value;
        if (window.dataService && window.dataService.getAppSetting && navigator.onLine !== false) {
            const read = window.dataService.getAppSetting(key);
            value = timeoutMs
                ? await Promise.race([read, new Promise((r) => setTimeout(() => r(undefined), timeoutMs))])
                : await read;
        }
        if (value === undefined) value = readCache(key);
        else writeCache(key, value);
        return value || null;
    }

    /** Resolves to { enabled, seed } for the hall code. */
    async function loadSetting(timeoutMs) {
        const value = await readSetting(SETTING_KEY, timeoutMs);
        return {
            enabled: !!(value && value.enabled && value.seed),
            seed: (value && value.seed) || ''
        };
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

    async function saveSetting(enabled) {
        const current = (await window.dataService.getAppSetting(SETTING_KEY)) || {};
        const value = {
            enabled: !!enabled,
            seed: current.seed || newSeed(),
            updatedAt: new Date().toISOString()
        };
        await window.dataService.saveAppSetting(SETTING_KEY, value);
        writeCache(SETTING_KEY, value);
        return value;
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
        wifi: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M1.42 9a16 16 0 0 1 21.16 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" y1="20" x2="12.01" y2="20"/></svg>'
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
        .hc-seg { display: inline-flex; border: 1px solid var(--border, #E0E0E0); border-radius: 50px; padding: 3px; gap: 2px; margin-top: 10px;
            background: var(--accent, #fff); }
        [data-theme="dark"] .hc-seg { background: var(--dm-surface, #1A1D27); }
        .hc-seg button { border: none; background: none; border-radius: 50px; padding: 8px 18px; min-height: 36px; font-weight: 700;
            font-family: inherit; font-size: 0.85rem; color: var(--text-secondary, #5F6368); cursor: pointer; }
        .hc-seg button[aria-pressed="true"] { background: var(--primary, #1A73E8); color: #fff; }
        .hc-seg button[disabled] { opacity: 0.5; cursor: default; }
        .hc-unlock { width: 100%; max-width: 640px; text-align: center; padding-top: 18px; border-top: 1px solid var(--border, #E0E0E0); }
        .hc-unlock-code { font-family: 'DM Sans', monospace; font-size: 2.2rem; font-weight: 700; letter-spacing: 0.15em; margin: 6px 0; }
        .hc-ghost { display: inline-flex; align-items: center; gap: 6px; font-weight: 700; font-size: 14px; color: var(--primary, #1A73E8);
            background: none; border: none; cursor: pointer; padding: 8px 0; min-height: 44px; font-family: inherit; }
        .hc-ghost:hover { opacity: 0.75; }
        .hc-ghost svg { width: 16px; height: 16px; }
        .hc-admin:fullscreen .hc-switch-row, .hc-admin:fullscreen .hc-hint, .hc-admin:fullscreen .hc-section,
        .hc-admin:fullscreen .hc-unlock, .hc-admin:fullscreen [data-hc="proctor"] { display: none; }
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


    function pause(ms) {
        return new Promise((r) => setTimeout(r, ms));
    }

    /** Can this device actually reach the server right now? (navigator.onLine lies on Wi-Fi with no internet.) */
    async function reachable() {
        if (navigator.onLine === false) return false;
        const base = pb() && String(pb().baseUrl || '').replace(/\/$/, '');
        if (!base) return false;
        const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = setTimeout(() => ctrl && ctrl.abort(), 5000);
        try {
            const r = await fetch(base + '/api/health', { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined });
            return r.ok;
        } catch (e) {
            return false;
        } finally {
            clearTimeout(timer);
        }
    }

    // Rounds whose start falls in [from, to].
    function roundsBetween(seed, from, to) {
        const out = [];
        for (let d = Math.floor(from / DAY_MS); d <= Math.floor(to / DAY_MS); d++) {
            for (const s of roundsForDay(seed, d)) if (s >= from && s <= to) out.push(s);
        }
        return out;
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
        if (!admin || !admin.setting.enabled) return;
        const t = now();
        const rounds = roundsBetween(admin.setting.seed, t - UNLOCK_LOOKBACK_MS, t + 18 * 3600 * 1000);
        if (!rounds.length) return;
        const r = await pb().send('/api/cbt/hall-code', { method: 'GET', query: { rounds: rounds.join(',') } });
        if (!admin) return;
        Object.assign(admin.codes, r.codes || {});
        // keep the last day only
        const cutoff = t - 24 * 3600 * 1000;
        Object.keys(admin.codes).forEach((k) => { if (Number(k) < cutoff) delete admin.codes[k]; });
        admin.fetchedUntil = rounds[rounds.length - 1];
        try { localStorage.setItem(adminCodesKey(), JSON.stringify({ seed: admin.setting.seed, codes: admin.codes })); } catch (e) { /* ignore */ }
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

                <div class="hc-section">Hall code</div>
                <div class="hc-switch-row">
                    <div>
                        <strong>Require hall code during exams</strong>
                        <span class="hc-desc">Every student taking an exam is asked for the code at the same time, every 15&ndash;25 minutes. Online students who don't enter it within 5 minutes have their exam submitted and need a retake. Computers without internet are paused until you unlock them.</span>
                        <button type="button" class="hc-more" data-hc="more" aria-expanded="false">More</button>
                    </div>
                    <button type="button" class="hc-switch" role="switch" aria-checked="false" data-hc="switch" aria-label="Require hall code during exams"></button>
                </div>
                <div data-hc="content" style="width:100%; display:flex; flex-direction:column; align-items:center; gap:24px;">
                    <p class="hc-note">Loading&hellip;</p>
                </div>
                <div class="hc-unlock" data-hc="unlock" hidden>
                    <div class="hc-label">Computer without internet?</div>
                    <p class="hc-note" style="margin-top:8px;">If a student's internet went off during a check, their exam is paused. Go to that computer and type the unlock code. Don't write it on the board.</p>
                    <div data-hc="unlock-area"></div>
                </div>
                <div class="hc-hint">${ICONS.wifi}<span>Keep this page open during exams &mdash; it chimes when a check starts. It downloads the day's codes when it opens, so it keeps working if this computer's internet drops.</span></div>
            </div>`;
        document.body.appendChild(el);
        admin = { el, setting: { enabled: false, seed: '' }, policy: { enabled: false, mode: 'warn' }, tick: null, codes: {}, chimed: {}, view: '', unlockHide: null };

        try {
            const cached = JSON.parse(localStorage.getItem(adminCodesKey()) || 'null');
            if (cached && cached.codes) admin.codes = cached.codes;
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
            loadSetting().catch(() => ({ enabled: false, seed: '' })),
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
        const sw = el.querySelector('[data-hc="switch"]');
        sw.onclick = async () => {
            if (!admin) return;
            const turnOn = sw.getAttribute('aria-checked') !== 'true';
            sw.disabled = true;
            try {
                const saved = await saveSetting(turnOn);
                admin.setting = { enabled: !!saved.enabled, seed: saved.seed };
                renderAdmin();
            } catch (e) {
                saveFailed(e);
            } finally {
                sw.disabled = false;
            }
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
        clearInterval(admin.tick);
        clearTimeout(admin.unlockHide);
        admin.view = '';
        const sw = admin.el.querySelector('[data-hc="switch"]');
        sw.setAttribute('aria-checked', admin.setting.enabled ? 'true' : 'false');
        const unlock = admin.el.querySelector('[data-hc="unlock"]');
        if (!admin.setting.enabled) {
            unlock.hidden = true;
            admin.el.querySelector('[data-hc="content"]').innerHTML =
                `<p class="hc-note" style="text-align:center;">Hall code is off. Students can take exams from anywhere.<br>
                Turn it on before an exam starts so students who leave the hall can't finish it.</p>`;
            return;
        }
        unlock.hidden = false;
        renderUnlockHidden();
        fetchAdminCodes().catch((e) => console.warn('[HallCheck] could not load codes:', e));
        adminTick();
        admin.tick = setInterval(adminTick, 1000);
    }

    // The unlock code for the round in progress, or the most recent one.
    function latestUnlock() {
        const t = now();
        const recent = roundsBetween(admin.setting.seed, t - UNLOCK_LOOKBACK_MS, t).pop();
        const c = recent && admin.codes[recent];
        return c ? { code: c.unlock, round: recent } : null;
    }

    function renderUnlockHidden() {
        const area = admin.el.querySelector('[data-hc="unlock-area"]');
        area.innerHTML = `<button type="button" class="hc-ghost" data-hc="reveal">${ICONS.eye} Show unlock code</button>`;
        area.querySelector('[data-hc="reveal"]').onclick = () => {
            const u = latestUnlock();
            if (!u) {
                area.innerHTML = `<p class="hc-note">No check has happened yet today, so no computer can be paused. ` +
                    `<button type="button" class="hc-ghost" data-hc="reveal2">Back</button></p>`;
                area.querySelector('[data-hc="reveal2"]').onclick = renderUnlockHidden;
                return;
            }
            area.innerHTML = `<div class="hc-unlock-code">${u.code}</div>
                <div class="hc-note">Unlocks any computer paused at or before the check at ${new Date(u.round).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}. Hides in 30 seconds.</div>`;
            clearTimeout(admin.unlockHide);
            admin.unlockHide = setTimeout(() => { if (admin) renderUnlockHidden(); }, 30000);
        };
    }

    function adminTick() {
        if (!admin || !admin.setting.enabled) return;
        const content = admin.el.querySelector('[data-hc="content"]');
        const seed = admin.setting.seed;
        const t = now();
        const cur = roundAt(seed, t);

        // Top up the codes before they run out (the page may stay open all day).
        if (admin.fetchedUntil && admin.fetchedUntil - t < 2 * 3600 * 1000 && !admin.topping) {
            admin.topping = true;
            fetchAdminCodes().catch(() => {}).finally(() => { if (admin) admin.topping = false; });
        }

        if (!cur) {
            const next = nextRound(seed, t);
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
        const codeEl = content.querySelector('[data-hc="code"]');
        if (c) {
            codeEl.textContent = c.code.slice(0, 3) + ' ' + c.code.slice(3);
        } else if (!admin.fetching && (!admin.lastFail || Date.now() - admin.lastFail > 4000)) {
            admin.fetching = true;
            fetchAdminCodes()
                .catch((e) => {
                    console.warn('[HallCheck] could not load the code:', e);
                    if (!admin) return;
                    admin.lastFail = Date.now();
                    const st = admin.el.querySelector('[data-hc="status"]');
                    if (st) st.innerHTML = 'Couldn’t load the code &mdash; check this computer’s internet. Retrying&hellip;';
                })
                .finally(() => { if (admin) admin.fetching = false; });
        }
    }

    function closeAdminPanel() {
        if (admin) { clearInterval(admin.tick); clearTimeout(admin.unlockHide); }
        if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
        if (admin && admin.el) admin.el.remove();
        admin = null;
    }

    // ------------------------------------------------------------------
    // STUDENT
    // ------------------------------------------------------------------
    let run = null;
    let lastSummary = null;

    function stateKey(examId, userId) {
        return 'cbt_hall_state_' + examId + '_' + userId;
    }

    function saveState() {
        if (!run) return;
        try { localStorage.setItem(stateKey(run.examId, run.userId), JSON.stringify(run.state)); } catch (e) { /* ignore */ }
    }

    function loadState(examId, userId) {
        try {
            const raw = localStorage.getItem(stateKey(examId, userId));
            return raw ? JSON.parse(raw) : null;
        } catch (e) {
            return null;
        }
    }

    function log(type, round) {
        if (!run) return;
        const ev = run.state.events;
        ev.push(round ? { type, at: new Date(now()).toISOString(), round: new Date(round).toISOString() }
                      : { type, at: new Date(now()).toISOString() });
        if (ev.length > MAX_EVENTS) ev.splice(0, ev.length - MAX_EVENTS);
        run.state.counts[type] = (run.state.counts[type] || 0) + 1;
        saveState();
    }

    // Rounds this attempt still has to answer begin here: 10 minutes into the
    // attempt, and after the last unlock.
    function answerFrom() {
        return Math.max(run.state.attemptStart + SKIP_FIRST_MS, run.state.coveredUntil || 0);
    }

    function isPassed(start) {
        return run.state.passed.indexOf(start) !== -1;
    }

    /**
     * Start watching for rounds. Resolves false (and does nothing) when the
     * school has hall code off. onForfeit({ reason, events }) is called once
     * when an online student's round ends unanswered; the caller submits.
     */
    async function startForExam({ examId, userId, onForfeit }) {
        stop();
        let setting;
        try {
            setting = await loadSetting(4000);
        } catch (e) {
            setting = { enabled: false };
        }
        if (!setting.enabled) return false;

        injectStyles();
        const t = now();
        const state = loadState(examId, userId) || {
            attemptStart: t,
            coveredUntil: 0,
            passed: [],
            blocked: null,
            forfeited: null,
            verifiers: null,
            events: [],
            counts: {}
        };
        state.passed = state.passed || [];
        state.events = state.events || [];
        state.counts = state.counts || {};
        run = { examId, userId, seed: setting.seed, state, timer: null, overlay: null, overlayKind: null, onForfeit, prechecked: {}, shownFor: null, watched: {}, ending: null };
        saveState();

        if (state.forfeited) {
            fireForfeit(state.forfeited.round, true);
            return true;
        }
        refreshVerifiers();
        run.timer = setInterval(tick, 1000);
        tick();
        return true;
    }

    // Fingerprints of upcoming unlock codes, so the invigilator can unlock this
    // computer with no internet. Fetched while online; covers the next few hours.
    async function refreshVerifiers() {
        if (!run || navigator.onLine === false) return;
        const v = run.state.verifiers;
        const t = now();
        if (v && v.until - t > 60 * 60 * 1000) return;
        const rounds = roundsBetween(run.seed, Math.max(run.state.attemptStart, t - UNLOCK_LOOKBACK_MS), t + 8 * 3600 * 1000).slice(0, 40);
        if (!rounds.length) return;
        try {
            const r = await pb().send('/api/cbt/hall-check/verifiers', { method: 'GET', query: { rounds: rounds.join(',') } });
            if (!run) return;
            // Each batch has its own salt, so it replaces the last one; it always
            // reaches back to the start of the attempt, so nothing is lost.
            run.state.verifiers = { salt: r.salt, iterations: r.iterations, items: r.items || {}, until: rounds[rounds.length - 1] };
            saveState();
        } catch (e) {
            console.warn('[HallCheck] could not fetch unlock fingerprints:', e);
        }
    }

    function hexOf(bytes) {
        let s = '';
        for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
        return s;
    }

    /** Check an unlock code on the device, against rounds in [from, now]. */
    function verifyUnlockLocally(code, from) {
        const v = run && run.state.verifiers;
        if (!v || !v.items) return null; // nothing to check against
        const t = now();
        const rounds = Object.keys(v.items).map(Number).filter((r) => r >= from - ROUND_MS && r <= t + 60000);
        for (const r of rounds) {
            let h = code;
            const key = utf8(v.salt + ':' + r);
            for (let i = 0; i < (v.iterations || UNLOCK_ITER); i++) h = hexOf(hmacSha256(key, utf8(h)));
            if (h === v.items[r]) return true;
        }
        return false;
    }

    function tick() {
        if (!run || run.state.forfeited || run.ending) return;
        const t = now();
        const seed = run.seed;

        if (run.state.blocked) {
            if (run.overlayKind !== 'blocked') showBlocked();
            return;
        }

        // A round that has ended unanswered.
        const missed = endedRounds(seed, answerFrom(), t).filter((s) => !isPassed(s));
        if (missed.length) {
            const r = missed[0];
            if (run.watched[r]) {
                // Box was on screen when it ended: forfeit if online, pause if not.
                run.ending = r;
                reachable().then((online) => {
                    if (!run) return;
                    run.ending = null;
                    if (online) fireForfeit(r, false);
                    else block(r, 'offline');
                });
            } else {
                // Came and went while the exam was closed or the device asleep.
                block(r, 'closed');
            }
            return;
        }

        const cur = roundAt(seed, t);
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
        // forfeit check above picking it up.
        const pending = run.shownFor && !isPassed(run.shownFor);
        if (run.overlay && !pending) removeOverlay();

        // Shortly before the next round, re-read the setting so a switch-off
        // reaches this device. Spread over 10–60 s per device so a full hall
        // doesn't hit the server in the same second. Fingerprints topped up too.
        const next = nextRound(seed, t);
        if (next && !run.prechecked[next.start] && navigator.onLine !== false) {
            if (!run.precheckAt || run.precheckAt.round !== next.start) {
                run.precheckAt = { round: next.start, at: next.start - (10000 + Math.floor(Math.random() * 50000)) };
            }
            if (t >= run.precheckAt.at) {
                run.prechecked[next.start] = true;
                loadSetting(8000).then((s) => {
                    if (!run) return;
                    if (!s.enabled) { console.log('[HallCheck] turned off by the admin'); stop(); return; }
                    if (s.seed && s.seed !== run.seed) run.seed = s.seed;
                }).catch(() => { /* offline — carry on */ });
                refreshVerifiers();
            }
        }
    }

    function removeOverlay() {
        if (run && run.overlay) run.overlay.remove();
        if (run) { run.overlay = null; run.overlayKind = null; run.shownFor = null; }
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

    function mount(html, kind) {
        removeOverlay();
        const el = document.createElement('div');
        el.className = 'hc-overlay';
        el.setAttribute('role', 'dialog');
        el.setAttribute('aria-modal', 'true');
        el.innerHTML = html;
        document.body.appendChild(el);
        run.overlay = el;
        run.overlayKind = kind;
        const input = el.querySelector('[data-hc="input"]');
        const err = el.querySelector('[data-hc="error"]');
        input.addEventListener('input', () => { input.value = cleanDigits(input.value); err.textContent = ''; });
        setTimeout(() => input.focus(), 50);
        return { el, input, err, btn: el.querySelector('[data-hc="btn"]'), form: el.querySelector('form') };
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
        const t = now();
        if (navigator.onLine !== false) {
            try {
                const rounds = roundsBetween(run.seed, Math.max(unlockFrom - ROUND_MS, t - UNLOCK_LOOKBACK_MS), t);
                const cur = roundAt(run.seed, t);
                const r = await pb().send('/api/cbt/hall-check/verify', {
                    method: 'POST',
                    body: { kind: 'any', round: cur ? cur.start : round, rounds, code }
                });
                if (r && r.ok) return 'ok';
                return r && r.reason === 'too_many' ? 'too_many' : 'wrong';
            } catch (e) {
                // fall through to the offline check
            }
        }
        const local = verifyUnlockLocally(code, unlockFrom);
        if (local === true) return 'ok';
        return 'offline';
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
                const cur = roundAt(run.seed, now());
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
                if (res === 'offline' && !(run.state.verifiers && run.state.verifiers.items)) {
                    ui.err.textContent = 'This computer needs internet to check the code.';
                } else if (res === 'too_many' || wrong >= 5) {
                    wrong = 0;
                    coolUntil = Date.now() + 30000;
                    ui.err.textContent = 'Too many wrong codes. Try again in 30 seconds.';
                    await pause(30000);
                    if (ui.err.isConnected) ui.err.textContent = '';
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

    window.HallCheck = {
        openAdminPanel,
        closeAdminPanel,
        loadSetting,
        saveSetting,
        loadProctoringPolicy,
        saveProctoringPolicy,
        startForExam,
        stop,
        summary,
        clearState,
        isActive: () => !!run,
        // for tests
        _roundAt: roundAt,
        _nextRound: nextRound,
        _endedRounds: endedRounds,
        _sha256: sha256
    };
})();
