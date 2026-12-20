/**
 * voiceInput.js — shared speech-to-text engine for the Voice Entry module.
 *
 * Two jobs:
 *   1. Listening: wraps the browser's SpeechRecognition (Chrome, Edge, Safari)
 *      so a feature only deals with "here is a phrase the teacher finished".
 *   2. Understanding: turns what the recogniser wrote into data. Recognisers
 *      format freely — "thirty" can arrive as "$30", "2B" as "to be", "4C" as
 *      "for see" — so nothing a feature receives is trusted as-is.
 *
 * Availability is two separate questions:
 *   isSupported() — can this device listen at all? False in the desktop
 *                   (Electron) and Android (Capacitor) apps, whose web views
 *                   have no working recogniser, and in Firefox.
 *   isEnabled()   — has this school's plan got the "voice_entry" module?
 * A mic button shows only when both are true.
 *
 * Classic script: exposes window.VoiceInput.
 */
(function (global) {
    'use strict';

    const MODULE_ID = 'voice_entry';
    const ENABLED_CACHE_KEY = 'cbt_voice_entry_enabled';
    const ENABLED_CACHE_MS = 10 * 60 * 1000;
    // Stop listening after this long without hearing anything usable, so a
    // forgotten mic doesn't stay on.
    const IDLE_STOP_MS = 45 * 1000;
    // Nigerian English first; switches to US English for the rest of the
    // page's life if the browser's speech service won't serve en-NG.
    let preferredLang = 'en-NG';

    // ── Words → numbers ─────────────────────────────────────────────────
    const UNITS = {
        zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
        ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
        seventeen: 17, eighteen: 18, nineteen: 19
    };
    const TENS = { twenty: 20, thirty: 30, forty: 40, fourty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
    // Sound-alikes that are only a number when an answer letter follows them:
    // "to be" → 2 B, "for see" → 4 C. On their own they're ordinary words.
    const WEAK_NUMBERS = { to: 2, too: 2, for: 4, fore: 4, won: 1, ate: 8, tree: 3, free: 3 };
    const ORDINALS = {
        first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10
    };

    // ── Words → answer letters ──────────────────────────────────────────
    const LETTERS = {
        a: 'A', ay: 'A', aye: 'A', eh: 'A', hey: 'A', ei: 'A', alpha: 'A', alfa: 'A',
        b: 'B', be: 'B', bee: 'B', bea: 'B', bi: 'B', bravo: 'B',
        c: 'C', see: 'C', sea: 'C', si: 'C', cee: 'C', charlie: 'C',
        d: 'D', dee: 'D', di: 'D', delta: 'D',
        e: 'E', ee: 'E', echo: 'E',
        f: 'F', ef: 'F', eff: 'F', foxtrot: 'F',
        g: 'G', gee: 'G', golf: 'G',
        h: 'H', hotel: 'H',
        t: 'T', tee: 'T', tea: 'T', true: 'T',
        false: 'F'
    };

    // Said between the parts that matter; never meaningful on their own.
    const FILLERS = new Set([
        'question', 'questions', 'number', 'numbers', 'no', 'num', 'q', 'option', 'options',
        'answer', 'answers', 'is', 'the', 'and', 'then', 'next', 'letter', 'its', 'it', 'ok',
        'okay', 'um', 'umm', 'uh', 'er', 'erm', 'so', 'comma', 'period', 'dot',
        'student', 'students', 'score', 'scores', 'mark', 'marks', 'point', 'points',
        'dollar', 'dollars', 'naira', 'percent', 'over', 'out', 'of'
    ]);

    function normaliseText(text) {
        return String(text || '')
            .toLowerCase()
            // "full stop" is punctuation said aloud, not the stop command
            .replace(/\bfull stop\b/g, ' ')
            .replace(/[’']/g, '')
            // "$30", "30.", "1-a", "1.a", "(b)" → plain words and numbers
            .replace(/[$₦£€%.,:;!?()\[\]{}"\/\\\-–—_]+/g, ' ')
            // "1a" → "1 a", "q12" → "q 12", "2nd" stays a number below
            .replace(/(\d+)(st|nd|rd|th)\b/g, '$1')
            .replace(/(\d)([a-z])/g, '$1 $2')
            .replace(/([a-z])(\d)/g, '$1 $2')
            .replace(/\s+/g, ' ')
            .trim();
    }

    function tokenize(text) {
        const norm = normaliseText(text);
        return norm ? norm.split(' ') : [];
    }

    /**
     * Read a number starting at tokens[i]. Handles digits ("21"), words
     * ("twenty one", "one hundred and five") and ordinals ("third").
     * Returns { value, next } or null. Weak sound-alikes are NOT read here.
     */
    function readNumber(tokens, i) {
        const tok = tokens[i];
        if (tok === undefined) return null;
        if (/^\d+$/.test(tok)) return { value: parseInt(tok, 10), next: i + 1 };
        if (ORDINALS[tok] !== undefined) return { value: ORDINALS[tok], next: i + 1 };

        let value = null;
        let j = i;
        if (TENS[tokens[j]] !== undefined) {
            value = TENS[tokens[j]];
            j += 1;
            if (UNITS[tokens[j]] !== undefined && UNITS[tokens[j]] > 0 && UNITS[tokens[j]] < 10) {
                value += UNITS[tokens[j]];
                j += 1;
            }
        } else if (UNITS[tokens[j]] !== undefined) {
            value = UNITS[tokens[j]];
            j += 1;
        } else {
            return null;
        }

        // "one hundred (and) five"
        if (tokens[j] === 'hundred') {
            value *= 100;
            j += 1;
            if (tokens[j] === 'and') j += 1;
            const rest = readNumber(tokens, j);
            if (rest && rest.value < 100) {
                value += rest.value;
                j = rest.next;
            }
        }
        return { value, next: j };
    }

    function isCommand(tokens, i) {
        const tok = tokens[i];
        if (tok === 'undo' || tok === 'scratch' || tok === 'delete' || tok === 'remove') return 'undo';
        if (tok === 'cancel' && tokens[i + 1] === 'that') return 'undo';
        if (tok === 'stop' || tok === 'finish' || tok === 'done') return 'stop';
        return null;
    }

    /**
     * Understand a spoken answer key.
     *   "1 a 2 b"             → [{num:1, answer:'A'}, {num:2, answer:'B'}]
     *   "question 3 option c" → [{num:3, answer:'C'}]
     *   "to be, for see"      → [{num:2, answer:'B'}, {num:4, answer:'C'}]
     *   "b c d"               → [{num:null, answer:'B'}, …]  (caller continues the count)
     *   "undo"                → [{command:'undo'}]
     *   "question 7"          → [{num:7, answer:null}]   (select it; next letter goes there)
     * Words that fit nowhere come back in `unclear` so the teacher can be told.
     */
    function parseAnswerKey(text) {
        const tokens = tokenize(text);
        const items = [];
        const unclear = [];
        let pendingNum = null;

        for (let i = 0; i < tokens.length; i++) {
            const tok = tokens[i];

            const cmd = isCommand(tokens, i);
            if (cmd) {
                if (cmd === 'undo' && tokens[i + 1] === 'that') i += 1;
                if (cmd === 'undo' && tokens[i + 1] === 'last') i += 1;
                items.push({ command: cmd });
                pendingNum = null;
                continue;
            }

            const num = readNumber(tokens, i);
            if (num) {
                if (pendingNum !== null) items.push({ num: pendingNum, answer: null }); // "question 7" alone = select it
                pendingNum = num.value;
                i = num.next - 1;
                continue;
            }

            // "to be" / "for see": a weak number only when a letter follows
            if (WEAK_NUMBERS[tok] !== undefined && LETTERS[tokens[i + 1]] && pendingNum === null) {
                pendingNum = WEAK_NUMBERS[tok];
                continue;
            }

            if (LETTERS[tok]) {
                // The article "a" in "a b" style runs is still the letter A;
                // a filler-led "is a" is too. Nothing to special-case.
                items.push({ num: pendingNum, answer: LETTERS[tok] });
                pendingNum = null;
                continue;
            }

            if (FILLERS.has(tok)) continue;
            unclear.push(tok);
        }

        if (pendingNum !== null) items.push({ num: pendingNum, answer: null }); // "question 7" alone = select it
        return { items, unclear };
    }

    /**
     * Pull every number out of a phrase, ignoring units and filler —
     * "student 1, $30" → [1, 30]; "thirty five marks" → [35].
     * Decimals spoken as "seven point five" or written "7.5" are kept.
     */
    function parseNumbers(text) {
        const raw = String(text || '').toLowerCase().replace(/(\d)\.(\d)/g, '$1 point $2');
        const tokens = tokenize(raw.replace(/\bpoint\b/g, ' pointmark '));
        const numbers = [];
        const unclear = [];
        let commands = [];

        for (let i = 0; i < tokens.length; i++) {
            const cmd = isCommand(tokens, i);
            if (cmd) { commands.push(cmd); continue; }
            const num = readNumber(tokens, i);
            if (num) {
                let value = num.value;
                i = num.next - 1;
                if (tokens[i + 1] === 'pointmark') {
                    const frac = readNumber(tokens, i + 2);
                    if (frac && /^\d+$/.test(String(frac.value))) {
                        value = parseFloat(value + '.' + frac.value);
                        i = frac.next - 1;
                    }
                }
                numbers.push(value);
                continue;
            }
            if (tokens[i] === 'pointmark' || FILLERS.has(tokens[i])) continue;
            unclear.push(tokens[i]);
        }
        return { numbers, unclear, commands };
    }

    // ── Availability ────────────────────────────────────────────────────
    function recognitionClass() {
        return global.SpeechRecognition || global.webkitSpeechRecognition || null;
    }

    function isSupported() {
        if (!recognitionClass()) return false;
        // Chromium builds without Google's speech service expose the API but
        // fail every attempt at once with a "network" error: the desktop app
        // (Electron), Brave, Opera and Vivaldi.
        const ua = navigator.userAgent || '';
        if (/Electron|OPR\/|Opera|Vivaldi/i.test(ua)) return false;
        if (navigator.brave) return false;
        // The Android app's web view has no recogniser either.
        try {
            if (global.Capacitor && typeof global.Capacitor.isNativePlatform === 'function' && global.Capacitor.isNativePlatform()) return false;
        } catch (_) { /* not the app */ }
        // Microphone access needs a secure page (https or localhost).
        if (global.isSecureContext === false) return false;
        return true;
    }

    function readEnabledCache(sv) {
        try {
            const cached = JSON.parse(sessionStorage.getItem(ENABLED_CACHE_KEY) || 'null');
            if (cached && cached.sv === sv && Date.now() - cached.at < ENABLED_CACHE_MS) return cached.enabled;
        } catch (_) { /* storage unavailable */ }
        return null;
    }

    function writeEnabledCache(sv, enabled) {
        try {
            sessionStorage.setItem(ENABLED_CACHE_KEY, JSON.stringify({ sv, enabled, at: Date.now() }));
        } catch (_) { /* storage unavailable */ }
    }

    function staticConfigEnabled() {
        try {
            return !!(global.__moduleLoader && global.__moduleLoader.isModuleEnabled(MODULE_ID));
        } catch (_) {
            return false;
        }
    }

    /**
     * Is Voice Entry part of this school's plan? Reads the school's tenant
     * record (modules_enabled), the same source the module pages use; falls
     * back to the static client config for schools without a tenant record.
     */
    async function isEnabled() {
        const ds = global.dataService;
        const user = ds && typeof ds.getCurrentUser === 'function' ? ds.getCurrentUser() : null;
        if (!user) return false;
        if (user.role === 'super_admin') return true;

        const sv = user.schoolVersion || '';
        if (!sv || !ds.pb) return staticConfigEnabled();

        const cached = readEnabledCache(sv);
        if (cached !== null) return cached;

        try {
            const record = await ds.pb.collection('tenants').getFirstListItem(
                ds.pb.filter('school_version = {:sv}', { sv }),
                { requestKey: null }
            );
            const status = String(record && record.status || '').toLowerCase();
            const modules = Array.isArray(record && record.modules_enabled) ? record.modules_enabled.map(String) : [];
            const enabled = status !== 'suspended' && modules.includes(MODULE_ID);
            writeEnabledCache(sv, enabled);
            return enabled;
        } catch (error) {
            const status = error && (error.status ?? error.statusCode);
            if (status === 404) {
                const enabled = staticConfigEnabled();
                writeEnabledCache(sv, enabled);
                return enabled;
            }
            // Offline or a hiccup: voice needs the network anyway, so stay hidden
            // this time without caching the answer.
            return false;
        }
    }

    // ── Listening ───────────────────────────────────────────────────────
    const ERROR_MESSAGES = {
        'not-allowed': 'Microphone access is blocked. Allow the microphone for this site in your browser settings, then try again.',
        'service-not-allowed': 'Voice input isn\'t available in this browser. Try Chrome or Edge.',
        'audio-capture': 'No microphone was found on this device.',
        // "network" means the browser couldn't reach its speech service — not
        // necessarily that the device is offline.
        'network': 'This browser couldn\'t reach its speech service. Voice works in Google Chrome or Microsoft Edge — please try one of those.',
        'network-offline': 'You\'re offline. Voice input needs an internet connection.'
    };

    /**
     * Start a listening session.
     *   onPhrase(alternatives) — a finished phrase; alternatives is an array of
     *                            the recogniser's guesses, best first
     *   onInterim(text)        — what is being heard right now (may change)
     *   onStateChange(state)   — 'listening' | 'stopped'
     *   onError(message)       — a problem the teacher needs to know about
     * Returns { stop() }. The session keeps listening across pauses until
     * stop() is called, an error ends it, or nothing is heard for a while.
     */
    function listen({ onPhrase, onInterim, onStateChange, onError } = {}) {
        const Recognition = recognitionClass();
        if (!Recognition || !isSupported()) {
            if (onError) onError('Voice input isn\'t available on this device. Try Chrome or Edge on the web app.');
            return { stop() {} };
        }

        let active = true;
        let lang = preferredLang;
        let recognizer = null;
        let idleTimer = null;
        let restartTimer = null;

        const setState = (state) => { if (onStateChange) onStateChange(state); };

        const finish = (message) => {
            if (!active) return;
            active = false;
            clearTimeout(idleTimer);
            clearTimeout(restartTimer);
            try { recognizer && recognizer.abort(); } catch (_) { /* already stopped */ }
            if (message && onError) onError(message);
            setState('stopped');
        };

        const resetIdle = () => {
            clearTimeout(idleTimer);
            idleTimer = setTimeout(() => finish('Stopped listening after a long pause. Tap the mic to carry on.'), IDLE_STOP_MS);
        };

        const startOnce = () => {
            if (!active) return;
            recognizer = new Recognition();
            recognizer.lang = lang;
            // One phrase per session, restarted on end: continuous mode repeats
            // earlier results on Android Chrome, which would apply answers twice.
            recognizer.continuous = false;
            recognizer.interimResults = true;
            recognizer.maxAlternatives = 3;

            recognizer.onresult = (event) => {
                for (let r = event.resultIndex; r < event.results.length; r++) {
                    const result = event.results[r];
                    if (result.isFinal) {
                        const alternatives = [];
                        for (let a = 0; a < result.length; a++) {
                            if (result[a] && result[a].transcript) alternatives.push(result[a].transcript);
                        }
                        if (onInterim) onInterim('');
                        if (alternatives.length && onPhrase) {
                            resetIdle();
                            onPhrase(alternatives);
                        }
                    } else if (onInterim && result[0]) {
                        onInterim(result[0].transcript);
                    }
                }
            };

            recognizer.onerror = (event) => {
                const code = event && event.error;
                if (code === 'no-speech' || code === 'aborted') return; // onend restarts
                // Nigerian English isn't served everywhere, and some Chrome
                // versions report that as a "network" failure rather than
                // language-not-supported. Fall back to US English once; onend
                // restarts the recogniser with it.
                if ((code === 'language-not-supported' || code === 'network') && lang !== 'en-US') {
                    lang = 'en-US';
                    preferredLang = 'en-US';
                    return;
                }
                if (code === 'network' && navigator.onLine === false) {
                    finish(ERROR_MESSAGES['network-offline']);
                    return;
                }
                finish(ERROR_MESSAGES[code] || 'Voice input stopped unexpectedly. Tap the mic to try again.');
            };

            recognizer.onend = () => {
                if (!active) return;
                restartTimer = setTimeout(() => {
                    try { startOnce(); } catch (_) { finish('Voice input stopped unexpectedly. Tap the mic to try again.'); }
                }, 120);
            };

            recognizer.start();
        };

        try {
            startOnce();
            resetIdle();
            setState('listening');
        } catch (_) {
            finish('Voice input couldn\'t start. Tap the mic to try again.');
        }

        return { stop: () => finish(null) };
    }

    // ── Scores: "student 1, 40, 20" ─────────────────────────────────────
    // "question" leads a row too: on the theory-marking screen the rows are
    // questions ("question 42, 7").
    const ROW_LEADERS = new Set(['student', 'students', 'number', 'no', 'num', 'row', 'pupil', 'candidate', 'question', 'q']);
    const THEORY_WORDS = new Set(['theory', 'theories', 'theorie', 'thiory', 'tiri']);
    const SCORE_FILLERS = new Set([
        'is', 'the', 'and', 'then', 'a', 'an', 'got', 'gets', 'get', 'has', 'have', 'had', 'scored', 'score', 'scores',
        'mark', 'marks', 'point', 'points', 'dollar', 'dollars', 'naira', 'percent', 'over', 'out', 'of',
        'ok', 'okay', 'um', 'umm', 'uh', 'er', 'erm', 'so', 'comma', 'period', 'dot', 'for', 'to', 'with', 'assessment'
    ]);

    /**
     * Understand spoken scores as an ordered list of steps, so the page can
     * work like a cursor over the student rows:
     *   "student 1, 1314"         → [row 1] [num 1314]
     *   "1520 1316 2020"          → [num 1520] [num 1316] [num 2020]
     *   "number 2 theory 35 CA 18"→ [row 2] [set theory 35] [set ca 18]
     *   "next" / "CA 12" / "undo" / "save" / "stop"
     * Each num keeps the digits as said (`raw`) so the page can split a glued
     * "1314" into 13 and 14 against the real score limits. "$40", "40 over
     * 20", "twelve and a half", "7.5" and "1,314" are understood.
     * `labels` adds a page's own box names, e.g. { exam: 'exam' }; a label word
     * must be letters only.
     *   → { ops: [{op:'row', n, raw} | {op:'num', v, raw} | {op:'set', field, v}
     *             | {op:'next'} | {op:'cmd', cmd}], unclear: [] }
     */
    function parseScores(text, labels) {
        const raw = String(text || '').toLowerCase()
            // "1,314" is a recogniser's thousands comma, not two numbers
            .replace(/(\d),(\d{3})\b/g, '$1$2')
            .replace(/(\d)\.(\d)/g, '$1 point $2')
            .replace(/\bc\s*\.?\s*a\b\.?/g, ' ca ')
            .replace(/\bsee a\b/g, ' ca ')
            .replace(/\bcontinuous assessment\b/g, ' ca ');
        const tokens = tokenize(raw.replace(/\bpoint\b/g, ' pointmark '));
        const ops = [];
        const unclear = [];
        let pendingLabel = null; // 'theory' | 'ca'
        let expectRow = false;

        for (let i = 0; i < tokens.length; i++) {
            const tok = tokens[i];

            const cmd = isCommand(tokens, i);
            if (cmd) {
                if (tokens[i + 1] === 'that' || tokens[i + 1] === 'last') i += 1;
                ops.push({ op: 'cmd', cmd });
                expectRow = false;
                continue;
            }
            if (tok === 'save') { ops.push({ op: 'cmd', cmd: 'save' }); continue; }
            if (ROW_LEADERS.has(tok)) { expectRow = true; continue; }
            if (tok === 'next') { ops.push({ op: 'next' }); expectRow = false; continue; }
            if (THEORY_WORDS.has(tok)) { pendingLabel = 'theory'; continue; }
            if (tok === 'ca') { pendingLabel = 'ca'; continue; }
            if (labels && Object.prototype.hasOwnProperty.call(labels, tok)) { pendingLabel = labels[tok]; continue; }

            const num = readNumber(tokens, i);
            if (num) {
                let value = num.value;
                const digits = /^\d+$/.test(tok) && num.next === i + 1 ? tok : null;
                let exact = true;
                i = num.next - 1;
                if (tokens[i + 1] === 'pointmark') {
                    const frac = readNumber(tokens, i + 2);
                    if (frac) {
                        value = parseFloat(value + '.' + frac.value);
                        i = frac.next - 1;
                        exact = false;
                    }
                }
                // "and a half" / "and half" / "a half"
                let j = i + 1;
                if (tokens[j] === 'and') j += 1;
                if (tokens[j] === 'a') j += 1;
                if (tokens[j] === 'half') { value += 0.5; i = j; exact = false; }

                if (expectRow) {
                    ops.push({ op: 'row', n: value, raw: exact ? digits : null });
                    expectRow = false;
                } else if (pendingLabel) {
                    ops.push({ op: 'set', field: pendingLabel, v: value });
                    pendingLabel = null;
                } else {
                    ops.push({ op: 'num', v: value, raw: exact ? digits : null });
                }
                continue;
            }

            if (tok === 'pointmark' || tok === 'half' || FILLERS.has(tok) || SCORE_FILLERS.has(tok)) continue;
            unclear.push(tok);
        }
        return { ops, unclear };
    }

    /**
     * Split a run of digits said as one ("1314") into `parts` scores that
     * each fit their limit: splitDigits('1314', [30, 20]) → [13, 14].
     * Parts may not have a leading zero (except "0" itself). Among valid
     * splits the most even one wins ("2020" → 20, 20). Null if none fits.
     */
    function splitDigits(digits, limits) {
        const s = String(digits || '');
        if (!/^\d+$/.test(s) || limits.length !== 2 || s.length < 2) return null;
        const ok = (part, limit) => part.length > 0 && (part === '0' || part[0] !== '0') && parseInt(part, 10) <= limit;
        let best = null;
        for (let cut = 1; cut < s.length; cut++) {
            const a = s.slice(0, cut);
            const b = s.slice(cut);
            if (!ok(a, limits[0]) || !ok(b, limits[1])) continue;
            const balance = Math.abs(a.length - b.length);
            if (!best || balance < best.balance) best = { parts: [parseInt(a, 10), parseInt(b, 10)], balance };
        }
        return best ? best.parts : null;
    }

    // ── Floating "Listening" dock, shared by every voice screen ─────────
    const MIC_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" width="20" height="20" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v1a7 7 0 0014 0v-1"/><line x1="12" y1="18" x2="12" y2="22"/></svg>';
    const UNDO_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" width="16" height="16" aria-hidden="true"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 00-4-4H4"/></svg>';

    /**
     * Build the floating dock (once per page). Styles: css/voice.css.
     *   buttons: [{ id, label, icon:'undo'|undefined, primary, onClick }]
     *   onMic: tapping the red mic (normally: stop)
     */
    function createDock({ id = 'voice-dock', ariaLabel = 'Voice entry', buttons = [], onMic } = {}) {
        let el = document.getElementById(id);
        if (!el) {
            el = document.createElement('div');
            el.id = id;
            el.className = 'voice-dock';
            el.hidden = true;
            el.setAttribute('role', 'region');
            el.setAttribute('aria-label', ariaLabel);
            el.innerHTML = `
                <button type="button" class="voice-dock-mic" title="Stop listening" aria-label="Stop listening">${MIC_SVG}</button>
                <div class="voice-dock-body" aria-live="polite">
                    <div class="voice-dock-top">
                        <span class="voice-dock-title">Listening</span>
                        <span class="voice-dock-progress"></span>
                    </div>
                    <div class="voice-dock-interim"></div>
                    <div class="voice-dock-heard"></div>
                </div>
                <div class="voice-dock-actions">${buttons.map(b => `
                    <button type="button" class="voice-dock-btn${b.primary ? ' voice-dock-primary' : ''}" id="${b.id}">${b.icon === 'undo' ? UNDO_SVG : ''}${b.label}</button>`).join('')}
                </div>`;
            document.body.appendChild(el);
            el.querySelector('.voice-dock-mic').addEventListener('click', () => onMic && onMic());
            buttons.forEach(b => {
                const btn = document.getElementById(b.id);
                if (btn && b.onClick) btn.addEventListener('click', b.onClick);
            });
        }
        const part = (cls) => el.querySelector('.' + cls);
        return {
            el,
            show() {
                el.hidden = false;
                document.body.classList.add('voice-listening');
            },
            hide() {
                el.hidden = true;
                document.body.classList.remove('voice-listening');
                const interim = part('voice-dock-interim');
                if (interim) interim.textContent = '';
            },
            setHeard(html, tone) {
                const h = part('voice-dock-heard');
                if (!h) return;
                h.innerHTML = html;
                h.dataset.tone = tone || '';
            },
            setInterim(text) {
                const n = part('voice-dock-interim');
                if (n) n.textContent = text ? `“${text}”` : '';
            },
            setTitle(text) {
                const t = part('voice-dock-title');
                if (t) t.textContent = text || 'Listening';
            },
            setProgress(text) {
                const p = part('voice-dock-progress');
                if (p) p.textContent = text || '';
            }
        };
    }

    /** Briefly ring an element so the teacher sees where voice just wrote. */
    function flash(el) {
        if (!el) return;
        el.classList.remove('voice-flash');
        void el.offsetWidth; // restart the animation on an element flashed before
        el.classList.add('voice-flash');
        clearTimeout(el._voiceFlashTimer);
        el._voiceFlashTimer = setTimeout(() => el.classList.remove('voice-flash'), 1600);
    }

    global.VoiceInput = {
        MODULE_ID,
        isSupported,
        isEnabled,
        listen,
        parseAnswerKey,
        parseNumbers,
        parseScores,
        splitDigits,
        createDock,
        flash,
        MIC_SVG,
        _normaliseText: normaliseText
    };
})(typeof window !== 'undefined' ? window : globalThis);
