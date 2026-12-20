/**
 * Data Service Module (PocketBase Version)
 * Handles persistence using PocketBase Client.
 */

// V2C: Debug perf instrumentation — enable with localStorage.setItem('debug_perf', '1')
const _perf = {
    enabled: () => localStorage.getItem('debug_perf') === '1',
    start: (label) => {
        if (!_perf.enabled()) return null;
        return { label, t0: performance.now() };
    },
    end: (ctx, extra = {}) => {
        if (!ctx) return;
        const ms = (performance.now() - ctx.t0).toFixed(1);
        const parts = [`[PERF] ${ctx.label}: ${ms}ms`];
        if (extra.source) parts.push(`source=${extra.source}`);
        if (extra.count !== undefined) parts.push(`count=${extra.count}`);
        if (extra.size !== undefined) parts.push(`size=${(extra.size / 1024).toFixed(1)}KB`);
        console.log(parts.join(' | '));
    }
};

class DataService {
    constructor() {
        // Initialize PocketBase client
        const backendBaseUrl = window.__backendConfig?.baseUrl || 'https://gen7-cbt-app.fly.dev';
        this.pb = new PocketBase(backendBaseUrl); // Production PocketBase on Fly.io
        this.pb.autoCancellation(false);

        // Restore auth state from localStorage
        const savedAuth = localStorage.getItem('pb_auth');
        if (savedAuth) {
            try {
                const authData = JSON.parse(savedAuth);
                if (authData.token) {
                    this.pb.authStore.save(authData.token, authData.model);
                    console.log('? Auth restored for:', authData.model?.email);
                }
            } catch (e) {
                console.warn('Failed to restore auth state:', e);
                localStorage.removeItem('pb_auth');
            }
        }

        // Auto-persist auth state whenever it changes
        this.pb.authStore.onChange((token, model) => {
            if (token) {
                localStorage.setItem('pb_auth', JSON.stringify({ token, model }));
            } else {
                localStorage.removeItem('pb_auth');
            }
        });

        this.PROXY_DOMAIN = 'school.cbt';

        // V2D: Trusted server time — offset from device clock
        this._serverTimeOffsetMs = null;
        const savedOffset = localStorage.getItem('server_time_offset_ms');
        const savedOffsetAt = localStorage.getItem('server_time_offset_synced_at');
        const savedOffsetSource = localStorage.getItem('server_time_offset_source');
        if (savedOffset !== null) {
            const parsed = parseInt(savedOffset, 10);
            // Devices that synced before the record-timestamp bug was fixed are
            // still carrying its output: an offset equal to the age of the
            // newest record (hours in the past), which hides every scheduled
            // exam. Those were only ever written unsourced and negative, so
            // drop them and re-sync rather than keep grading against them.
            const poisoned = Number.isFinite(parsed) && parsed < 0 && !savedOffsetSource;
            if (poisoned) {
                console.warn('[TimeSync] Discarding a legacy negative offset of unknown origin; re-syncing');
                localStorage.removeItem('server_time_offset_ms');
                localStorage.removeItem('server_time_offset_synced_at');
            } else {
                this._serverTimeOffsetMs = parsed;
                const age = Date.now() - parseInt(savedOffsetAt || '0', 10);
                if (age > 24 * 60 * 60 * 1000) {
                    console.warn('[TimeSync] Persisted offset is >24h old, will re-sync ASAP');
                }
            }
        }
    }

    _getPB() {
        return this.pb;
    }

    /**
     * V2G: Raw fetch helper that bypasses the PocketBase SDK for list queries.
     * The SDK v0.21.0 sends `fields` in a way the server rejects (400),
     * but raw fetch with the same URL works. This preserves field filtering
     * so dashboards only download the columns they need.
     */
    async _rawList(collection, { page, perPage, filter, sort, fields, fullList } = {}) {
        const base = this.pb.baseURL || this.pb.baseUrl;
        const token = this.pb.authStore.token;

        const fetchPage = async (pg, pp) => {
            const params = new URLSearchParams();
            params.set('page', String(pg));
            params.set('perPage', String(pp));
            if (filter) params.set('filter', filter);
            if (sort) params.set('sort', sort);
            if (fields) params.set('fields', fields);

            const url = `${base}/api/collections/${collection}/records?${params.toString()}`;
            const res = await fetch(url, {
                headers: token ? { 'Authorization': token } : {}
            });

            if (!res.ok) {
                const body = await res.text().catch(() => '');

                // Only drop `fields` when the server actually complains about them.
                // Any 400 used to trigger this retry, but the server also returns a
                // generic 400 ("Something went wrong...") when it is simply under
                // load — and retrying without `fields` then downloads the FULL
                // records (the heavy `answers` / `questions` blobs the field list
                // exists to avoid), deepening the memory pressure that caused the
                // failure in the first place.
                if (fields && res.status === 400 && /field/i.test(body)) {
                    console.warn(`[RawList] fields rejected for ${collection}, retrying without`);
                    params.delete('fields');
                    const retry = await fetch(`${base}/api/collections/${collection}/records?${params.toString()}`, {
                        headers: token ? { 'Authorization': token } : {}
                    });
                    if (!retry.ok) throw new Error(`PocketBase ${collection} query failed: ${retry.status}`);
                    return retry.json();
                }
                // Carry the server's own message — a bare status code sent us
                // chasing the wrong cause once already.
                throw new Error(`PocketBase ${collection} query failed: ${res.status}${body ? ` — ${body.slice(0, 200)}` : ''}`);
            }
            return res.json();
        };

        const run = async () => {
            if (fullList) {
                // Paginate through all results (same as SDK getFullList)
                const pp = perPage || 200;
                let allItems = [];
                let pg = 1;
                while (true) {
                    const data = await fetchPage(pg, pp);
                    allItems = allItems.concat(data.items || []);
                    if (allItems.length >= data.totalItems || !data.items || data.items.length < pp) break;
                    pg++;
                }
                return allItems;
            } else {
                return fetchPage(page || 1, perPage || 30);
            }
        };

        // In-flight de-duplication.
        //
        // The teacher dashboard calls loadAndRenderFlags() (not awaited) and then
        // loadDashboardData() on the same page load, and both ask for the same exams
        // and results with forceRefresh — so the identical fullList queries were being
        // issued twice concurrently. For results that is ~32 paged requests each, for
        // the same 6,375 rows, which is what tips the server into 400s. Callers that
        // ask for exactly the same thing while a fetch is already running now share it.
        //
        // The auth token is part of the key, so two different users can never be served
        // each other's response.
        this._inflight = this._inflight || new Map();
        const key = JSON.stringify([collection, page, perPage, filter, sort, fields, fullList, token || '']);

        const inflight = this._inflight.get(key);
        // Hand every caller its own array so one caller sorting or splicing the result
        // cannot corrupt another's copy (the item objects themselves are shared).
        if (inflight) return inflight.then((r) => (Array.isArray(r) ? r.slice() : r));

        const pending = run().finally(() => this._inflight.delete(key));
        this._inflight.set(key, pending);
        return pending.then((r) => (Array.isArray(r) ? r.slice() : r));
    }

    // --- V2D: Trusted Server Time ---

    /**
     * Sync server time. Tries (in order):
     *   1. /api/cbt/time — server clock in the response BODY
     *   2. Date HTTP header from /api/health
     *   3. PocketBase record timestamp — only ever corrects a slow clock
     * Non-blocking — safe to call and not await if you want fire-and-forget.
     */
    async syncServerTime() {
        const _p = _perf.start('syncServerTime');
        try {
            // Strategy 1: the time endpoint. Preferred because it works
            // cross-origin — `Date` is not a CORS-safelisted response header,
            // so on the deployed site (Netlify frontend, Fly API) the header
            // strategy below always comes back empty.
            try {
                const timeResp = await fetch(this.pb.baseUrl + '/api/cbt/time', { method: 'GET', cache: 'no-store' });
                if (timeResp.ok) {
                    const body = await timeResp.json();
                    const serverMs = Number(body && body.now);
                    if (Number.isFinite(serverMs) && serverMs > 0) {
                        this._applyServerOffset(serverMs, 'time-endpoint');
                        _perf.end(_p, { source: 'time-endpoint' });
                        console.log(`[TimeSync] Server time synced from /api/cbt/time (offset: ${this._formatOffset()})`);
                        return true;
                    }
                }
            } catch (_) { /* endpoint not deployed yet — fall through */ }

            // Strategy 2: Date header from /api/health (same-origin / Electron)
            const resp = await fetch(this.pb.baseUrl + '/api/health', { method: 'GET', cache: 'no-store' });
            const dateHeader = resp.headers.get('Date');
            if (dateHeader) {
                const serverMs = new Date(dateHeader).getTime();
                if (!isNaN(serverMs)) {
                    this._applyServerOffset(serverMs, 'date-header');
                    _perf.end(_p, { source: 'header' });
                    console.log(`[TimeSync] Server time synced from Date header (offset: ${this._formatOffset()})`);
                    return true;
                }
            }

            // Strategy 2: PocketBase record timestamp fallback (Electron/file:// safe)
            console.log('[TimeSync] Date header unavailable, trying PocketBase timestamp fallback');
            const synced = await this._syncFromRecordTimestamp();
            if (synced) {
                _perf.end(_p, { source: 'record-ts' });
                return true;
            }

            // All live sources failed
            if (this._serverTimeOffsetMs !== null) {
                console.log('[TimeSync] No live server time available, using stored offset');
            } else {
                console.warn('[TimeSync] No trusted time available');
            }
            _perf.end(_p, { source: 'miss' });
            return false;
        } catch (e) {
            // Network error on health check — try record timestamp fallback
            try {
                console.log('[TimeSync] Health check failed, trying PocketBase timestamp fallback');
                const synced = await this._syncFromRecordTimestamp();
                if (synced) {
                    _perf.end(_p, { source: 'record-ts' });
                    return true;
                }
            } catch (_) { /* both strategies failed */ }

            if (this._serverTimeOffsetMs !== null) {
                console.log('[TimeSync] No live server time available, using stored offset');
            } else {
                console.warn('[TimeSync] No trusted time available');
            }
            _perf.end(_p, { source: 'error' });
            return false;
        }
    }

    /**
     * A record's `updated` is a LOWER BOUND on server time, never a reading of
     * it: it proves the server clock had reached that value at some point, and
     * says nothing about how long ago. So it may only correct a device clock
     * that is running BEHIND the floor — never drag time backwards.
     *
     * Treating it as "now" is what broke the dashboard: whenever the Date
     * header was missing, the offset became the *age of the newest record*
     * (e.g. -12.8h), which pushed every scheduled exam into the future so
     * resolveExamAvailability hid them all. The offset persists to
     * localStorage, so the dashboard stayed empty until a later sync
     * overwrote it — which is why re-logging in appeared to be the cure.
     *
     * @returns {boolean} true only when the floor actually moved time forward
     */
    _applyServerFloor(serverMs, source) {
        if (!Number.isFinite(serverMs)) return false;
        const localNow = Date.now();
        if (serverMs <= localNow) {
            // The device clock is already at or past this record — nothing
            // learned. Leaving the offset alone is the correct outcome.
            console.log(`[TimeSync] ${source} timestamp is behind the device clock — no offset change`);
            return false;
        }
        this._applyServerOffset(serverMs, 'record-floor');
        console.log(`[TimeSync] Device clock was behind ${source}; corrected forward (offset: ${this._formatOffset()})`);
        return true;
    }

    /**
     * Fallback: bound server time using a PocketBase record's `updated`
     * timestamp. Uses lightweight queries against collections the user can
     * already read. Only ever corrects a clock running slow — see
     * _applyServerFloor for why it cannot do more than that.
     */
    async _syncFromRecordTimestamp() {
        try {
            // Try dashboard_versions first (tiny, readable by authenticated users)
            const record = await this._rawList('dashboard_versions', {
                page: 1, perPage: 1, sort: '-updated', fields: 'id,updated'
            });
            if (record.items && record.items.length > 0) {
                const ts = record.items[0].updated;
                if (ts) {
                    const serverMs = new Date(ts).getTime();
                    if (!isNaN(serverMs) && this._applyServerFloor(serverMs, 'dashboard_versions')) {
                        return true;
                    }
                }
            }
        } catch (_) { /* dashboard_versions may not be readable, try next */ }

        try {
            // Fallback: use exams collection (students can always read active exams)
            const record = await this._rawList('exams', {
                page: 1, perPage: 1, sort: '-updated', filter: 'status="active"', fields: 'id,updated'
            });
            if (record.items && record.items.length > 0) {
                const ts = record.items[0].updated;
                if (ts) {
                    const serverMs = new Date(ts).getTime();
                    if (!isNaN(serverMs) && this._applyServerFloor(serverMs, 'exams')) {
                        return true;
                    }
                }
            }
        } catch (_) { /* exams query failed too */ }

        return false;
    }

    /**
     * Store computed offset to memory + localStorage. The source is recorded
     * so a later load can tell a real reading from the legacy record-timestamp
     * guess — see the constructor.
     */
    _applyServerOffset(serverMs, source) {
        this._serverTimeOffsetMs = serverMs - Date.now();
        localStorage.setItem('server_time_offset_ms', String(this._serverTimeOffsetMs));
        localStorage.setItem('server_time_offset_synced_at', String(Date.now()));
        localStorage.setItem('server_time_offset_source', source || 'sync');
    }

    /** Format offset for logging */
    _formatOffset() {
        return `${this._serverTimeOffsetMs > 0 ? '+' : ''}${this._serverTimeOffsetMs}ms`;
    }

    /**
     * Returns a trusted Date representing "now" using the server time offset.
     * Falls back to persisted offset, then returns null if no trusted time is available.
     */
    getTrustedNow() {
        // A corrupted persisted offset (NaN) would yield an Invalid Date whose
        // toISOString() throws — guard so callers always get a valid Date or null
        if (this._serverTimeOffsetMs !== null && Number.isFinite(this._serverTimeOffsetMs)) {
            const d = new Date(Date.now() + this._serverTimeOffsetMs);
            return isNaN(d.getTime()) ? null : d;
        }
        return null;
    }

    /**
     * Returns true if a valid server time offset is available (in memory or persisted).
     */
    hasTrustedTime() {
        return this._serverTimeOffsetMs !== null;
    }

    /**
     * V2D: Centralized exam availability resolver — THE single source of truth.
     * Device time is NEVER authoritative. Uses trusted server time or safe fallback.
     *
     * @param {Object} exam - Mapped exam object (from _mapExam or _mapExamSummary)
     * @returns {{ available: boolean, reason: string, trustedNow: Date|null, scheduledAt: Date|null }}
     */
    resolveExamAvailability(exam) {
        // A. Invalid exam
        if (!exam || !exam.id) {
            return { available: false, reason: 'invalid', trustedNow: null, scheduledAt: null };
        }

        // B. Inactive exam (archived/draft)
        if (exam.status === 'archived' || exam.status === 'draft') {
            return { available: false, reason: 'inactive', trustedNow: this.getTrustedNow(), scheduledAt: null };
        }

        // C. No schedule — always available immediately
        if (!exam.scheduledDate) {
            return { available: true, reason: 'unscheduled', trustedNow: this.getTrustedNow(), scheduledAt: null };
        }

        // D/E. Has scheduled date — need trusted time
        const scheduledAt = new Date(exam.scheduledDate);
        if (isNaN(scheduledAt.getTime())) {
            // Malformed date — treat as unscheduled (available)
            return { available: true, reason: 'unscheduled', trustedNow: this.getTrustedNow(), scheduledAt: null };
        }

        const trustedNow = this.getTrustedNow();

        // D. Trusted time available — compare
        if (trustedNow) {
            if (trustedNow >= scheduledAt) {
                return { available: true, reason: 'scheduled_reached', trustedNow, scheduledAt };
            }
            return { available: false, reason: 'scheduled_future', trustedNow, scheduledAt };
        }

        // E. No trusted time — LOCK scheduled exams (prevent device-clock spoofing)
        console.warn('[Schedule] Exam locked: no trusted time for scheduled exam', exam.id);
        return { available: false, reason: 'no_trusted_time_future_locked', trustedNow: null, scheduledAt };
    }

    /**
     * Helper to generate email from ID/Username
     */
    _generateEmail(identifier) {
        identifier = identifier.trim();
        if (identifier.includes('@')) {
            return identifier;
        }
        return `${identifier}@${this.PROXY_DOMAIN}`;
    }

    // --- Auth ---

    async registerUser(userData) {
        const email = this._generateEmail(userData.username);

        // school_version is OMITTED rather than sent as null when there is none.
        // The create rules allow it only when `:isset = false` or equal to "" — sending
        // an explicit null makes `:isset` true and the comparison unreliable, which
        // would reject the registration outright. Normal signups leave it unset and get
        // their school from the join code (pb_hooks/school_join.pb.js).
        const school = (userData.schoolVersion || '').trim();

        try {
            // Create user in PocketBase
            const user = await this.pb.collection('users').create({
                email: email,
                password: userData.password,
                passwordConfirm: userData.password,
                role: userData.role,
                full_name: userData.name,
                class_level: userData.classLevel || null,
                ...(school && { school_version: school }),
                emailVisibility: false
            });

            // Also create/update profile record
            try {
                await this.pb.collection('profiles').create({
                    id: user.id,
                    role: userData.role,
                    full_name: userData.name,
                    class_level: userData.classLevel || null,
                    ...(school && { school_version: school }),
                    user: user.id
                });
            } catch (profileErr) {
                console.warn('Profile creation note:', profileErr.message);
            }

            return user;
        } catch (error) {
            // Parse PocketBase validation errors into user-friendly messages
            const msg = (error.message || '').toLowerCase();
            const data = error.data || error.response?.data || {};

            // Check for specific field errors from PocketBase
            if (data.email?.code === 'validation_not_unique' || msg.includes('already exists') || msg.includes('not unique')) {
                throw new Error('This username is already taken. Please choose a different one.');
            } else if (data.password?.code === 'validation_length_out_of_range' || msg.includes('password')) {
                throw new Error('Password must be at least 8 characters long.');
            } else if (msg.includes('fetch') || msg.includes('network') || msg.includes('timeout')) {
                throw new Error('Unable to connect to the server. Please check your internet connection and try again.');
            } else if (msg.includes('validation')) {
                throw new Error('Please check your details and try again. Make sure all fields are filled correctly.');
            } else {
                throw new Error(error.message || 'Registration failed. Please try again.');
            }
        }
    }

    async login(identifier, password) {
        const _p = _perf.start('login');
        const email = this._generateEmail(identifier);

        try {
            // V2C: Try email format first (most common case — single call)
            // Fall back to raw identifier for edge cases
            let authData;
            try {
                authData = await this.pb.collection('users').authWithPassword(email, password);
            } catch (firstErr) {
                // If email format failed and identifier differs from email, try raw
                if (identifier.trim() !== email) {
                    try {
                        authData = await this.pb.collection('users').authWithPassword(identifier.trim(), password);
                    } catch (secondErr) {
                        const errMsg = (firstErr.message || secondErr.message || '').toLowerCase();
                        if (errMsg.includes('failed to authenticate') || errMsg.includes('invalid') || errMsg.includes('credentials')) {
                            throw new Error('Incorrect username or password. Please double-check your credentials and try again.');
                        } else if (errMsg.includes('fetch') || errMsg.includes('network') || errMsg.includes('timeout')) {
                            throw new Error('Unable to connect to the server. Please check your internet connection and try again.');
                        } else {
                            throw new Error(secondErr.message || 'Login failed. Please try again.');
                        }
                    }
                } else {
                    // identifier was already an email — no fallback needed
                    const errMsg = (firstErr.message || '').toLowerCase();
                    if (errMsg.includes('failed to authenticate') || errMsg.includes('invalid') || errMsg.includes('credentials')) {
                        throw new Error('Incorrect username or password. Please double-check your credentials and try again.');
                    } else if (errMsg.includes('fetch') || errMsg.includes('network') || errMsg.includes('timeout')) {
                        throw new Error('Unable to connect to the server. Please check your internet connection and try again.');
                    } else {
                        throw new Error(firstErr.message || 'Login failed. Please try again.');
                    }
                }
            }

            if (!authData.record) {
                throw new Error('Login failed: No user data returned. Please try again.');
            }

            // Auth state is auto-saved by the onChange listener in constructor

            // Build user object from auth record immediately — don't block on profile
            const record = authData.record;
            const userObj = {
                id: record.id,
                profileId: null,
                email: record.email,
                username: record.username,
                role: record.role || 'student',
                name: record.full_name,
                classLevel: record.class_level,
                schoolVersion: record.school_version,
                _pb_user: record
            };

            localStorage.setItem('cbt_user_meta', JSON.stringify(userObj));
            // A fresh login starts a fresh idle clock — otherwise the timestamp
            // left over from the last session would log a returning teacher
            // straight back out.
            this._touchStaffActivity(true);
            // ...and a brand-new token needs no renewal for a while.
            try { localStorage.setItem(DataService.AUTH_RENEWED_KEY, String(Date.now())); } catch (_) { /* ignore */ }

            // V2C: Defer profile sync by 5s so dashboard load isn't competing
            setTimeout(() => this._syncProfileInBackground(record, userObj), 5000);

            _perf.end(_p, { source: 'auth' });
            return userObj;

        } catch (err) {
            // Offline Fallback
            if (this.isNetworkError(err)) {
                const cachedUser = this.getCurrentUser();
                if (cachedUser && cachedUser.email === email) {
                    console.warn('Network error, logging in with cached credentials.');
                    return cachedUser;
                }

                const offlineUsers = JSON.parse(localStorage.getItem('cbt_offline_users') || '[]');
                const offlineStudent = offlineUsers.find(u => {
                    return u.username === identifier || u.email === identifier;
                });

                if (offlineStudent) {
                    console.warn('Network error, treating as Offline Student Login.');
                    const userObj = {
                        id: offlineStudent.id,
                        email: offlineStudent.email || `${offlineStudent.username}@school.cbt`,
                        role: offlineStudent.role,
                        name: offlineStudent.full_name,
                        classLevel: offlineStudent.class_level,
                        _pb_user: { id: offlineStudent.id, email: offlineStudent.email }
                    };

                    localStorage.setItem('cbt_user_meta', JSON.stringify(userObj));
                    return userObj;
                }
            }
            throw err;
        }
    }

    // Background profile sync — runs after login redirect, doesn't block sign-in
    async _syncProfileInBackground(record, userObj) {
        // Admission candidates ("applicant") deliberately have NO profiles row.
        // profiles is the student roster — every roster query in the app
        // (broadsheet, attendance, report cards, the user manager) reads it, so
        // keeping candidates out of it contains them everywhere for free.
        // Without this guard the block below would happily create one.
        if ((record.role || userObj.role) === 'applicant') {
            return;
        }

        try {
            // Tolerant lookup: user relation, canonical id==user id, cached id.
            // The old `user="<id>"` filter alone missed profiles with a blank
            // user field and then CREATED a duplicate profile carrying the
            // stale users-record class — the "profile spam" bug.
            let profile = await this._findProfileForUser(record.id, userObj.profileId);
            if (profile) {
                // Sync missing fields from user record to profile
                const syncFields = {};
                if (!profile.user) {
                    syncFields.user = record.id; // repair blank relation so future lookups hit
                }
                if (!profile.school_version && record.school_version) {
                    syncFields.school_version = record.school_version;
                }
                if (!profile.class_level && record.class_level) {
                    syncFields.class_level = record.class_level;
                }
                if (Object.keys(syncFields).length > 0) {
                    try {
                        await this.pb.collection('profiles').update(profile.id, syncFields);
                        Object.assign(profile, syncFields);
                    } catch (syncErr) {
                        console.warn('Failed to sync fields to profile:', syncErr.message);
                    }
                }
            } else {
                // Profile genuinely doesn't exist — create it
                const profileData = {
                    user: record.id,
                    role: record.role || 'student',
                    full_name: record.full_name,
                    class_level: record.class_level || null,
                    school_version: record.school_version || null
                };
                try {
                    profile = await this.pb.collection('profiles').create({ ...profileData, id: record.id });
                } catch (createErr) {
                    try {
                        profile = await this.pb.collection('profiles').create(profileData);
                    } catch (createErr2) {
                        console.warn('Profile creation failed:', createErr2.message);
                        return; // Nothing more to do
                    }
                }
            }

            // Update local user meta with profile data if it enriches it
            if (profile) {
                userObj.profileId = profile.id;
                userObj.role = profile.role || userObj.role;
                userObj.name = profile.full_name || userObj.name;
                userObj.classLevel = profile.class_level ? this._canonicalClass(profile.class_level) : userObj.classLevel;
                userObj.schoolVersion = profile.school_version || userObj.schoolVersion;
                userObj.enrollmentStatus = profile.enrollment_status === 'non_student' ? 'non_student' : 'active';
                localStorage.setItem('cbt_user_meta', JSON.stringify(userObj));
            }
        } catch (e) {
            console.warn('Background profile sync failed:', e.message);
        }
    }

    getCurrentUser() {
        const cached = localStorage.getItem('cbt_user_meta');
        return cached ? JSON.parse(cached) : null;
    }

    /**
     * Map a class spelling to the canonical dropdown value that exams store
     * (e.g. "JSS 1" / "jss1" -> "JSS1"), so class matching never breaks on
     * spacing/case. Falls back to the trimmed input if it's not a known class.
     */
    _canonicalClass(v) {
        const raw = String(v == null ? '' : v).trim();
        if (!raw) return raw;
        const norm = (s) => String(s).replace(/\s+/g, '').toUpperCase();
        const key = norm(raw);
        let values = [];
        try {
            if (typeof window !== 'undefined' && window.academicEntities && window.academicEntities.getAllClasses) {
                values = window.academicEntities.getAllClasses().map((c) => c.value)
                    .concat((window.academicEntities.getEarlyClasses?.() || []).map((c) => c.value));
            }
        } catch (_) { /* ignore */ }
        if (!values.length) values = ['KG1', 'KG2', 'KG3', 'Grade 1', 'Grade 2', 'Grade 3', 'Grade 4', 'Grade 5&6', 'JSS1', 'JSS2', 'JSS3', 'SS1', 'SS2', 'SS3'];
        values = values.concat(['Graduated']);
        const match = values.find((val) => norm(val) === key);
        return match || raw;
    }

    /**
     * Find the signed-in user's profile row, tolerating the data shapes that
     * exist in production:
     *   1. profile.user relation set  -> filter user="<id>"
     *   2. canonical row, blank user  -> profile id == user id (getOne)
     *   3. neither                    -> last-known profileId from the cache
     * Many older profiles have a BLANK user field (the cleanup scripts all used
     * `p.user || p.id` for this reason), so the filter lookup alone misses them
     * — which left promoted students stuck on their old class.
     */
    async _findProfileForUser(userId, fallbackProfileId) {
        try {
            return await this.pb.collection('profiles').getFirstListItem(`user="${userId}"`);
        } catch (_) { /* fall through */ }
        try {
            return await this.pb.collection('profiles').getOne(userId);
        } catch (_) { /* fall through */ }
        if (fallbackProfileId && fallbackProfileId !== userId) {
            try {
                return await this.pb.collection('profiles').getOne(fallbackProfileId);
            } catch (_) { /* fall through */ }
        }
        return null;
    }

    /**
     * Re-fetch the signed-in user's authoritative profile (class + school) and
     * update the cached user meta. Returns the refreshed user (or the cached
     * one when offline / on failure). This is what lets a just-promoted student
     * immediately see their NEW class's exams instead of the old class's — the
     * admin only writes profiles.class_level, so the local cache is stale until
     * we pull it here, before the dashboard filters exams by class. The class is
     * canonicalized so a non-canonical profile spelling ("JSS 1") never stops
     * exams (stored as "JSS1") from matching.
     */
    async refreshCurrentUser() {
        const cached = this.getCurrentUser();
        if (!cached || !navigator.onLine) return cached;
        try {
            const userId = (cached._pb_user && cached._pb_user.id) || cached.id;
            if (!userId) return cached;
            const profile = await this._findProfileForUser(userId, cached.profileId);
            if (profile) {
                let changed = false;
                if (profile.class_level) {
                    const canonClass = this._canonicalClass(profile.class_level);
                    if (canonClass && canonClass !== cached.classLevel) { cached.classLevel = canonClass; changed = true; }
                }
                if (profile.school_version && profile.school_version !== cached.schoolVersion) { cached.schoolVersion = profile.school_version; changed = true; }
                if (profile.id && profile.id !== cached.profileId) { cached.profileId = profile.id; changed = true; }
                const enrollmentStatus = profile.enrollment_status === 'non_student' ? 'non_student' : 'active';
                if (cached.enrollmentStatus !== enrollmentStatus) { cached.enrollmentStatus = enrollmentStatus; changed = true; }
                if (changed) localStorage.setItem('cbt_user_meta', JSON.stringify(cached));

                // CRITICAL: the server's exam rules filter by the AUTH (users)
                // record's class_level — which promotions CANNOT write (admins
                // may only update profiles). Students may self-update, so mirror
                // the profile class onto the users record here; otherwise the
                // server keeps hiding the new class's exams from a promoted
                // student no matter what the client asks for.
                if (profile.class_level) {
                    const targetCls = this._canonicalClass(profile.class_level);
                    const authRec = this.pb.authStore && this.pb.authStore.model;
                    if (targetCls && authRec && authRec.class_level !== targetCls) {
                        try {
                            await this.pb.collection('users').update(userId, { class_level: targetCls });
                            authRec.class_level = targetCls;
                        } catch (_) { /* rules may block — server-side sync covers it */ }
                    }
                }
            }
        } catch (e) {
            console.warn('refreshCurrentUser failed:', e && e.message);
        }
        return cached;
    }

    // Detects "the request never completed" failures, as distinct from genuine
    // HTTP errors (400/403/404) which must NOT be retried or queued offline.
    //
    // The PocketBase SDK (0.21.x) does not surface raw fetch errors. It wraps them in
    // a ClientResponseError with a generic message:
    //   network failure -> status 0, originalError = TypeError, message =
    //                      "Something went wrong while processing your request."
    //   autocancelled   -> isAbort = true, message = "The request was autocancelled..."
    //
    // Checking `err.message.includes('Failed to fetch')` therefore never matched a real
    // PocketBase failure — which is why slow connections behaved inconsistently.
    isNetworkError(err) {
        if (!navigator.onLine) return true;
        if (!err) return false;

        // Auto-cancelled: superseded before completing, so the outcome is unknown.
        if (err.isAbort === true) return true;
        if (err.name === 'AbortError' || err.name === 'TimeoutError') return true;

        // status 0 means no HTTP response arrived (DNS, TLS, timeout, reset).
        if (err.status === 0) return true;

        // Gateway / overload responses are transient.
        if (err.status === 502 || err.status === 503 || err.status === 504) return true;

        // Last resort: unwrap and string-match the browser variants —
        // Chrome "Failed to fetch", Firefox "NetworkError", Safari "Load failed".
        const messages = [
            err.message,
            err.originalError && err.originalError.message,
            err.originalError && err.originalError.cause && err.originalError.cause.message
        ].filter(m => typeof m === 'string');

        return messages.some(m =>
            m.includes('Failed to fetch') ||
            m.includes('NetworkError') ||
            m.includes('Load failed') ||
            m.includes('network timeout') ||
            m.includes('ECONNREFUSED') ||
            m.includes('ERR_INTERNET_DISCONNECTED')
        );
    }

    getSchoolContext() {
        const user = this.getCurrentUser();
        const runtime = window.__clientRuntime || null;
        const schoolVersion = user?.schoolVersion || runtime?.school?.schoolVersion || null;

        return {
            clientId: runtime?.clientId || null,
            schoolVersion,
            userId: user?.id || user?.user || null,
            role: user?.role || null
        };
    }

    getAcademicCatalog(options = {}) {
        const catalog = window.academicEntities?.getCatalog(options) || {
            levelLabels: {},
            classesByLevel: {},
            subjectsByLevel: {}
        };

        return {
            ...catalog,
            school: this.getSchoolContext()
        };
    }

    async getAcademicEntities(options = {}) {
        const {
            includeStudents = false,
            includeTeachers = false,
            includeAllClasses = false,
            schoolVersion
        } = options;

        const school = this.getSchoolContext();
        const scopedSchoolVersion = schoolVersion || school.schoolVersion || undefined;
        const catalog = this.getAcademicCatalog({ includeAll: includeAllClasses });
        const result = {
            school,
            levelLabels: catalog.levelLabels,
            classesByLevel: catalog.classesByLevel,
            subjectsByLevel: catalog.subjectsByLevel,
            students: [],
            teachers: []
        };

        if (includeStudents) {
            result.students = await this.getUsers({
                role: 'student',
                schoolVersion: scopedSchoolVersion
            });
        }

        if (includeTeachers) {
            result.teachers = await this.getUsers({
                role: 'teacher',
                schoolVersion: scopedSchoolVersion
            });
        }

        return result;
    }

    // ================================================================
    // APP SETTINGS (per-school key/value store — app_settings collection)
    // First consumer: the term calendar (key "term_calendar") that drives
    // Utils.getCurrentTerm. All methods fail soft: when the collection does
    // not exist yet (migration not deployed) or the network is down, the
    // client keeps using the month-based fallback rule.
    // ================================================================

    _appSettingsFilter(key) {
        const school = this.getSchoolContext();
        const sv = school.schoolVersion || '';
        return {
            filter: this.pb.filter('key = {:key} && school_version = {:sv}', { key, sv }),
            schoolVersion: sv
        };
    }

    /**
     * Returns the stored value, which may be null when the record exists but
     * was explicitly cleared. Returns undefined when the record (or the whole
     * collection) doesn't exist or the request failed — callers use the
     * distinction to keep local caches on failure but drop them on clear.
     */
    async getAppSetting(key) {
        try {
            const { filter } = this._appSettingsFilter(key);
            const record = await this.pb.collection('app_settings').getFirstListItem(filter);
            return record?.value ?? null;
        } catch (error) {
            if (error?.status !== 404) {
                console.warn(`getAppSetting(${key}) failed:`, error?.message || error);
            }
            return undefined;
        }
    }

    async saveAppSetting(key, value) {
        const { filter, schoolVersion } = this._appSettingsFilter(key);
        try {
            const existing = await this.pb.collection('app_settings').getFirstListItem(filter);
            return await this.pb.collection('app_settings').update(existing.id, { value });
        } catch (error) {
            if (error?.status === 404) {
                return await this.pb.collection('app_settings').create({
                    key,
                    value,
                    school_version: schoolVersion
                });
            }
            throw error;
        }
    }

    /**
     * Upload an image into the app_settings `logo` file field for `key`.
     *
     * A real file, not a base64 string in `value`: the school logo is read on
     * every page load by every user, and a data: URI would ride along inside
     * every response that touches the row. See src/core/shared/imageUpload.js.
     *
     * Returns the served URL of the stored file.
     */
    async saveAppSettingLogo(key, file) {
        const { filter, schoolVersion } = this._appSettingsFilter(key);
        const form = new FormData();
        form.append('logo', file);

        let record;
        try {
            const existing = await this.pb.collection('app_settings').getFirstListItem(filter);
            record = await this.pb.collection('app_settings').update(existing.id, form);
        } catch (error) {
            if (error?.status !== 404) throw error;
            // No row yet — create one carrying the file. `value` is seeded empty
            // so a later saveAppSetting() updates rather than conflicts.
            form.append('key', key);
            form.append('school_version', schoolVersion);
            form.append('value', JSON.stringify({}));
            record = await this.pb.collection('app_settings').create(form);
        }
        return this.appSettingLogoUrl(record);
    }

    /** Remove the stored logo, leaving the rest of the setting intact. */
    async clearAppSettingLogo(key) {
        const { filter } = this._appSettingsFilter(key);
        try {
            const existing = await this.pb.collection('app_settings').getFirstListItem(filter);
            await this.pb.collection('app_settings').update(existing.id, { logo: null });
        } catch (error) {
            if (error?.status !== 404) throw error;
        }
    }

    /** Build the served URL for a record's logo, or '' when it has none. */
    appSettingLogoUrl(record) {
        if (!record || !record.logo) return '';
        try {
            return this.pb.files.getUrl(record, record.logo);
        } catch (error) {
            // pb.files landed in 0.18; getFileUrl is the older spelling.
            if (typeof this.pb.getFileUrl === 'function') {
                return this.pb.getFileUrl(record, record.logo);
            }
            return '';
        }
    }

    /**
     * Load the admin-configured term calendar and install it into
     * Utils.setTermCalendar. Serves a localStorage copy first (no flash of
     * wrong term on slow networks), then refreshes from the server.
     */
    async loadTermCalendar() {
        const CACHE_KEY = 'cbt_term_calendar';
        try {
            const cached = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
            if (cached && window.Utils?.setTermCalendar) Utils.setTermCalendar(cached);
        } catch (_) { /* corrupt cache — ignore */ }

        const value = await this.getAppSetting('term_calendar');
        if (value && window.Utils?.setTermCalendar) {
            Utils.setTermCalendar(value);
            try { localStorage.setItem(CACHE_KEY, JSON.stringify(value)); } catch (_) { /* quota */ }
        } else if (value === null) {
            // Record exists but was explicitly cleared by an admin — revert
            // to the month-based rule and drop the local cache.
            if (window.Utils?.setTermCalendar) Utils.setTermCalendar(null);
            try { localStorage.removeItem(CACHE_KEY); } catch (_) { /* ignore */ }
        }
        // value === undefined → offline / collection not deployed: keep
        // whatever the cache installed rather than clearing a valid calendar.
        return window.Utils?.termCalendar || null;
    }

    async saveTermCalendar(calendar) {
        const saved = await this.saveAppSetting('term_calendar', calendar);
        if (window.Utils?.setTermCalendar) Utils.setTermCalendar(calendar);
        try { localStorage.setItem('cbt_term_calendar', JSON.stringify(calendar)); } catch (_) { /* quota */ }
        return saved;
    }

    // ================================================================
    // END-OF-SESSION CLASS PROMOTION
    // State lives in app_settings under "class_promotion":
    //   { lastSession, dismissedSession, promotedAt, promotedCount }
    // ================================================================

    async getPromotionState() {
        const value = await this.getAppSetting('class_promotion');
        return value || null;
    }

    async savePromotionState(state) {
        return await this.saveAppSetting('class_promotion', state);
    }

    /**
     * Move one student to a new class. Profiles is the authoritative,
     * admin-writable record (login prefers profile.class_level); the users
     * collection is mirrored best-effort — its API rules only allow
     * self-updates, so that mirror usually only succeeds server-side.
     * @param {{id:string, user?:string}} profileRecord from getUsers()
     * @param {string} toClass
     */
    async promoteStudentClass(profileRecord, toClass) {
        const profileId = profileRecord.id;
        const userId = profileRecord.user || profileRecord.id;
        await this.pb.collection('profiles').update(profileId, { class_level: toClass });
        try {
            await this.pb.collection('users').update(userId, { class_level: toClass });
        } catch (_) {
            // Expected for non-self updates — profile is what the app reads.
        }
        this.invalidateSchoolStudentIndex?.();
    }

    /** Assign a student to an active class, re-enrolling them when needed. */
    async assignStudentClass(profileRecord, toClass) {
        if (!profileRecord?.id) throw new Error('Student profile is missing.');
        await this.pb.collection('profiles').update(profileRecord.id, {
            class_level: toClass,
            enrollment_status: 'active'
        });
        try {
            await this.pb.collection('users').update(profileRecord.user || profileRecord.id, { class_level: toClass });
        } catch (_) { /* The profile is authoritative; users mirroring is best-effort. */ }
        await this._invalidateStudentRosterCaches(profileRecord.school_version);
        this.invalidateSchoolStudentIndex?.();
    }

    /** Mark a student as no longer enrolled without removing their account or records. */
    async setStudentEnrollmentStatus(profileRecord, status) {
        if (!profileRecord?.id) throw new Error('Student profile is missing.');
        if (!['active', 'non_student'].includes(status)) throw new Error('Invalid enrollment status.');
        await this.pb.collection('profiles').update(profileRecord.id, { enrollment_status: status });
        await this._invalidateStudentRosterCaches(profileRecord.school_version);
        this.invalidateSchoolStudentIndex?.();
    }

    async _invalidateStudentRosterCaches(schoolVersion) {
        if (!window.idb?.saveDashboardCache) return;
        const variants = [
            { role: 'student' },
            ...(schoolVersion ? [{ role: 'student', schoolVersion }] : []),
            ...(schoolVersion ? [{ role: 'student', schoolVersion, includeNonStudents: true }] : [])
        ];
        await Promise.all(variants.map(filters =>
            window.idb.saveDashboardCache(`users_${JSON.stringify(filters)}`, null).catch(() => {})
        ));
    }

    /** Remove the configured calendar — the app reverts to the month-based rule. */
    async clearTermCalendar() {
        const saved = await this.saveAppSetting('term_calendar', null);
        if (window.Utils?.setTermCalendar) Utils.setTermCalendar(null);
        try { localStorage.removeItem('cbt_term_calendar'); } catch (_) { /* ignore */ }
        return saved;
    }

    // ---- Staff idle sign-out -------------------------------------------
    //
    // Teachers and admins are signed out after 3 days with no activity. Students
    // have their own 4-minute watcher (activityWatcher.js); a staff limit of days
    // cannot live in a page timer, because nobody keeps one page open for three
    // days. The last-activity time is kept in localStorage instead, so it survives
    // reloads, app restarts and a laptop lid closed over a weekend, and is checked
    // on every page load, on every interaction, and periodically while a page
    // stays open. Runs on web, Electron and Android alike since every page loads
    // this file.

    static get STAFF_ACTIVITY_KEY() { return 'cbt_staff_last_active'; }
    static get STAFF_IDLE_LIMIT_MS() { return 3 * 24 * 60 * 60 * 1000; }

    _isStaffSession() {
        const u = this.getCurrentUser();
        return !!(u && (u.role === 'teacher' || u.role === 'admin'));
    }

    /** Record activity now. Throttled to one write a minute unless forced. */
    _touchStaffActivity(force) {
        try {
            const now = Date.now();
            if (!force && this._lastStaffTouch && now - this._lastStaffTouch < 60 * 1000) return;
            this._lastStaffTouch = now;
            localStorage.setItem(DataService.STAFF_ACTIVITY_KEY, String(now));
        } catch (_) { /* storage unavailable — the server token still expires */ }
    }

    /** True (and signs out) when a staff session has been idle past the limit. */
    _enforceStaffIdleLimit() {
        if (!this._isStaffSession()) return false;
        let last = 0;
        try { last = parseInt(localStorage.getItem(DataService.STAFF_ACTIVITY_KEY) || '0', 10) || 0; } catch (_) { last = 0; }
        if (!last) {
            // Signed in before this check existed: start their clock now rather
            // than ejecting everyone on the day it ships.
            this._touchStaffActivity(true);
            return false;
        }
        if (Date.now() - last <= DataService.STAFF_IDLE_LIMIT_MS) return false;
        if (this._staffIdleLoggingOut) return true;
        this._staffIdleLoggingOut = true;
        try { sessionStorage.setItem('cbt_logout_reason', 'idle'); } catch (_) { /* ignore */ }
        this.logout().finally(() => {
            const onSubPage = window.location.pathname.includes('/pages/');
            window.location.replace(onSubPage ? '../index.html' : 'index.html');
        });
        return true;
    }

    startStaffIdleWatch() {
        if (this._staffIdleWatchStarted || typeof document === 'undefined') return;
        this._staffIdleWatchStarted = true;

        // Check BEFORE counting any activity: the first tap after three idle days
        // must sign out, not reset the clock.
        if (this._enforceStaffIdleLimit()) return;

        const onActivity = () => {
            if (!this._isStaffSession()) return;
            if (this._enforceStaffIdleLimit()) return;
            this._touchStaffActivity(false);
        };
        ['pointerdown', 'keydown', 'touchstart', 'wheel'].forEach(evt =>
            document.addEventListener(evt, onActivity, { passive: true, capture: true }));
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) onActivity();
        });
        // A page left open (a kiosk, an Electron window) is checked every 15 min.
        setInterval(() => this._enforceStaffIdleLimit(), 15 * 60 * 1000);
    }

    // ── Sign-in token renewal ─────────────────────────────────────────────
    // The app treats someone as signed in from cbt_user_meta, but the server
    // only accepts writes while the PocketBase token is unexpired — and
    // nothing used to renew it. A teacher using the app daily (so never hit
    // by the 3-day idle sign-out) kept their first token until it ran out,
    // then every publish failed until they logged out and in again. Renewing
    // swaps it for a fresh one while the old one is still good.

    static get AUTH_RENEWED_KEY() { return 'cbt_auth_renewed_at'; }
    static get AUTH_RENEW_EVERY_MS() { return 6 * 60 * 60 * 1000; }

    /**
     * Make sure the sign-in token is good for a write.
     * @param {{force?: boolean, timeoutMs?: number}} [opts] force skips the
     *        "renewed recently" shortcut (used right before a publish).
     * @returns {Promise<'ok'|'expired'|'offline'|'none'>}
     *   ok      — token is valid (renewed if it was due)
     *   expired — token is gone or rejected; the user must sign in again
     *   offline — couldn't reach the server; token may still work, so callers
     *             should carry on and let the real request decide
     *   none    — no record sign-in to renew (e.g. a superuser session)
     */
    async ensureFreshSession(opts = {}) {
        const store = this.pb && this.pb.authStore;
        if (!store || !store.token) return this.getCurrentUser() ? 'expired' : 'none';
        if (!store.isValid) return 'expired';   // JWT already past its expiry
        const model = store.model || {};
        if (!model.collectionName && !model.collectionId) return 'none';

        let last = 0;
        try { last = parseInt(localStorage.getItem(DataService.AUTH_RENEWED_KEY) || '0', 10) || 0; } catch (_) { last = 0; }
        if (!opts.force && Date.now() - last < DataService.AUTH_RENEW_EVERY_MS) return 'ok';
        if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'offline';

        const collection = model.collectionName || model.collectionId;
        const timeoutMs = opts.timeoutMs || 8000;
        try {
            await Promise.race([
                this.pb.collection(collection).authRefresh(),
                new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('timeout'), { status: 0 })), timeoutMs))
            ]);
            try { localStorage.setItem(DataService.AUTH_RENEWED_KEY, String(Date.now())); } catch (_) { /* ignore */ }
            return 'ok';
        } catch (err) {
            const status = err && err.status;
            if (status === 401 || status === 403 || status === 404) return 'expired';
            return 'offline';
        }
    }

    async logout() {
        try { localStorage.removeItem(DataService.AUTH_RENEWED_KEY); } catch (_) { /* ignore */ }
        try {
            this.pb.authStore.clear();
        } catch (err) {
            console.warn('PocketBase logout error:', err);
        } finally {
            localStorage.removeItem('cbt_user_meta');
            localStorage.removeItem('pb_auth');
            localStorage.removeItem('cbt_exam_cache');
            localStorage.removeItem(DataService.STAFF_ACTIVITY_KEY);
            // NOTE: 'cbt_pending_submissions' is deliberately NOT cleared here.
            // It holds exam results that have not reached the server yet. On a shared
            // exam-hall machine a student logging out so the next one can log in was
            // silently destroying their own unsent submission — leaving the score-0
            // placeholder row as their permanent result.
        }
    }

    async updatePassword(oldPassword, newPassword) {
        try {
            if (!this.pb.authStore.isValid) {
                throw new Error('You are not logged in. Please log in and try again.');
            }
            await this.pb.collection('users').update(this.pb.authStore.model.id, {
                oldPassword: oldPassword,
                password: newPassword,
                passwordConfirm: newPassword,
            });
            return true;
        } catch (error) {
            const msg = (error.message || '').toLowerCase();
            if (msg.includes('oldpassword') || msg.includes('old password') || msg.includes('must be')) {
                throw new Error('Your current password is incorrect. Please try again.');
            } else if (msg.includes('length') || msg.includes('too short')) {
                throw new Error('New password is too short. It must be at least 8 characters.');
            } else if (msg.includes('fetch') || msg.includes('network')) {
                throw new Error('Unable to connect to the server. Please check your internet connection.');
            } else {
                throw new Error(error.message || 'Failed to update password. Please try again.');
            }
        }
    }

    /**
     * Get current username (prefers explicit username field, falls back to email extraction)
     */
    getUsername() {
        const user = this.getCurrentUser();
        if (!user) return '';
        if (user.username) return user.username;
        if (user.email) {
            return user.email.replace(`@${this.PROXY_DOMAIN}`, '');
        }
        return '';
    }

    /**
     * Update username (updates both username and email field for login consistency)
     */
    async updateUsername(newUsername) {
        try {
            if (!this.pb.authStore.isValid) {
                throw new Error('Not authenticated');
            }

            // 0. Get current state
            const cached = this.getCurrentUser();
            const userId = this.pb.authStore.model.id;
            const oldUsername = this.pb.authStore.model.username || cached?.username;

            // 1. Normalize input
            let normalizedUsername = newUsername.trim();
            if (normalizedUsername.includes('@')) {
                normalizedUsername = normalizedUsername.split('@')[0];
            }

            // Validate normalized username
            if (!normalizedUsername || normalizedUsername.length < 3) {
                throw new Error('Username must be at least 3 characters');
            }

            if (!/^[a-zA-Z0-9._-]+$/.test(normalizedUsername)) {
                throw new Error('Username can only contain letters, numbers, dots, underscores, and hyphens');
            }

            // 2. Skip if no changes
            if (normalizedUsername === oldUsername) {
                console.log('Username unchanged, skipping API call');
                return { username: oldUsername };
            }

            // 3. Pre-check: Verify the new username isn't taken by ANOTHER user
            try {
                const existingUser = await this.pb.collection('users').getFirstListItem(
                    `username="${normalizedUsername}" && id!="${userId}"`
                );
                if (existingUser) {
                    throw new Error(`The username "${normalizedUsername}" is already taken by another account.`);
                }
            } catch (checkErr) {
                // 404 = no conflict found, that's good - proceed
                if (checkErr.status !== 404) {
                    throw checkErr;
                }
            }

            // 4. Update ONLY the username field (not email)
            // This avoids PocketBase's oldPassword requirement for email changes.
            // Login will still work because PocketBase's authWithPassword matches
            // against both username and email fields.
            const updatedUser = await this.pb.collection('users').update(userId, {
                username: normalizedUsername
            });

            // 5. Sync Profile record
            try {
                const profileData = {
                    full_name: updatedUser.full_name || cached?.name || normalizedUsername,
                    role: updatedUser.role || cached?.role || 'teacher'
                };

                try {
                    await this.pb.collection('profiles').update(userId, profileData);
                } catch (e) {
                    try {
                        const profile = await this.pb.collection('profiles').getFirstListItem(`user="${userId}"`);
                        await this.pb.collection('profiles').update(profile.id, profileData);
                    } catch (findErr) {
                        await this.pb.collection('profiles').create({
                            ...profileData,
                            user: userId,
                            id: userId
                        });
                    }
                }
            } catch (profileErr) {
                console.warn('Profile sync during username change failed:', profileErr.message);
            }

            // 6. Migrate Legacy Exams (Data Healing)
            if (oldUsername) {
                try {
                    const legacyExams = await this.pb.collection('exams').getFullList({
                        filter: `created_by="${oldUsername}"`
                    });

                    for (const exam of legacyExams) {
                        await this.pb.collection('exams').update(exam.id, {
                            created_by: userId
                        });
                        console.log(`Migrated exam ${exam.id} to new stable ID`);
                    }
                } catch (migrationErr) {
                    console.error('Exam migration failed:', migrationErr);
                }
            }

            // 7. Update local metadata cache
            if (cached) {
                cached.username = updatedUser.username;
                localStorage.setItem('cbt_user_meta', JSON.stringify(cached));
            }

            return updatedUser;
        } catch (error) {
            console.error('Username update failed:', error);

            if (error.status === 400 && error.data?.data?.username) {
                throw new Error(`The username "${newUsername}" is already taken. Please choose a different one.`);
            }

            const msg = (error.message || '').toLowerCase();
            if (msg.includes('fetch') || msg.includes('network')) {
                throw new Error('Unable to connect to the server. Please check your internet connection.');
            }
            throw new Error(error.message || 'Failed to update username. Please try again.');
        }
    }

    /**
     * Update user profile fields (updates both users and profiles collections)
     */
    async updateProfile(updates) {
        try {
            if (!this.pb.authStore.isValid) {
                throw new Error('Not authenticated');
            }

            const userId = this.pb.authStore.model.id;

            // 1. Update users collection (central identity)
            const userData = {};
            if (updates.schoolVersion !== undefined) userData.school_version = updates.schoolVersion;
            if (updates.full_name !== undefined) userData.full_name = updates.full_name;
            if (updates.role !== undefined) userData.role = updates.role;
            if (updates.class_level !== undefined) userData.class_level = updates.class_level;

            const updatedUser = await this.pb.collection('users').update(userId, userData);

            // 2. Update/Create profiles collection (used for admin/teacher lists)
            try {
                // Prepare profile data
                const profileData = {
                    user: userId
                };
                if (updates.schoolVersion !== undefined) profileData.school_version = updates.schoolVersion;
                if (updates.full_name !== undefined) profileData.full_name = updates.full_name;
                if (updates.role !== undefined) profileData.role = updates.role;
                if (updates.class_level !== undefined) profileData.class_level = updates.class_level;

                // Try updating directly using userId as ID first (common pattern in this app)
                try {
                    await this.pb.collection('profiles').update(userId, profileData);
                    console.log('Updated profile by direct ID');
                } catch (updateErr) {
                    // If direct ID update fails, search for the profile by user field
                    try {
                        const profile = await this.pb.collection('profiles').getFirstListItem(`user="${userId}"`);
                        await this.pb.collection('profiles').update(profile.id, profileData);
                        console.log('Updated profile by search');
                    } catch (findErr) {
                        // Profile truly doesn't exist, CREATE it
                        if (!profileData.role) profileData.role = updatedUser.role || 'teacher';
                        if (!profileData.full_name) profileData.full_name = updatedUser.full_name;

                        try {
                            // Try creating with userId as the record ID to ensure 1:1 uniqueness
                            await this.pb.collection('profiles').create({ ...profileData, id: userId });
                            console.log('Created profile with fixed ID');
                        } catch (createErr) {
                            // Fallback to auto-generated ID if the above fails (e.g. ID format mismatch)
                            await this.pb.collection('profiles').create(profileData);
                            console.log('Created profile with auto ID');
                        }
                    }
                }
            } catch (profileErr) {
                console.error('Profile sync failed:', profileErr.message);
                // We don't throw here to ensure the user update is still considered successful
            }

            // 3. Update local metadata cache
            const cached = this.getCurrentUser();
            if (cached) {
                if (updates.schoolVersion !== undefined) cached.schoolVersion = updates.schoolVersion;
                if (updates.full_name !== undefined) cached.name = updates.full_name;
                localStorage.setItem('cbt_user_meta', JSON.stringify(cached));
            }

            return updatedUser;
        } catch (error) {
            console.error('updateProfile error:', error);
            const msg = (error.message || '').toLowerCase();
            if (msg.includes('not authenticated') || msg.includes('not valid')) {
                throw new Error('Your session has expired. Please log in again.');
            } else if (msg.includes('fetch') || msg.includes('network')) {
                throw new Error('Unable to connect to the server. Please check your internet connection.');
            }
            throw new Error(error.message || 'Failed to update profile. Please try again.');
        }
    }



    /**
     * Join (or move to) a school by redeeming a code the school's admin issued.
     *
     * This is the ONLY way school_version gets set. The users/profiles rules reject any
     * attempt by the browser to write it, because school_version is the tenancy
     * boundary for exams and profiles — if the client could set it, a user could simply
     * declare themselves into another school and read its exams and answer keys.
     * The code is validated server-side by pb_hooks/school_join.pb.js.
     */
    async joinSchoolWithCode(code) {
        const trimmed = (code || '').trim().toUpperCase();
        if (!trimmed) throw new Error('Enter the registration code your school gave you.');

        const res = await fetch(`${this.pb.baseUrl}/api/cbt/join`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: this.pb.authStore.token
            },
            body: JSON.stringify({ code: trimmed })
        });

        let payload = {};
        try { payload = await res.json(); } catch (e) { /* non-JSON error body */ }

        if (!res.ok) {
            throw new Error(payload.message || 'That registration code could not be used.');
        }

        const schoolVersion = payload.schoolVersion || '';

        // Keep the cached identity in step, or the UI keeps showing the old school
        // until the next full login.
        try {
            const cached = this.getCurrentUser();
            if (cached) {
                cached.schoolVersion = schoolVersion;
                localStorage.setItem('cbt_user_meta', JSON.stringify(cached));
            }
            if (this.pb.authStore.model) {
                this.pb.authStore.model.school_version = schoolVersion;
            }
        } catch (e) {
            console.warn('joinSchoolWithCode: could not refresh cached identity', e);
        }

        // No cache flush needed: getExams() folds the school into its IDB cache key, so
        // a school change lands on a different key and simply misses rather than
        // serving the previous school's exams.

        return schoolVersion;
    }

    /** Admin: mint a registration code for their own school. */
    async createSchoolJoinCode({ expiresInHours, maxUses } = {}) {
        const res = await fetch(`${this.pb.baseUrl}/api/cbt/join/code`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: this.pb.authStore.token
            },
            body: JSON.stringify({ expiresInHours: expiresInHours, maxUses: maxUses })
        });

        let payload = {};
        try { payload = await res.json(); } catch (e) { /* non-JSON error body */ }

        if (!res.ok) {
            throw new Error(payload.message || 'Could not generate a registration code.');
        }
        return payload;
    }

    async getUsers(filters = {}) {
        const { forceRefresh, ...cacheFilters } = filters;
        const cacheKey = `users_${JSON.stringify(cacheFilters)}`;

        // Try IDB cache first
        if (window.idb && !forceRefresh) {
            try {
                const cached = await window.idb.getDashboardCache(cacheKey);
                if (cached && cached.data && cached.data.length > 0) {
                    const cachedUsers = cached.data;
                    return cacheFilters.role === 'student' && !cacheFilters.includeNonStudents
                        ? cachedUsers.filter(user => user.enrollment_status !== 'non_student')
                        : cachedUsers;
                }
            } catch (e) { }
        }

        try {
            const clauses = [];
            const params = {};

            if (cacheFilters.role) {
                clauses.push('role = {:role}');
                params.role = cacheFilters.role;
            }
            if (cacheFilters.schoolVersion) {
                clauses.push('school_version = {:schoolVersion}');
                params.schoolVersion = cacheFilters.schoolVersion;
            }

            const filterString = clauses.length > 0
                ? this.pb.filter(clauses.join(' && '), params)
                : '';

            const users = await this.pb.collection('profiles').getFullList({
                filter: filterString,
                sort: '-created'
            });

            // Deduplicate by User ID to ensure each physical user is only counted once
            const uniqueUsers = [];
            const seenUserIds = new Set();

            for (const user of users) {
                const userId = user.user || user.id;
                if (!seenUserIds.has(userId)) {
                    uniqueUsers.push(user);
                    seenUserIds.add(userId);
                }
            }

            // Cache the result
            if (window.idb) {
                try { await window.idb.saveDashboardCache(cacheKey, uniqueUsers); } catch (e) { }
            }

            const visibleUsers = cacheFilters.role === 'student' && !cacheFilters.includeNonStudents
                ? uniqueUsers.filter(user => user.enrollment_status !== 'non_student')
                : uniqueUsers;

            return visibleUsers;
        } catch (error) {
            console.error('getUsers error:', error);
            throw error;
        }
    }

    /**
     * Subscribe to profile updates
     */
    async subscribeToProfiles(callback) {
        try {
            return await this.pb.collection('profiles').subscribe('*', (e) => {
                callback(e);
            });
        } catch (error) {
            console.error('Subscription error:', error);
            throw error;
        }
    }

    /**
     * Unsubscribe from profile updates
     */
    async unsubscribeFromProfiles() {
        try {
            await this.pb.collection('profiles').unsubscribe('*');
        } catch (error) {
            console.error('Unsubscribe error:', error);
        }
    }

    /**
     * Subscribe to exam updates so clients can react immediately to schedule/status changes.
     */
    async subscribeToExams(callback) {
        try {
            return await this.pb.collection('exams').subscribe('*', (e) => {
                callback(e);
            });
        } catch (error) {
            console.error('Exam subscription error:', error);
            throw error;
        }
    }

    /**
     * Unsubscribe from exam updates.
     */
    async unsubscribeFromExams() {
        try {
            await this.pb.collection('exams').unsubscribe('*');
        } catch (error) {
            console.error('Exam unsubscribe error:', error);
        }
    }


    // --- Exams ---

    // --- Exams ---

    async getExams(filters = {}) {
        // Exclude forceRefresh from cache key so we update the same cache entry
        const { forceRefresh, ...cacheFilters } = filters;

        // Scope to the caller's school. The server rules already enforce this, but the
        // IndexedDB cache key is built purely from the filters — without the school in
        // it, an exam-hall machine shared by two schools would serve one school's
        // cached exams to the other school's student, entirely client-side and past
        // any API rule. super_admin is deliberately unscoped; it manages all tenants.
        const currentUser = this.getCurrentUser() || {};
        if (currentUser.role !== 'super_admin') {
            const sv = (cacheFilters.schoolVersion || currentUser.schoolVersion || '').trim();
            if (sv) cacheFilters.schoolVersion = sv;
        }

        const cacheKey = `exams_${JSON.stringify(cacheFilters)}`;

        // 1. Try IDB Cache first (max 3 minutes before refetching)
        const CACHE_MAX_AGE = 3 * 60 * 1000; // 3 minutes
        if (window.idb && !forceRefresh) {
            try {
                const cached = await window.idb.getDashboardCache(cacheKey);
                if (cached && cached.data && cached.data.length > 0) {
                    const age = Date.now() - (cached.cachedAt || 0);
                    if (age < CACHE_MAX_AGE && this._examDataComplete(cached.data)) {
                        console.log(`?? Serving exams from IDB cache (${Math.round(age / 1000)}s old)`);
                        return cached.data;
                    }
                    console.log(`?? Cache expired (${Math.round(age / 1000)}s old), fetching fresh data...`);
                }
            } catch (e) {
                console.warn('IDB Cache read error:', e);
            }
        }

        try {
            let filterString = '';

            if (filters.status) {
                filterString += `status="${filters.status}"`;
            }

            // Always exclude soft-deleted exams (archived with _deleted flag)
            if (!filters.includeDeleted) {
                if (filterString) filterString += ' && ';
                filterString += 'status!="archived"';
            }

            if (filters.teacherId) {
                if (filterString) filterString += ' && ';

                // For better compatibility with migrated data:
                // Search by User ID (preferred), or try to match current username/email
                // as some legacy records might use them instead of the UUID.
                let teacherFilter = `created_by="${filters.teacherId}"`;

                const currentUser = this.getCurrentUser();
                if (currentUser && currentUser.id === filters.teacherId) {
                    teacherFilter = `(created_by="${filters.teacherId}" || created_by="${currentUser.username}" || created_by="${currentUser.email}")`;
                }

                filterString += teacherFilter;
            }

            if (filters.targetClass) {
                if (filterString) filterString += ' && ';
                filterString += `(target_class="${filters.targetClass}" || target_class="All")`;
            }

            if (cacheFilters.schoolVersion) {
                if (filterString) filterString += ' && ';
                filterString += `school_version="${cacheFilters.schoolVersion}"`;
            }

            const options = {
                filter: filterString,
                sort: '-created'
            };

            if (filters.studentDashboard) {
                options.perPage = 50;
            }

            const exams = await this.pb.collection('exams').getFullList(options);
            const mappedData = exams.map(e => this._mapExam(e));

            // 2. Save to IDB (only if we got data — never overwrite good cache with empty)
            if (window.idb && mappedData.length > 0) {
                await window.idb.saveDashboardCache(cacheKey, mappedData);
                await window.idb.saveExams(mappedData);
            }

            return mappedData;
        } catch (error) {
            // Fallback to cache even if empty/old on network error
            if (window.idb) {
                try {
                    const cached = await window.idb.getDashboardCache(cacheKey);
                    if (cached) return cached.data;
                } catch (e) { /* ignore */ }
            }
            throw error;
        }
    }

    async getExamSummaries(filters = {}) {
        const _p = _perf.start('getExamSummaries');
        const { forceRefresh, ...cacheFilters } = filters;
        const cacheKey = `examSummaries_${JSON.stringify(cacheFilters)}`;

        const CACHE_MAX_AGE = 2 * 60 * 1000; // 2 minutes — short TTL so schedule changes propagate quickly
        if (window.idb && !forceRefresh) {
            try {
                const cached = await window.idb.getDashboardCache(cacheKey);
                if (cached && cached.data && cached.data.length > 0) {
                    const age = Date.now() - (cached.cachedAt || 0);
                    if (age < CACHE_MAX_AGE) {
                        console.log(`?? Serving exam summaries from cache (${Math.round(age / 1000)}s old)`);
                        _perf.end(_p, { source: 'cache', count: cached.data.length });
                        return cached.data;
                    }
                }
            } catch (e) {
                console.warn('IDB Cache read error:', e);
            }
        }

        try {
            let filterString = '';

            if (filters.status) {
                filterString += `status="${filters.status}"`;
            }

            if (!filters.includeDeleted) {
                if (filterString) filterString += ' && ';
                filterString += 'status!="archived"';
            }

            if (filters.teacherId) {
                if (filterString) filterString += ' && ';
                let teacherFilter = `created_by="${filters.teacherId}"`;
                const currentUser = this.getCurrentUser();
                if (currentUser && currentUser.id === filters.teacherId) {
                    teacherFilter = `(created_by="${filters.teacherId}" || created_by="${currentUser.username}" || created_by="${currentUser.email}")`;
                }
                filterString += teacherFilter;
            }

            if (filters.targetClass) {
                if (filterString) filterString += ' && ';
                filterString += `(target_class="${filters.targetClass}" || target_class="All")`;
            }

            const options = {
                filter: filterString,
                sort: '-created',
                fields: 'id,title,subject,target_class,duration,pass_score,status,created_by,created,updated,scheduled_date,scramble_questions,question_count,has_theory,theory_count,extensions,global_extension',
                fullList: true
            };

            if (filters.studentDashboard) {
                options.perPage = 50;
            }

            const exams = await this._rawList('exams', options);
            const mappedData = exams.map(e => this._mapExamSummary(e));

            if (window.idb && mappedData.length > 0) {
                await window.idb.saveDashboardCache(cacheKey, mappedData);
            }

            _perf.end(_p, { source: 'network', count: mappedData.length, size: JSON.stringify(mappedData).length });
            return mappedData;
        } catch (error) {
            if (window.idb) {
                try {
                    const cached = await window.idb.getDashboardCache(cacheKey);
                    if (cached) return cached.data;
                } catch (e) { /* ignore */ }
            }
            throw error;
        }
    }

    async getExamById(id, summaryUpdatedAt) {
        const _p = _perf.start('getExamById');
        // 1. Try IDB first with freshness check
        if (window.idb) {
            try {
                const cachedExam = await window.idb.getExam(id);
                if (cachedExam) {
                    // Reject summaries that leaked into the exams store (questions is null/missing)
                    if (!Array.isArray(cachedExam.questions) || cachedExam.questions.length === 0) {
                        console.warn(`?? Exam ${id} in IDB has no questions (likely a summary), skipping cache`);
                        // Clean up the polluted entry
                        try { await window.idb.deleteExam(id); } catch (_) { /* best effort cleanup */ }
                    } else if (summaryUpdatedAt && cachedExam.updatedAt === summaryUpdatedAt) {
                        // If we have a summary timestamp, check freshness
                        console.log(`?? Serving exam ${id} from IDB (fresh)`);
                        _perf.end(_p, { source: 'cache-fresh' });
                        return cachedExam;
                    } else if (!summaryUpdatedAt) {
                        // No summary to compare — serve cached as before
                        console.log(`?? Serving exam ${id} from IDB`);
                        _perf.end(_p, { source: 'cache' });
                        return cachedExam;
                    } else {
                        // Summary is newer — fall through to network fetch
                        console.log(`?? Exam ${id} stale in IDB, fetching fresh...`);
                    }
                }
            } catch (e) { console.warn(e); }
        }

        try {
            const exam = await this.pb.collection('exams').getOne(id);
            const mappedExam = this._mapExam(exam);

            // 2. Save to IDB
            if (window.idb) {
                await window.idb.saveExam(mappedExam);
            }

            _perf.end(_p, { source: 'network', size: JSON.stringify(mappedExam).length });
            return mappedExam;
        } catch (err) {
            throw err;
        }
    }

    async createExam(examData) {
        const clientGeneratedId = examData._clientId || `exam_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

        // Check for existing exam
        try {
            const existing = await this.pb.collection('exams').getFirstListItem(`client_id="${clientGeneratedId}"`);
            if (existing) {
                console.log('Exam already exists (duplicate prevented), returning existing:', existing.id);
                return await this.getExamById(existing.id);
            }
        } catch (checkErr) {
            // No existing exam found, continue
        }

        try {
            const questions = examData.questions || [];
            const theoryQs = questions.filter(q => q.type === 'theory');
            const data = {
                title: examData.title,
                school_level: examData.schoolLevel || null,
                subject: examData.subject,
                target_class: examData.targetClass,
                duration: examData.duration,
                pass_score: examData.passScore,
                instructions: examData.instructions,
                theory_instructions: examData.theoryInstructions || null,
                questions: questions,
                status: examData.status || 'draft',
                created_by: examData.createdBy,
                // Tenancy. Falls back to the signed-in user's school so an exam is
                // never created unscoped — an unscoped exam becomes invisible to its
                // own students once the exams rules are tightened.
                school_version: examData.schoolVersion
                    || (this.getCurrentUser() || {}).schoolVersion
                    || '',
                scheduled_date: examData.scheduledDate || null,
                scramble_questions: examData.scrambleQuestions || false,
                proctoring: examData.proctoring || 'off',
                client_id: clientGeneratedId,
                question_count: questions.length,
                has_theory: theoryQs.length > 0,
                theory_count: theoryQs.length
            };

            const created = await this.pb.collection('exams').create(data);
            const mappedExam = this._mapExam(created);

            // 3. Update Cache Manually
            if (window.idb) {
                await window.idb.saveExam(mappedExam);
                // Smart Update: Add to teacher's dashboard list
                await this._updateDashboardCacheList(mappedExam, 'add');
            }

            // V2B+V2D: Bump dashboard version — awaited so failures are visible
            try {
                await this._bumpDashboardVersion(examData.targetClass);
            } catch (e) {
                console.error('[VersionBump] Failed during createExam:', e.message || e);
            }

            return mappedExam;
        } catch (error) {
            console.error('createExam error:', error, 'data:', error.data);
            const parsed = this._parseExamError(error);
            if (parsed) {
                throw new Error(parsed);
            }
            throw new Error('Unable to save the exam. Please check all fields are filled in correctly and try again.');
        }
    }

    async updateExam(id, updates) {
        try {
            const existingExamRow = await this.pb.collection('exams').getOne(id);
            const existingExam = this._mapExam(existingExamRow);
            const resolvedTargetClass = updates.targetClass !== undefined
                ? updates.targetClass
                : existingExam.targetClass;
            const data = {};
            if (updates.title) data.title = updates.title;
            if (updates.subject) data.subject = updates.subject;
            if (updates.targetClass !== undefined) data.target_class = updates.targetClass;
            if (updates.duration) data.duration = updates.duration;
            if (updates.passScore !== undefined) data.pass_score = updates.passScore;
            if (updates.instructions) data.instructions = updates.instructions;
            if (updates.questions !== undefined) {
                data.questions = updates.questions;
                const theoryQs = updates.questions.filter(q => q.type === 'theory');
                data.question_count = updates.questions.length;
                data.has_theory = theoryQs.length > 0;
                data.theory_count = theoryQs.length;
            }
            if (updates.status) data.status = updates.status;
            if (updates.extensions !== undefined) data.extensions = updates.extensions;
            if (updates.globalExtension !== undefined) data.global_extension = updates.globalExtension;
            if (updates.scheduledDate !== undefined) data.scheduled_date = updates.scheduledDate;
            if (updates.scrambleQuestions !== undefined) data.scramble_questions = updates.scrambleQuestions;
            if (updates.proctoring !== undefined) data.proctoring = updates.proctoring;

            const mergedExamForRegrade = {
                ...existingExam,
                ...updates,
                passScore: updates.passScore !== undefined ? updates.passScore : existingExam.passScore,
                questions: updates.questions !== undefined ? updates.questions : existingExam.questions
            };
            const shouldRegradeResults =
                this._getExamRegradeFingerprint(existingExam) !== this._getExamRegradeFingerprint(mergedExamForRegrade);

            const updated = await this.pb.collection('exams').update(id, data);
            const mappedExam = this._mapExam(updated);

            // Update Cache Manually
            if (window.idb) {
                await window.idb.saveExam(mappedExam);
                await this._updateDashboardCacheList(mappedExam, 'update');
            }

            // V2B+V2D: Bump dashboard version — awaited so failures are visible
            try {
                await this._bumpDashboardVersion(resolvedTargetClass);
                if (existingExam.targetClass && existingExam.targetClass !== resolvedTargetClass) {
                    await this._bumpDashboardVersion(existingExam.targetClass);
                }
            } catch (e) {
                console.error('[VersionBump] Failed during updateExam:', e.message || e);
            }

            if (shouldRegradeResults) {
                try {
                    await this._regradeSubmittedResultsForExam(mappedExam);
                } catch (regradeError) {
                    console.error('Exam updated but result regrade failed:', regradeError);
                    throw new Error('Exam updated, but submitted results could not be recalculated automatically.');
                }
            }

            return mappedExam;
        } catch (error) {
            console.error('updateExam error:', error, 'data:', error.data);
            const parsed = this._parseExamError(error);
            if (parsed) {
                throw new Error(parsed);
            }
            throw new Error('Unable to update the exam. Please check all fields are filled in correctly and try again.');
        }
    }

    async deleteExam(id) {
        try {
            // Soft-delete: Mark exam as archived with _deleted flag in extensions.
            // We use 'archived' status (a valid PocketBase select value) and store
            // _deleted: true in extensions JSON field to distinguish from manual archival.
            // This preserves all student results for admin reporting and cumulative records.
            const existing = await this.pb.collection('exams').getOne(id);
            const extensions = existing.extensions || {};
            extensions._deleted = true;
            extensions._deletedAt = new Date().toISOString();

            await this.pb.collection('exams').update(id, {
                status: 'archived',
                extensions: extensions
            });

            // Remove from teacher's dashboard cache
            if (window.idb) {
                await window.idb.deleteExam(id);
                await this._updateDashboardCacheList({ id, createdBy: this.getCurrentUser()?.id }, 'delete');
            }

            // V2B+V2D: Bump dashboard version — awaited so failures are visible
            try {
                await this._bumpDashboardVersion(existing.target_class);
            } catch (e) {
                console.error('[VersionBump] Failed during deleteExam:', e.message || e);
            }

            return true;
        } catch (error) {
            throw error;
        }
    }

    // --- Dashboard Versions (V2B) ---

    async _bumpDashboardVersion(targetClass) {
        const keys = [];
        if (targetClass && targetClass !== 'All') {
            keys.push(`student_exam_feed:${targetClass}`);
        }
        keys.push('student_exam_feed:_global');

        let bumped = 0;
        for (const feedKey of keys) {
            for (let attempt = 1; attempt <= 2; attempt++) {
                try {
                    const existing = await this.pb.collection('dashboard_versions').getFirstListItem(`feed_key="${feedKey}"`);
                    await this.pb.collection('dashboard_versions').update(existing.id, {
                        version: (existing.version || 0) + 1
                    });
                    console.log(`[VersionBump] Bumped ${feedKey} to ${(existing.version || 0) + 1}`);
                    bumped++;
                    break; // success, no retry needed
                } catch (e) {
                    if (attempt === 1 && e.status !== 404) {
                        console.warn(`[VersionBump] Attempt 1 failed for ${feedKey}, retrying...`, e.message || e);
                        continue; // retry
                    }
                    // Record doesn't exist yet — create it with version 1
                    try {
                        await this.pb.collection('dashboard_versions').create({
                            feed_key: feedKey,
                            version: 1
                        });
                        console.log(`[VersionBump] Created ${feedKey} at version 1`);
                        bumped++;
                        break;
                    } catch (createErr) {
                        console.error(`[VersionBump] FAILED to bump ${feedKey} after ${attempt} attempts:`, createErr.message || createErr);
                    }
                }
            }
        }
        if (bumped === 0) {
            console.error('[VersionBump] WARNING: No feed keys were bumped! Students may not see this change.');
        }
        return bumped;
    }

    // NOTE: dashboard_versions should be readable by all authenticated users (lightweight feed metadata).
    // Code must still work safely if backend rules are not yet updated.
    async getDashboardVersion(feedKey) {
        const _p = _perf.start('getDashboardVersion');
        try {
            const record = await this.pb.collection('dashboard_versions').getFirstListItem(`feed_key="${feedKey}"`);
            _perf.end(_p, { source: 'network' });
            return record.version || 0;
        } catch (e) {
            _perf.end(_p, { source: 'miss' });
            console.warn('[DashboardVersion] Version unavailable, using cache-first fallback');
            return null;
        }
    }

    /**
     * Helper to manually update dashboard lists in cache
     * This avoids needing to re-fetch the whole list
     */
    async _updateDashboardCacheList(exam, action) {
        if (!window.idb) return;

        // Update all dashboard cache keys that might hold this exam

        // 1. Teacher Cache: { teacherId: ... }
        if (exam.createdBy) {
            const teacherKey = `exams_${JSON.stringify({ teacherId: exam.createdBy })}`;
            await this._performCacheListUpdate(teacherKey, exam, action);

            // Summary cache for teacher
            const teacherSummaryKey = `examSummaries_${JSON.stringify({ teacherId: exam.createdBy })}`;
            await this._performCacheListUpdate(teacherSummaryKey, this._toSummaryExam(exam), action);
        }

        // 2. Student Dashboard: { status: 'active', studentDashboard: true }
        const studentKey = `exams_${JSON.stringify({ status: 'active', studentDashboard: true })}`;
        await this._performCacheListUpdate(studentKey, exam, action, true);

        // Summary cache for student
        const studentSummaryKey = `examSummaries_${JSON.stringify({ status: 'active', studentDashboard: true })}`;
        await this._performCacheListUpdate(studentSummaryKey, this._toSummaryExam(exam), action, true);

        // 3. Student offline fallback key
        await this._performCacheListUpdate('exams_list', exam, action, true);

        // 4. Admin Dashboard: {} (no filters except forceRefresh which is stripped)
        const adminKey = `exams_${JSON.stringify({})}`;
        await this._performCacheListUpdate(adminKey, exam, action);

        // Summary cache for admin
        const adminSummaryKey = `examSummaries_${JSON.stringify({})}`;
        await this._performCacheListUpdate(adminSummaryKey, this._toSummaryExam(exam), action);
    }

    _toSummaryExam(exam) {
        if (!exam) return exam;
        const { questions, instructions, ...summary } = exam;
        return { ...summary, questions: null };
    }

    async _performCacheListUpdate(key, exam, action, isStudentView = false) {
        try {
            const cached = await window.idb.getDashboardCache(key);
            if (cached && cached.data) {
                let list = cached.data;
                const index = list.findIndex(e => e.id === exam.id);

                if (action === 'add') {
                    if (isStudentView && exam.status !== 'active') return; // Don't add drafts to student
                    if (index === -1) {
                        list.unshift(exam); // Add to top
                    }
                } else if (action === 'update') {
                    if (index !== -1) {
                        if (isStudentView && exam.status !== 'active') {
                            list.splice(index, 1); // Remove if no longer active
                        } else {
                            list[index] = exam; // Update
                        }
                    } else if (isStudentView && exam.status === 'active') {
                        list.unshift(exam); // Add if now active
                    }
                } else if (action === 'delete') {
                    if (index !== -1) list.splice(index, 1);
                }

                await window.idb.saveDashboardCache(key, list);
                console.log(`?? Smart-updated cache for ${key}`);
            }
        } catch (e) {
            console.warn('Cache manual update failed', e);
        }
    }

    _parseExamError(error) {
        const msg = (error.message || '').toLowerCase();
        const fieldErrors = error.data?.data || error.response?.data?.data || {};
        const fieldLabels = {
            title: 'Exam Title',
            subject: 'Subject',
            target_class: 'Target Class',
            school_level: 'School Level',
            duration: 'Duration',
            pass_score: 'Passing Score',
            instructions: 'Instructions',
            questions: 'Questions',
            created_by: 'Creator',
            scheduled_date: 'Scheduled Date',
            status: 'Status'
        };

        // Check for field-level validation errors from PocketBase
        const missingFields = [];
        const invalidFields = [];
        for (const [field, err] of Object.entries(fieldErrors)) {
            const label = fieldLabels[field] || field;
            if (err.code === 'validation_required' || err.code === 'validation_not_blank') {
                missingFields.push(label);
            } else if (err.code) {
                invalidFields.push(label);
            }
        }

        if (missingFields.length > 0) {
            return `The following required fields are missing: ${missingFields.join(', ')}. Please fill them in and try again.`;
        }
        if (invalidFields.length > 0) {
            return `There's a problem with: ${invalidFields.join(', ')}. Please check these fields and try again.`;
        }

        // Network errors
        if (msg.includes('fetch') || msg.includes('network') || msg.includes('timeout') || msg.includes('failed to fetch')) {
            return 'NETWORK_ERROR';
        }
        // Auth errors
        if (msg.includes('not authenticated') || msg.includes('not valid') || msg.includes('token') || error.status === 401 || error.status === 403) {
            return 'AUTH_ERROR';
        }
        // Payload too large
        if (msg.includes('too large') || msg.includes('payload') || msg.includes('size') || error.status === 413) {
            return 'SIZE_ERROR';
        }

        // If PocketBase gave a message but no field details, use it
        if (error.data?.message && error.data.message !== error.message) {
            return error.data.message;
        }

        return null;
    }

    _mapExam(dbExam) {
        if (!dbExam) return null;
        const questions = dbExam.questions || [];
        return {
            id: dbExam.id,
            title: dbExam.title,
            subject: dbExam.subject,
            targetClass: dbExam.target_class,
            duration: dbExam.duration,
            passScore: dbExam.pass_score,
            instructions: dbExam.instructions,
            questions: questions,
            status: dbExam.status,
            createdBy: dbExam.created_by,
            schoolVersion: dbExam.school_version || '',
            createdAt: dbExam.created,
            updatedAt: dbExam.updated,
            extensions: dbExam.extensions || {},
            globalExtension: dbExam.global_extension || null,
            scheduledDate: dbExam.scheduled_date || null,
            scrambleQuestions: dbExam.scramble_questions || false,
            questionCount: dbExam.question_count ?? questions.length,
            hasTheory: dbExam.has_theory ?? questions.some(q => q.type === 'theory'),
            theoryCount: dbExam.theory_count ?? questions.filter(q => q.type === 'theory').length,
            // Blank means off, so every exam that predates the field stays unproctored.
            proctoring: dbExam.proctoring || 'off'
        };
    }

    _mapExamSummary(dbExam) {
        if (!dbExam) return null;
        return {
            id: dbExam.id,
            title: dbExam.title,
            subject: dbExam.subject,
            targetClass: dbExam.target_class,
            duration: dbExam.duration,
            passScore: dbExam.pass_score,
            questions: null,
            status: dbExam.status,
            createdBy: dbExam.created_by,
            createdAt: dbExam.created,
            updatedAt: dbExam.updated,
            extensions: dbExam.extensions || {},
            globalExtension: dbExam.global_extension || null,
            scheduledDate: dbExam.scheduled_date || null,
            scrambleQuestions: dbExam.scramble_questions || false,
            questionCount: dbExam.question_count || 0,
            hasTheory: dbExam.has_theory || false,
            theoryCount: dbExam.theory_count || 0,
            proctoring: dbExam.proctoring || 'off'
        };
    }

    _buildResultExamSnapshot(exam) {
        if (!exam) return {};
        return {
            exam_title: exam.title || '',
            exam_subject: exam.subject || '',
            exam_target_class: exam.targetClass || exam.target_class || '',
            exam_duration: exam.duration ?? null,
            exam_has_theory: !!(exam.hasTheory ?? exam.has_theory),
            exam_theory_count: exam.theoryCount ?? exam.theory_count ?? 0
        };
    }

    _mapResultExamSnapshot(dbResult) {
        return {
            examTitle: dbResult.exam_title || '',
            examSubject: dbResult.exam_subject || '',
            examTargetClass: dbResult.exam_target_class || '',
            examDuration: dbResult.exam_duration ?? null,
            examHasTheory: !!dbResult.exam_has_theory,
            examTheoryCount: dbResult.exam_theory_count ?? 0
        };
    }

    _resultSnapshotsComplete(results = []) {
        return results.every(result => !!(result.examTitle || result.exam_title) && !!(result.examSubject || result.exam_subject));
    }

    _examDataComplete(exams = []) {
        return exams.every(exam => !!exam && !!exam.id && !!exam.title && !!exam.subject);
    }

    _gradeExamAnswers(exam, answers = {}) {
        let score = 0;
        let totalPoints = 0;

        const questions = Array.isArray(exam && exam.questions) ? exam.questions : [];
        questions.forEach(q => {
            const points = parseFloat(q.points) || 0.5;

            if (q.type === 'theory') {
                return;
            }

            totalPoints += points;
            const answer = answers[q.id];

            if (q.type === 'fill_blank') {
                if (answer && q.correctAnswer &&
                    answer.trim().toLowerCase() === q.correctAnswer.trim().toLowerCase()) {
                    score += points;
                }
            } else if (q.type === 'match') {
                if (answer) {
                    let allCorrect = true;
                    q.pairs.forEach((pair, idx) => {
                        if (answer[idx] !== pair.right) allCorrect = false;
                    });
                    if (allCorrect) score += points;
                }
            } else if (q.type === 'image_multi') {
                if (answer && q.subQuestions) {
                    let correctCount = 0;
                    q.subQuestions.forEach(subQ => {
                        if (answer[subQ.id] === subQ.correctAnswer) {
                            correctCount++;
                        }
                    });
                    const pointsPerSubQ = points / q.subQuestions.length;
                    score += correctCount * pointsPerSubQ;
                }
            } else if (answer && q.options) {
                const correctOpt = q.options.find(o => o.isCorrect);
                if (correctOpt && correctOpt.id === answer) {
                    score += points;
                }
            }
        });

        return { score, totalPoints };
    }

    _getExamRegradeFingerprint(examLike = {}) {
        const questions = Array.isArray(examLike.questions) ? examLike.questions : [];
        const normalizedQuestions = questions.map(q => {
            const base = {
                id: q.id || null,
                type: q.type || null,
                points: Number.parseFloat(q.points) || 0
            };

            if (q.type === 'theory') {
                return base;
            }

            if (q.type === 'fill_blank') {
                return {
                    ...base,
                    correctAnswer: q.correctAnswer || ''
                };
            }

            if (q.type === 'match') {
                return {
                    ...base,
                    pairs: Array.isArray(q.pairs)
                        ? q.pairs.map(pair => ({
                            left: pair.left || '',
                            right: pair.right || ''
                        }))
                        : []
                };
            }

            if (q.type === 'image_multi') {
                return {
                    ...base,
                    subQuestions: Array.isArray(q.subQuestions)
                        ? q.subQuestions.map(subQ => ({
                            id: subQ.id || null,
                            correctAnswer: subQ.correctAnswer || ''
                        }))
                        : []
                };
            }

            return {
                ...base,
                options: Array.isArray(q.options)
                    ? q.options.map(opt => ({
                        id: opt && typeof opt === 'object' ? opt.id || null : opt,
                        isCorrect: !!(opt && typeof opt === 'object' && opt.isCorrect)
                    }))
                    : []
            };
        });

        return JSON.stringify({
            passScore: examLike.passScore ?? examLike.pass_score ?? 50,
            questions: normalizedQuestions
        });
    }

    _getTheoryScoreSummary(exam, flags = {}) {
        const theoryPossible = (Array.isArray(exam && exam.questions) ? exam.questions : []).reduce((sum, q) => {
            if (q.type !== 'theory') return sum;
            return sum + (Number.parseFloat(q.points) || 0.5);
        }, 0);

        const toFiniteNumber = (value) => {
            if (value === undefined || value === null || value === '') return null;
            const parsed = Number(value);
            return Number.isFinite(parsed) ? parsed : null;
        };
        const manualTheoryScore = toFiniteNumber(flags._manualTheoryScore);
        const manualTheoryTotal = toFiniteNumber(flags._manualTheoryTotal);
        const theoryScores = (flags._theoryScores && typeof flags._theoryScores === 'object') ? flags._theoryScores : {};
        const savedTheoryPoints = Object.values(theoryScores).reduce((sum, value) => {
            const parsed = Number(value);
            return Number.isFinite(parsed) ? sum + parsed : sum;
        }, 0);

        return {
            theoryPoints: manualTheoryScore !== null ? manualTheoryScore : savedTheoryPoints,
            theoryTotalPoints: manualTheoryTotal !== null ? manualTheoryTotal : theoryPossible
        };
    }

    async _regradeSubmittedResultsForExam(exam) {
        if (!exam || !exam.id) {
            return { scanned: 0, updated: 0, skipped: 0 };
        }

        const resultRows = await this._rawList('results', {
            filter: `exam_id="${exam.id}"`,
            fullList: true,
            fields: 'id,exam_id,student_id,answers,score,total_points,pass_score,passed,submitted_at,flags,created,updated,exam_title,exam_subject,exam_target_class,exam_duration,exam_has_theory,exam_theory_count'
        });

        if (!Array.isArray(resultRows) || resultRows.length === 0) {
            return { scanned: 0, updated: 0, skipped: 0 };
        }

        const regradedResults = [];
        let updated = 0;
        let skipped = 0;

        for (const row of resultRows) {
            const flags = row.flags || {};
            const status = flags._status || 'completed';

            if (status === 'in-progress') {
                skipped++;
                continue;
            }

            const answers = row.answers || {};
            const { score: objectivePoints, totalPoints: objectiveTotalPoints } = this._gradeExamAnswers(exam, answers);
            const { theoryPoints, theoryTotalPoints } = this._getTheoryScoreSummary(exam, flags);
            // CA (continuous assessment) lives outside the exam questions —
            // carry it through the regrade instead of wiping it
            const caScoreParsed = Number(flags._caScore);
            const caTotalParsed = Number(flags._caTotal);
            const caPoints = Number.isFinite(caScoreParsed) ? caScoreParsed : 0;
            const caTotalPoints = Number.isFinite(caTotalParsed) ? caTotalParsed : 0;
            const totalPoints = Number(objectiveTotalPoints) + Number(theoryTotalPoints) + caTotalPoints;
            const pointsScored = Number(objectivePoints) + Number(theoryPoints) + caPoints;
            const passScore = exam.passScore ?? 50;
            const percentage = totalPoints > 0 ? Math.round((pointsScored / totalPoints) * 100) : 0;

            const updatedFlags = {
                ...flags,
                _objective_total_points: objectiveTotalPoints,
                _objective_points_scored: objectivePoints,
                _real_total_points: totalPoints,
                _real_points_scored: pointsScored,
                _lastRegradedAt: new Date().toISOString()
            };

            const rowUpdated = await this.pb.collection('results').update(row.id, {
                score: percentage,
                total_points: totalPoints,
                pass_score: passScore,
                passed: percentage >= passScore,
                flags: updatedFlags,
                ...this._buildResultExamSnapshot(exam)
            });

            regradedResults.push(this._mapResult(rowUpdated));
            updated++;
        }

        if (window.idb && regradedResults.length > 0) {
            try {
                await window.idb.saveResults(regradedResults);
            } catch (e) {
                console.warn('Could not refresh cached results after regrade:', e);
            }
        }

        return { scanned: resultRows.length, updated, skipped };
    }

    // --- Results ---

    async saveResult(resultData) {
        const examSnapshot = this._buildResultExamSnapshot(resultData.examSnapshot || {});
        const flags = {
            ...(resultData.flags || {}),
            _status: 'completed',
            _studentName: resultData.studentName ?? (resultData.flags && resultData.flags._studentName) ?? ''
        };
        delete flags._reopenedForExtension;
        delete flags._reopenedAt;
        delete flags._previousScore;
        delete flags._previousSubmittedAt;
        const data = {
            exam_id: resultData.examId,
            student_id: resultData.studentId,
            score: resultData.score,
            total_points: resultData.totalPoints,
            answers: resultData.answers,
            flags,
            // Trusted server time when available — a hall computer with a
            // wrong clock must not stamp submissions in the past/future
            submitted_at: (this.getTrustedNow() || new Date()).toISOString(),
            ...examSnapshot
        };

        try {
            // Try to find existing result first
            let result;
            try {
                const existing = await this.pb.collection('results').getFirstListItem(
                    `exam_id="${resultData.examId}" && student_id="${resultData.studentId}"`
                );
                // Update existing
                const updated = await this.pb.collection('results').update(existing.id, data);
                result = this._mapResult(updated);
            } catch (notFoundErr) {
                // Create new
                const created = await this.pb.collection('results').create(data);
                result = this._mapResult(created);
            }

            // Ensure studentName is set (PocketBase response has no expand)
            if (result && (!result.studentName || result.studentName === 'Unknown') && resultData.studentName) {
                result.studentName = resultData.studentName;
            }
            console.log(`[ResultIdentity] submission snapshot saved for result ${result.id} — name: "${result.studentName}"`);

            // Update IDB Results Cache
            if (window.idb) {
                await window.idb.saveResults([result]);
            }
            return result;

        } catch (err) {
            if (this.isNetworkError(err)) {
                const pending = JSON.parse(localStorage.getItem('cbt_pending_submissions') || '[]');
                data._local_id = Date.now();
                pending.push(data);
                localStorage.setItem('cbt_pending_submissions', JSON.stringify(pending));

                // Also save to IDB Pending
                if (window.idb) {
                    await window.idb.queuePendingSubmission(data);
                }

                throw new Error('Saved Offline');
            }
            throw err;
        }
    }

    async startExamSession(examId, studentId, studentName) {
        try {
            // Check if exists
            try {
                const existing = await this.pb.collection('results').getFirstListItem(
                    `exam_id="${examId}" && student_id="${studentId}"`
                );
                // V2E: Backfill _studentName if missing on existing in-progress record
                if (studentName && existing.flags && !existing.flags._studentName) {
                    try {
                        await this.pb.collection('results').update(existing.id, {
                            flags: { ...existing.flags, _studentName: studentName }
                        });
                        console.log(`[ResultIdentity] Backfilled _studentName on existing session ${existing.id}`);
                    } catch (e) { /* best effort */ }
                }
                return; // Already exists
            } catch (notFoundErr) {
                // Create new session marker with student name snapshot
                await this.pb.collection('results').create({
                    exam_id: examId,
                    student_id: studentId,
                    flags: {
                        _status: 'in-progress',
                        _started_at: new Date().toISOString(),
                        _studentName: studentName || ''
                    },
                    score: 0,
                    total_points: 0,
                    answers: {}
                });
                console.log(`[ResultIdentity] Session created with _studentName for exam ${examId}`);
            }
        } catch (error) {
            console.error('Failed to start session', error);
        }
    }

    async getResults(filters = {}) {
        // Exclude forceRefresh from cache key
        const { forceRefresh, ...cacheFilters } = filters;
        const cacheKey = `results_${JSON.stringify(cacheFilters)}`;

        // 1. Try IDB Cache (max 3 minutes before refetching)
        const CACHE_MAX_AGE = 3 * 60 * 1000;
        if (window.idb && !forceRefresh) {
            try {
                const cached = await window.idb.getDashboardCache(cacheKey);
                if (cached && cached.data && cached.data.length > 0) {
                    const age = Date.now() - (cached.cachedAt || 0);
                    if (age < CACHE_MAX_AGE && this._resultSnapshotsComplete(cached.data)) {
                        return cached.data;
                    }
                }
            } catch (e) { }
        }

        try {
            let filterString = '';

            if (filters.studentId) {
                filterString += `student_id="${filters.studentId}"`;
            }

            if (filters.examId) {
                if (filterString) filterString += ' && ';
                filterString += `exam_id="${filters.examId}"`;
            }

            const options = {
                filter: filterString,
                sort: '-submitted_at'
            };

            if (filters.studentDashboard) {
                options.perPage = 100;
            }

            const results = await this.pb.collection('results').getFullList(options);
            const mappedResults = results.map(r => this._mapResult(r));

            // 2. Save to IDB (only if we got data — never overwrite good cache with empty)
            if (window.idb && mappedResults.length > 0) {
                await window.idb.saveDashboardCache(cacheKey, mappedResults);
                await window.idb.saveResults(mappedResults);
            }

            return mappedResults;
        } catch (error) {
            // Fallback
            if (window.idb) {
                const cached = await window.idb.getDashboardCache(cacheKey);
                if (cached) return cached.data;
            }
            throw error;
        }
    }

    async getResultSummaries(filters = {}) {
        const _p = _perf.start('getResultSummaries');
        const { forceRefresh, ...cacheFilters } = filters;
        const cacheKey = `resultSummaries_${JSON.stringify(cacheFilters)}`;

        const CACHE_MAX_AGE = 10 * 60 * 1000; // 10 minutes
        if (window.idb && !forceRefresh) {
            try {
                const cached = await window.idb.getDashboardCache(cacheKey);
                if (cached && cached.data && cached.data.length > 0) {
                    const age = Date.now() - (cached.cachedAt || 0);
                    if (age < CACHE_MAX_AGE) {
                        console.log(`?? Serving result summaries from cache (${Math.round(age / 1000)}s old)`);
                        _perf.end(_p, { source: 'cache', count: cached.data.length });
                        return cached.data;
                    }
                }
            } catch (e) { }
        }

        try {
            let filterString = '';

            if (filters.studentId) {
                filterString += `student_id="${filters.studentId}"`;
            }

            if (filters.examId) {
                if (filterString) filterString += ' && ';
                filterString += `exam_id="${filters.examId}"`;
            }

            const options = {
                filter: filterString,
                sort: '-submitted_at',
                fields: 'id,exam_id,student_id,score,total_points,pass_score,passed,submitted_at,flags,created,updated,exam_title,exam_subject,exam_target_class,exam_duration,exam_has_theory,exam_theory_count',
                fullList: true
            };

            if (filters.studentDashboard) {
                options.perPage = 100;
            }

            const results = await this._rawList('results', options);
            const mappedResults = results.map(r => this._mapResultSummary(r));

            if (window.idb && mappedResults.length > 0) {
                await window.idb.saveDashboardCache(cacheKey, mappedResults);
            }

            _perf.end(_p, { source: 'network', count: mappedResults.length, size: JSON.stringify(mappedResults).length });
            return mappedResults;
        } catch (error) {
            if (window.idb) {
                try {
                    const cached = await window.idb.getDashboardCache(cacheKey);
                    if (cached) return cached.data;
                } catch (e) { /* ignore */ }
            }
            throw error;
        }
    }

    _mapResult(dbResult) {
        if (!dbResult) return null;

        let status = 'completed';
        if (dbResult.flags && dbResult.flags._status) {
            status = dbResult.flags._status;
        }

        // Get student name from expanded relation (check multiple possible fields)
        let studentName = 'Unknown';
        if (dbResult.expand && dbResult.expand.student_id) {
            const expanded = dbResult.expand.student_id;
            studentName = expanded.full_name || expanded.name || expanded.username || 'Unknown';
        }
        // Fallback: check if the flags contain student name (saved during submission)
        if (studentName === 'Unknown' && dbResult.flags && dbResult.flags._studentName) {
            studentName = dbResult.flags._studentName;
            console.log(`[ResultIdentity] fallback source used: snapshot for result ${dbResult.id}`);
        }

        return {
            id: dbResult.id,
            examId: dbResult.exam_id,
            studentId: dbResult.student_id,
            score: dbResult.score,
            totalPoints: (dbResult.flags && dbResult.flags._real_total_points) ?
                parseFloat(dbResult.flags._real_total_points) : dbResult.total_points,
            passScore: dbResult.pass_score,
            passed: dbResult.passed,
            answers: dbResult.answers,
            submittedAt: dbResult.submitted_at,
            studentName: studentName,
            flags: dbResult.flags || {},
            status: status,
            theoryScores: (dbResult.flags && dbResult.flags._theoryScores) ? dbResult.flags._theoryScores : {},
            ...this._mapResultExamSnapshot(dbResult)
        };
    }

    _mapResultSummary(dbResult) {
        if (!dbResult) return null;

        let status = 'completed';
        if (dbResult.flags && dbResult.flags._status) {
            status = dbResult.flags._status;
        }

        // V2E: Full fallback chain for student name — same as _mapResult
        let studentName = 'Unknown';
        if (dbResult.expand && dbResult.expand.student_id) {
            const expanded = dbResult.expand.student_id;
            studentName = expanded.full_name || expanded.name || expanded.username || 'Unknown';
        }
        if (studentName === 'Unknown' && dbResult.flags && dbResult.flags._studentName) {
            studentName = dbResult.flags._studentName;
        }
        if (studentName === 'Unknown') {
            console.warn(`[ResultIdentity] fallback source used: unknown for result ${dbResult.id}`);
        }

        return {
            id: dbResult.id,
            examId: dbResult.exam_id,
            studentId: dbResult.student_id,
            score: dbResult.score,
            totalPoints: (dbResult.flags && dbResult.flags._real_total_points) ?
                parseFloat(dbResult.flags._real_total_points) : dbResult.total_points,
            passScore: dbResult.pass_score,
            passed: dbResult.passed,
            answers: null,
            submittedAt: dbResult.submitted_at,
            studentName: studentName,
            flags: dbResult.flags || {},
            status: status,
            theoryScores: (dbResult.flags && dbResult.flags._theoryScores) ? dbResult.flags._theoryScores : {},
            ...this._mapResultExamSnapshot(dbResult)
        };
    }

    async getResultById(resultId) {
        try {
            const result = await this.pb.collection('results').getOne(resultId);
            const mappedResult = this._mapResult(result);

            if (window.idb) {
                await window.idb.saveResults([mappedResult]);
            }

            return mappedResult;
        } catch (error) {
            if (window.idb) {
                try {
                    const cached = await window.idb.getResult(resultId);
                    if (cached) return cached;
                } catch (e) { /* ignore */ }
            }
            throw error;
        }
    }

    async backfillResultExamSnapshots() {
        const resultRows = await this._rawList('results', {
            fullList: true,
            fields: 'id,exam_id,exam_title,exam_subject,exam_target_class,exam_duration,exam_has_theory,exam_theory_count'
        });

        const needsSnapshot = resultRows.filter(r =>
            !r.exam_title ||
            !r.exam_subject ||
            r.exam_duration === undefined ||
            r.exam_has_theory === undefined ||
            r.exam_theory_count === undefined
        );

        if (needsSnapshot.length === 0) {
            return { scanned: resultRows.length, updated: 0, skipped: 0 };
        }

        const examRows = await this._rawList('exams', {
            fullList: true,
            fields: 'id,title,subject,target_class,duration,has_theory,theory_count'
        });
        const examMap = new Map(examRows.map(exam => [exam.id, exam]));

        let updated = 0;
        let skipped = 0;
        for (const row of needsSnapshot) {
            const exam = examMap.get(row.exam_id);
            if (!exam) {
                skipped++;
                continue;
            }

            await this.pb.collection('results').update(
                row.id,
                this._buildResultExamSnapshot(exam)
            );
            updated++;
        }

        return { scanned: resultRows.length, updated, skipped };
    }

    async updateResult(resultId, updates) {
        try {
            const data = {};
            if (updates.score !== undefined) data.score = updates.score;
            if (updates.totalPoints !== undefined) data.total_points = updates.totalPoints;
            if (updates.answers !== undefined) data.answers = updates.answers;
            if (updates.passScore !== undefined) data.pass_score = updates.passScore;
            if (updates.passed !== undefined) data.passed = updates.passed;

            // Handle theoryScores: store inside flags object
            if (updates.theoryScores !== undefined || updates.flags !== undefined) {
                // Fetch current flags to merge
                let currentFlags = {};
                try {
                    const existing = await this.pb.collection('results').getOne(resultId);
                    currentFlags = existing.flags || {};
                } catch (e) {
                    console.warn('Could not fetch current flags for merge:', e);
                }

                if (updates.flags !== undefined) {
                    currentFlags = { ...currentFlags, ...updates.flags };
                }
                if (updates.theoryScores !== undefined) {
                    currentFlags._theoryScores = updates.theoryScores;
                }
                data.flags = currentFlags;
            }

            const updated = await this.pb.collection('results').update(resultId, data);
            return this._mapResult(updated);
        } catch (error) {
            if (error.status === 403) {
                console.error('[DataService] 403 Forbidden updating result', resultId, '— user lacks permission');
            }
            throw error;
        }
    }

    // Delete a result record (used for granting retakes)
    async deleteResult(resultId) {
        try {
            await this.pb.collection('results').delete(resultId);
            return true;
        } catch (error) {
            console.error('Failed to delete result:', error);
            throw error;
        }
    }

    async autoSubmitInProgressResult(resultId) {
        try {
            const existing = await this.pb.collection('results').getOne(resultId);
            const currentFlags = existing.flags || {};
            const currentStatus = currentFlags._status || 'completed';

            if (currentStatus !== 'in-progress') {
                throw new Error('This exam is no longer in progress.');
            }

            const exam = await this.getExamById(existing.exam_id);
            if (!exam) {
                throw new Error('Exam details could not be loaded.');
            }

            const answers = existing.answers || {};
            const { score, totalPoints } = this._gradeExamAnswers(exam, answers);
            const objectiveScore = Number(score);
            const objectiveTotalPoints = Number(totalPoints);
            if (!Number.isFinite(objectiveScore) || !Number.isFinite(objectiveTotalPoints)) {
                throw new Error('Auto-submit grading returned an invalid score.');
            }

            const toFiniteNumber = (value) => {
                const parsed = Number(value);
                return Number.isFinite(parsed) ? parsed : null;
            };
            const hasTheoryScores = !!(currentFlags._theoryScores && Object.keys(currentFlags._theoryScores).length);
            const hasManualFlag = Object.keys(currentFlags).some(key => {
                const normalized = String(key || '').toLowerCase();
                return normalized.includes('manual') || normalized.includes('theorygraded');
            });
            const hasRealTotals =
                toFiniteNumber(currentFlags._real_total_points) !== null ||
                toFiniteNumber(currentFlags._real_points_scored) !== null;
            const hasManualOrTheoryMarkers = hasTheoryScores || hasManualFlag || hasRealTotals;

            let effectiveScorePoints = objectiveScore;
            let effectiveTotalPoints = objectiveTotalPoints;
            const existingRealTotalPoints = toFiniteNumber(currentFlags._real_total_points);
            const existingRealScorePoints = toFiniteNumber(currentFlags._real_points_scored);
            const previousObjectiveTotalPoints = toFiniteNumber(currentFlags._objective_total_points);
            const previousObjectiveScorePoints = toFiniteNumber(currentFlags._objective_points_scored);
            const canMergeManualTotals =
                hasManualOrTheoryMarkers &&
                existingRealTotalPoints !== null &&
                existingRealScorePoints !== null &&
                previousObjectiveTotalPoints !== null &&
                previousObjectiveScorePoints !== null;

            if (canMergeManualTotals) {
                effectiveScorePoints = existingRealScorePoints - previousObjectiveScorePoints + objectiveScore;
                effectiveTotalPoints = existingRealTotalPoints - previousObjectiveTotalPoints + objectiveTotalPoints;
            }

            const percentage = effectiveTotalPoints > 0 ? Math.round((effectiveScorePoints / effectiveTotalPoints) * 100) : 0;
            const passScore = exam.passScore ?? 50;

            const updatedFlags = {
                ...currentFlags,
                _status: 'completed',
                _studentName: currentFlags._studentName || '',
                _objective_total_points: objectiveTotalPoints,
                _objective_points_scored: objectiveScore,
                _real_total_points: effectiveTotalPoints,
                _real_points_scored: effectiveScorePoints
            };

            delete updatedFlags._savedProgress;
            delete updatedFlags._reopenedForExtension;
            delete updatedFlags._reopenedAt;
            delete updatedFlags._previousScore;
            delete updatedFlags._previousSubmittedAt;

            const updatePayload = {
                score: percentage,
                total_points: effectiveTotalPoints,
                pass_score: passScore,
                passed: percentage >= passScore,
                submitted_at: new Date().toISOString(),
                flags: updatedFlags,
                ...this._buildResultExamSnapshot(exam)
            };

            const updated = await this.pb.collection('results').update(resultId, updatePayload);

            return this._mapResult(updated);
        } catch (error) {
            console.error('Failed to auto-submit result:', error);
            throw error;
        }
    }

    // V2E: Backfill _studentName on old results that show "Unknown"
    // Uses profiles collection directly since student_id stores profile IDs (expand doesn't work)
    async backfillResultStudentNames() {
        let backfilled = 0;
        let skipped = 0;
        try {
            const results = await this.pb.collection('results').getFullList();

            // 1. Identify results that need backfilling
            const needsFix = results.filter(r =>
                !(r.flags && r.flags._studentName && r.flags._studentName !== '' && r.flags._studentName !== 'Unknown')
            );
            skipped = results.length - needsFix.length;

            if (needsFix.length === 0) {
                console.log('[ResultIdentity] All results already have _studentName');
                return { backfilled: 0, skipped };
            }

            console.log(`[ResultIdentity] ${needsFix.length} results need backfilling, ${skipped} already good`);

            // 2. Batch-fetch profiles for all unique student_ids
            const uniqueIds = [...new Set(needsFix.map(r => r.student_id).filter(Boolean))];
            const profileMap = new Map();

            const CHUNK = 50;
            for (let i = 0; i < uniqueIds.length; i += CHUNK) {
                const chunk = uniqueIds.slice(i, i + CHUNK);
                const filter = chunk.map(id => `id="${id}"`).join(' || ');
                try {
                    const profiles = await this.pb.collection('profiles').getFullList({ filter });
                    for (const p of profiles) {
                        const name = p.full_name || p.name || p.username || p.email || '';
                        if (name) profileMap.set(p.id, name);
                    }
                } catch (e) {
                    console.warn('[ResultIdentity] Profile chunk fetch failed:', e.message);
                }
            }

            console.log(`[ResultIdentity] Resolved ${profileMap.size} profiles from ${uniqueIds.length} unique student IDs`);

            // 3. Update each result with the resolved name
            for (const r of needsFix) {
                const name = profileMap.get(r.student_id);
                if (name) {
                    try {
                        const updatedFlags = { ...(r.flags || {}), _studentName: name };
                        await this.pb.collection('results').update(r.id, { flags: updatedFlags });
                        backfilled++;
                    } catch (e) {
                        console.warn(`[ResultIdentity] Failed to update ${r.id}:`, e.message);
                        skipped++;
                    }
                } else {
                    skipped++;
                }
            }
        } catch (e) {
            console.error('[ResultIdentity] Backfill failed:', e);
        }
        console.log(`[ResultIdentity] Backfill complete: ${backfilled} updated, ${skipped} skipped`);
        return { backfilled, skipped };
    }

    /**
     * V2H: Reopen completed result(s) so students can re-enter after an extension.
     * Changes _status back to 'in-progress', preserves answers/score.
     * @param {string} examId
     * @param {string|null} studentId — null means reopen ALL completed results for the exam
     * @param {number} addedMinutes — extension minutes (stored on result for timer calc)
     * @returns {number} count of reopened results
     */
    async reopenResultForExtension(examId, studentId = null) {
        let reopened = 0;
        try {
            let filter = `exam_id="${examId}"`;
            if (studentId) {
                filter += ` && student_id="${studentId}"`;
            }
            const results = await this.pb.collection('results').getFullList({ filter });
            // Also takes rows still marked in-progress but carrying a proctoring
            // breach: those are attempts whose breach arrived by beacon as the page
            // died, before the client could grade them. Selecting on "completed"
            // alone would skip them and a retake would silently do nothing.
            const toReopen = results.filter(r => {
                const flags = r.flags || {};
                if (flags._status === 'completed') return true;
                return !!(flags._proctor && flags._proctor.breached);
            });

            for (const r of toReopen) {
                try {
                    const flags = r.flags || {};
                    const breach = flags._proctor || null;

                    const updatedFlags = {
                        ...flags,
                        _status: 'in-progress',
                        _reopenedForExtension: true,
                        _reopenedAt: new Date().toISOString(),
                        _previousScore: r.score,
                        _previousSubmittedAt: r.submitted_at
                    };

                    // The breach flag has to go or the exam page refuses entry
                    // again immediately. Kept for the audit trail rather than
                    // deleted, and _resumeSeconds carries the remaining clock so a
                    // retake is not a free second sitting at full duration.
                    if (breach) {
                        delete updatedFlags._proctor;
                        updatedFlags._previousProctor = breach;
                        if (Number.isFinite(Number(breach.remainingSeconds))) {
                            updatedFlags._resumeSeconds = Number(breach.remainingSeconds);
                        }
                    }

                    await this.pb.collection('results').update(r.id, {
                        flags: updatedFlags,
                        submitted_at: null
                    });
                    reopened++;
                    console.log(`[Extension] Reopened result ${r.id} for student ${r.student_id}` +
                        (breach ? ' (clearing a proctoring breach)' : ''));
                } catch (e) {
                    console.warn(`[Extension] Failed to reopen result ${r.id}:`, e.message);
                }
            }
        } catch (e) {
            console.error('[Extension] reopenResultForExtension failed:', e);
        }
        return reopened;
    }

    // V2E+V2F: Save in-progress answers + progress state to server-side result record
    async syncProgressToServer(examId, studentId, answers, flagged, currentQuestionIndex) {
        try {
            const existing = await this.pb.collection('results').getFirstListItem(
                `exam_id="${examId}" && student_id="${studentId}"`
            );
            if (existing && existing.flags && existing.flags._status === 'in-progress') {
                const updatedFlags = {
                    ...existing.flags,
                    _savedProgress: { flagged: flagged || {}, currentQuestionIndex: currentQuestionIndex || 0 }
                };
                await this.pb.collection('results').update(existing.id, {
                    answers: answers,
                    flags: updatedFlags
                });
                return true;
            }
        } catch (e) {
            // Not critical — client-side stores are primary
            console.warn('[Resume] Server progress sync failed:', e.message || e);
        }
        return false;
    }

    // V2E+V2F+V2H: Load server-side in-progress answers + progress state as fallback
    async loadServerProgress(examId, studentId) {
        try {
            const existing = await this.pb.collection('results').getFirstListItem(
                `exam_id="${examId}" && student_id="${studentId}"`
            );
            if (existing && existing.flags && existing.flags._status === 'in-progress' && existing.answers) {
                const answerCount = Object.keys(existing.answers).length;
                if (answerCount > 0) {
                    console.log(`[Resume] Loaded ${answerCount} answers from server-side result`);
                    const savedProgress = existing.flags._savedProgress || {};
                    return {
                        answers: existing.answers,
                        flagged: savedProgress.flagged || {},
                        currentQuestionIndex: savedProgress.currentQuestionIndex || 0,
                        _reopenedForExtension: !!existing.flags._reopenedForExtension
                    };
                }
            }
        } catch (e) {
            console.warn('[Resume] Server progress load failed:', e.message || e);
        }
        return null;
    }

    // --- Offline Prep ---

    async prepareOfflineData(teacherId) {
        if (!navigator.onLine) throw new Error('Must be online to prepare device.');

        try {
            // Fetch students
            const students = (await this.pb.collection('profiles').getFullList({
                filter: 'role="student"'
            })).filter(student => student.enrollment_status !== 'non_student');

            // Fetch active exams
            const exams = await this.pb.collection('exams').getFullList({
                filter: 'status!="draft"'
            });

            // Cache students
            const offlineUsers = students.map(s => ({
                id: s.id,
                username: s.username || s.full_name,
                full_name: s.full_name,
                role: 'student',
                class_level: s.class_level,
                email: s.email
            }));

            localStorage.setItem('cbt_offline_users', JSON.stringify(offlineUsers));

            // Cache exams
            const examCache = {};
            exams.forEach(e => {
                examCache[e.id] = this._mapExam(e);
            });
            localStorage.setItem('cbt_exam_cache', JSON.stringify(examCache));

            return { students: offlineUsers.length, exams: exams.length };
        } catch (error) {
            throw error;
        }
    }

    async syncPendingResults() {
        if (!navigator.onLine) return { synced: 0, pending: 0 };

        const useIndexedDB = window.idb && window.idb.isIndexedDBAvailable();
        let pending = [];

        // Get pending submissions
        if (useIndexedDB) {
            try {
                pending = await window.idb.getPendingSubmissions();
            } catch (err) {
                console.warn('Could not read from IndexedDB, trying localStorage:', err);
                pending = JSON.parse(localStorage.getItem('cbt_pending_submissions') || '[]');
            }
        } else {
            pending = JSON.parse(localStorage.getItem('cbt_pending_submissions') || '[]');
        }

        if (pending.length === 0) return { synced: 0, pending: 0 };

        console.log(`?? Syncing ${pending.length} pending submissions...`);
        const failed = [];
        let syncedCount = 0;

        for (const submission of pending) {
            try {
                const { _local_id, localId, timestamp, synced, cachedAt, ...cleanPayload } = submission;

                const data = {
                    exam_id: cleanPayload.exam_id || cleanPayload.examId,
                    student_id: cleanPayload.student_id || cleanPayload.studentId,
                    score: cleanPayload.score,
                    total_points: cleanPayload.total_points || cleanPayload.totalPoints,
                    pass_score: cleanPayload.pass_score || cleanPayload.passScore,
                    answers: cleanPayload.answers,
                    flags: cleanPayload.flags || {},
                    submitted_at: cleanPayload.submitted_at || cleanPayload.submittedAt || new Date().toISOString(),
                    exam_title: cleanPayload.exam_title || cleanPayload.examTitle || '',
                    exam_subject: cleanPayload.exam_subject || cleanPayload.examSubject || '',
                    exam_target_class: cleanPayload.exam_target_class || cleanPayload.examTargetClass || '',
                    exam_duration: cleanPayload.exam_duration ?? cleanPayload.examDuration ?? null,
                    exam_has_theory: cleanPayload.exam_has_theory ?? cleanPayload.examHasTheory ?? false,
                    exam_theory_count: cleanPayload.exam_theory_count ?? cleanPayload.examTheoryCount ?? 0
                };

                try {
                    // Check if already exists
                    const existing = await this.pb.collection('results').getFirstListItem(
                        `exam_id="${data.exam_id}" && student_id="${data.student_id}"`
                    );
                    // Update existing
                    await this.pb.collection('results').update(existing.id, data);
                    syncedCount++;
                } catch (notFoundErr) {
                    // Create new
                    await this.pb.collection('results').create(data);
                    syncedCount++;
                }

                // Remove from IndexedDB if using it
                if (useIndexedDB && submission.localId) {
                    try {
                        await window.idb.removePendingSubmission(submission.localId);
                    } catch (e) {
                        console.warn('Could not remove synced submission from IndexedDB:', e);
                    }
                }
            } catch (err) {
                console.error('Failed to sync submission:', submission, err);
                failed.push(submission);
            }
        }

        // Update storage with failed submissions only
        localStorage.setItem('cbt_pending_submissions', JSON.stringify(failed));

        console.log(`? Sync complete: ${syncedCount} sent, ${failed.length} pending`);
        return { synced: syncedCount, pending: failed.length };
    }

    // --- Messaging ---

    async sendMessage(messageData) {
        try {
            const data = {
                from_id: messageData.fromId,
                to_id: messageData.toId,
                message: messageData.message,
                school_version: messageData.schoolVersion,
                read: false
            };

            const created = await this.pb.collection('messages').create(data);
            return created;
        } catch (error) {
            throw error;
        }
    }

    async getMessages(filters = {}) {
        try {
            let filterString = '';

            if (filters.toId) {
                filterString += `to_id="${filters.toId}"`;
            }
            if (filters.fromId) {
                if (filterString) filterString += ' && ';
                filterString += `from_id="${filters.fromId}"`;
            }
            if (filters.schoolVersion) {
                if (filterString) filterString += ' && ';
                filterString += `school_version="${filters.schoolVersion}"`;
            }


            const messages = await this.pb.collection('messages').getFullList({
                filter: filterString,
                sort: '-created',
                expand: 'from_id,to_id'
            });

            return messages;
        } catch (error) {
            console.error('getMessages error:', error);
            throw error;
        }
    }

    async markMessageAsRead(messageId) {
        try {
            await this.pb.collection('messages').update(messageId, { read: true });
            return true;
        } catch (error) {
            throw error;
        }
    }

    async deleteMessage(messageId) {
        try {
            await this.pb.collection('messages').delete(messageId);
            return true;
        } catch (error) {
            throw error;
        }
    }

    /**
     * Subscribe to messages
     */
    async subscribeToMessages(callback) {
        try {
            return await this.pb.collection('messages').subscribe('*', (e) => {
                callback(e);
            });
        } catch (error) {
            console.error('Message subscription error:', error);
            throw error;
        }
    }

    /**
     * Unsubscribe from messages
     */
    async unsubscribeFromMessages() {
        try {
            await this.pb.collection('messages').unsubscribe('*');
        } catch (error) {
            console.error('Message unsubscribe error:', error);
        }
    }

    /**

     * Step 1: Request a reset code
     * Generates a 6-digit code and sends it to the school admin
     */
    async requestPasswordReset(username) {
        console.log('?? PASSWORD RESET: Starting for', username);
        try {
            const adminPb = new PocketBase(this.pb.baseUrl);
            const adminEmail = window.__backendConfig?.adminEmail;
            const adminPass = window.__backendConfig?.adminPass;
            if (!adminEmail || !adminPass) {
                throw new Error('Admin credentials are not configured. Contact your system administrator.');
            }

            console.log('?? PASSWORD RESET: Authenticating admin...');
            await adminPb.admins.authWithPassword(adminEmail, adminPass);

            // 1. Find the user record
            console.log('?? PASSWORD RESET: Searching for user record...');
            let userRecord;
            try {
                userRecord = await adminPb.collection('users').getFirstListItem(
                    `username="${username}" || email="${username}@${this.PROXY_DOMAIN}" || full_name="${username}"`
                );
                console.log('? PASSWORD RESET: Found user', userRecord.id, userRecord.username);
            } catch (e) {
                console.error('? PASSWORD RESET: User search failed', e.message);
                adminPb.authStore.clear();
                throw new Error('User not found. Please check your Student ID / Username.');
            }

            // 2. Get the profile
            console.log('?? PASSWORD RESET: Fetching profile for user', userRecord.id);
            let profile;
            try {
                profile = await adminPb.collection('profiles').getFirstListItem(`user="${userRecord.id}"`);
                console.log('? PASSWORD RESET: Found profile', profile.id, 'School:', profile.school_version);
            } catch (e) {
                console.error('? PASSWORD RESET: Profile search failed', e.message);
                // We proceed anyway but school version might be missing
                profile = { school_version: '' };
            }

            // 3. Generate code
            const resetCode = Math.floor(100000 + Math.random() * 900000).toString();

            // 4. Find the admin(s)
            console.log('?? PASSWORD RESET: Locating administrators...');
            let admins = [];
            try {
                const schoolVersion = (profile.school_version || '').trim();
                if (schoolVersion) {
                    admins = await adminPb.collection('profiles').getFullList({
                        filter: `role="admin" && school_version="${schoolVersion}"`
                    });
                }

                if (admins.length === 0) {
                    console.log('?? PASSWORD RESET: No direct school admin found, falling back to global...');
                    const globalAdmins = await adminPb.collection('profiles').getFullList({
                        filter: 'role="admin"',
                        perPage: 3
                    });
                    admins = globalAdmins;
                }
                console.log(`? PASSWORD RESET: Found ${admins.length} target admin(s)`);
            } catch (e) {
                console.warn('?? PASSWORD RESET: Admin search error', e.message);
            }

            if (admins.length === 0) {
                throw new Error('No administrator found to receive the reset code.');
            }

            // 5. Send message(s)
            console.log('?? PASSWORD RESET: Creating notification messages...');
            for (const admin of admins) {
                try {
                    await adminPb.collection('messages').create({
                        from_id: userRecord.id,
                        to_id: admin.user || admin.id,
                        message: `??? PASSWORD RESET REQUEST\nUser: ${username}\nReset Code: ${resetCode}\nSchool: ${profile.school_version || 'Unknown'}`,
                        school_version: profile.school_version || '',
                        read: false
                    });
                    console.log('? PASSWORD RESET: Message sent to admin', admin.id);
                } catch (msgErr) {
                    console.error('? PASSWORD RESET: Failed to send message to admin', admin.id, msgErr.message);
                }
            }

            // 6. Store locally
            const resetInfo = {
                username: username,
                code: resetCode,
                expires: Date.now() + (30 * 60 * 1000)
            };
            localStorage.setItem(`cbt_reset_${username}`, JSON.stringify(resetInfo));

            adminPb.authStore.clear();
            return { success: true };
        } catch (error) {
            console.error('? PASSWORD RESET: Final error', error);
            throw error;
        }
    }

    /**
     * Step 2: Verify code and update password
     */
    async verifyAndResetPassword(username, enteredCode, newPassword) {
        try {
            const stored = localStorage.getItem(`cbt_reset_${username}`);
            if (!stored) throw new Error('No active reset request found.');

            const resetInfo = JSON.parse(stored);
            if (Date.now() > resetInfo.expires) throw new Error('Reset code has expired.');
            if (resetInfo.code !== enteredCode) throw new Error('Invalid reset code.');

            // Perform update using system admin
            const adminEmail = window.__backendConfig?.adminEmail;
            const adminPass = window.__backendConfig?.adminPass;
            if (!adminEmail || !adminPass) {
                throw new Error('Admin credentials are not configured. Contact your system administrator.');
            }

            const adminPb = new PocketBase(this.pb.baseUrl);
            await adminPb.admins.authWithPassword(adminEmail, adminPass);

            // Find the user record ID safely
            const user = await adminPb.collection('users').getFirstListItem(
                `username="${username}" || email="${username}@${this.PROXY_DOMAIN}" || full_name="${username}"`
            );

            // Update the password
            await adminPb.collection('users').update(user.id, {
                password: newPassword,
                passwordConfirm: newPassword
            });


            localStorage.removeItem(`cbt_reset_${username}`);
            adminPb.authStore.clear();
            return true;
        } catch (error) {
            console.error('Verify reset error:', error);
            throw error;
        }
    }

    /**
     * Recover Username by full name + password verification
     * Looks up user by full_name, then verifies password by attempting auth.
     * Returns the username without maintaining the login session.
     */
    async recoverUsername(fullName, password) {
        console.log('?? USERNAME RECOVERY: Starting for', fullName);
        try {
            const adminPb = new PocketBase(this.pb.baseUrl);
            const adminEmail = window.__backendConfig?.adminEmail;
            const adminPass = window.__backendConfig?.adminPass;
            if (!adminEmail || !adminPass) {
                throw new Error('Admin credentials are not configured. Contact your system administrator.');
            }

            console.log('?? USERNAME RECOVERY: Authenticating admin...');
            await adminPb.admins.authWithPassword(adminEmail, adminPass);

            // 1. Search for users by full_name (case-insensitive search)
            console.log('?? USERNAME RECOVERY: Searching for user by name...');
            let userRecord;
            try {
                // Try exact match first
                userRecord = await adminPb.collection('users').getFirstListItem(
                    `full_name="${fullName}"`
                );
            } catch (e) {
                // Try case-insensitive / partial match via profiles
                try {
                    const profile = await adminPb.collection('profiles').getFirstListItem(
                        `full_name~"${fullName}"`
                    );
                    if (profile && profile.user) {
                        userRecord = await adminPb.collection('users').getOne(profile.user);
                    }
                } catch (e2) {
                    adminPb.authStore.clear();
                    throw new Error('No account found with that name. Please check your full name and try again.');
                }
            }

            if (!userRecord) {
                adminPb.authStore.clear();
                throw new Error('No account found with that name. Please check your full name and try again.');
            }

            console.log('? USERNAME RECOVERY: Found user', userRecord.id, userRecord.username);

            // 2. Verify password by attempting authentication
            const verifyPb = new PocketBase(this.pb.baseUrl);
            try {
                // Try authenticating with the found user's email/username + provided password
                const authIdentifier = userRecord.email || userRecord.username;
                await verifyPb.collection('users').authWithPassword(authIdentifier, password);
                verifyPb.authStore.clear(); // Don't keep this session
            } catch (authErr) {
                // Also try with username directly
                try {
                    await verifyPb.collection('users').authWithPassword(userRecord.username, password);
                    verifyPb.authStore.clear();
                } catch (authErr2) {
                    adminPb.authStore.clear();
                    throw new Error('The password you entered does not match this account. Please check your password.');
                }
            }

            // 3. Password verified — return the username
            const recoveredUsername = userRecord.username || userRecord.email.split('@')[0];

            adminPb.authStore.clear();
            console.log('? USERNAME RECOVERY: Success! Username:', recoveredUsername);
            return { username: recoveredUsername };

        } catch (error) {
            console.error('? USERNAME RECOVERY: Error', error);
            throw error;
        }
    }

}


// Global instance
window.dataService = new DataService();
window.dataService.startStaffIdleWatch();

// Keep the sign-in token fresh in the background — on open (after the page
// has settled) and whenever the app returns to the foreground. Throttled to
// once every few hours inside ensureFreshSession, so this is nearly free.
(function startSessionRenewal(ds) {
    if (typeof document === 'undefined') return;
    const renew = () => { if (ds.getCurrentUser()) ds.ensureFreshSession().catch(() => {}); };
    setTimeout(renew, 4000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) renew(); });
    window.addEventListener('online', renew);
})(window.dataService);

// One-time migration: purge polluted IDB data from pre-V2ABC versions.
// Summaries (questions:null) were mistakenly saved to the exams IDB store,
// causing takeExam to crash. This runs once per device, then sets a flag.
(async function _v2abcMigration() {
    const FLAG = 'v2abc_idb_cleanup_done';
    if (localStorage.getItem(FLAG)) return;
    if (!window.idb || !window.idb.isIndexedDBAvailable()) {
        localStorage.setItem(FLAG, '1');
        return;
    }
    try {
        console.log('[V2ABC] Running one-time IDB cleanup...');
        // Clear polluted exams store (summaries with questions:null)
        await window.idb.clearExams();
        // Clear stale dashboard cache so fresh data is fetched
        // (dashboardCache keys like 'exams_list', 'results_*' will be repopulated on next load)
        const db = await window.idb.openDB();
        const tx = db.transaction('dashboardCache', 'readwrite');
        tx.objectStore('dashboardCache').clear();
        await new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = rej; });
        console.log('[V2ABC] IDB cleanup complete — fresh data will be fetched on next dashboard load');
    } catch (e) {
        console.warn('[V2ABC] IDB cleanup error (non-fatal):', e);
    }
    localStorage.setItem(FLAG, '1');
})();

/**
 * Helper to update local IndexedDB cache based on actions
 * This ensures the dashboard doesn't need to refetch data
 */
DataService.prototype._updateLocalCache = async function (type, action, item) {
    try {
        if (!window.idb || !window.idb.openDB) return;
        const db = await window.idb.openDB();
        const tx = db.transaction('dashboardCache', 'readwrite');
        const store = tx.objectStore('dashboardCache');

        // Find all cached items that might need updating
        const request = store.openCursor();

        request.onsuccess = (event) => {
            const cursor = event.target.result;
            if (cursor) {
                const { cacheKey, data: rawData } = cursor.value;

                // Only handle list-type caches
                if (cacheKey.startsWith('exams_') || cacheKey.startsWith('examSummaries_') || cacheKey.startsWith('results_') || cacheKey.startsWith('resultSummaries_')) {
                    const isWrapped = rawData && rawData.data;
                    let data = isWrapped ? rawData.data : rawData;

                    if (!Array.isArray(data)) {
                        cursor.continue();
                        return;
                    }

                    let shouldUpdate = false;

                    if (type === 'exam') {
                        if (action === 'update' || action === 'create') {
                            const index = data.findIndex(e => e.id === item.id);
                            if (index !== -1) {
                                data[index] = { ...data[index], ...item };
                                shouldUpdate = true;
                            } else if (action === 'create') {
                                data.unshift(item);
                                shouldUpdate = true;
                            }
                        } else if (action === 'delete') {
                            const index = data.findIndex(e => e.id === item);
                            if (index !== -1) {
                                data.splice(index, 1);
                                shouldUpdate = true;
                            }
                        }
                    } else if (type === 'result') {
                        if (action === 'create' || action === 'update') {
                            const index = data.findIndex(e => e.id === item.id);
                            if (index !== -1) {
                                data[index] = { ...data[index], ...item };
                                shouldUpdate = true;
                            } else {
                                // Add if matches but wasn't in list (e.g. status changed to completed)
                                data.unshift(item);
                                shouldUpdate = true;
                            }
                        }
                    }

                    if (shouldUpdate) {
                        // Re-wrap if needed
                        let finalData = isWrapped ? { ...rawData, data: data } : data;

                        cursor.update({
                            cacheKey: cacheKey,
                            data: finalData,
                            cachedAt: Date.now()
                        });
                        console.log(`? Cache updated for ${cacheKey}`);
                    }
                }

                cursor.continue();
            }
        };
    } catch (err) {
        console.warn('Failed to update local cache:', err);
    }
};

