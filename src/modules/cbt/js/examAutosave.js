/**
 * Exam Builder Autosave
 *
 * Keeps a teacher's unfinished exam on the device so an interruption never
 * costs them the work: a phone call that backgrounds the app, the app being
 * killed or refreshed, a failed publish, or "log out and log in again" to fix
 * an expired sign-in. Opening Create Exam (or editing the same exam) within a
 * day puts everything back — form, questions, answers, media, and any text
 * still sitting unapplied in Bulk Import or Answer Key.
 *
 * Different from examSnapshot.js, which only parks the exam for the round
 * trip to the Question Bank picker and is consume-once.
 *
 * Storage: IndexedDB (dashboardCache store) first — media is base64 and a
 * diagram-heavy exam is several MB — with localStorage as a fallback. Neither
 * is touched by logout, which is the point. Drafts are keyed per user, so one
 * teacher can never be shown another's draft on a shared machine, and per
 * exam ("new" for a fresh exam, otherwise the exam id being edited).
 */

(function (root) {
    'use strict';

    var PREFIX = 'examAutosave:';
    var LS_PREFIX = 'cbt.';
    var MAX_AGE_MS = 24 * 60 * 60 * 1000;

    function hasIdb() {
        return !!(root.idb && typeof root.idb.saveDashboardCache === 'function'
            && typeof root.idb.getDashboardCache === 'function');
    }

    function draftKey(userId, slot) { return PREFIX + userId + ':' + (slot || 'new'); }
    function indexKey(userId) { return PREFIX + userId + ':index'; }

    async function readRaw(key) {
        if (hasIdb()) {
            try {
                var row = await root.idb.getDashboardCache(key);
                if (row && row.data) return row.data;
            } catch (err) {
                console.warn('[examAutosave] IndexedDB read failed:', err);
            }
        }
        try {
            var raw = localStorage.getItem(LS_PREFIX + key);
            return raw ? JSON.parse(raw) : null;
        } catch (err) {
            return null;
        }
    }

    async function writeRaw(key, value) {
        var stored = false;
        if (hasIdb()) {
            try {
                await root.idb.saveDashboardCache(key, value);
                stored = true;
            } catch (err) {
                console.warn('[examAutosave] IndexedDB write failed, trying localStorage:', err);
            }
        }
        try {
            // Mirror deletes everywhere; only fall back for writes IDB refused,
            // so a big exam is never stored twice.
            if (value === null) localStorage.removeItem(LS_PREFIX + key);
            else if (!stored) {
                localStorage.setItem(LS_PREFIX + key, JSON.stringify(value));
                stored = true;
            }
        } catch (err) {
            // Almost always the quota: a media-heavy exam does not fit.
            console.warn('[examAutosave] Could not store the draft:', err);
        }
        return stored;
    }

    // Saves and clears run one at a time, in order: a debounced save still
    // writing when Publish or Cancel clears the draft must not land after the
    // clear and resurrect it (or leave a dashboard link to nothing).
    var queue = Promise.resolve();
    function serial(fn) {
        var run = queue.then(fn, fn);
        queue = run.catch(function () {});
        return run;
    }

    function isFresh(entry) {
        return !!(entry && entry.savedAt && (Date.now() - entry.savedAt) <= MAX_AGE_MS);
    }

    async function updateIndex(userId, slot, summary) {
        var list = (await readRaw(indexKey(userId))) || [];
        if (!Array.isArray(list)) list = [];
        list = list.filter(function (e) { return e && e.slot !== slot && isFresh(e); });
        if (summary) list.unshift(Object.assign({ slot: slot }, summary));
        await writeRaw(indexKey(userId), list.length ? list : null);
    }

    /**
     * @param {string} userId
     * @param {string} slot  exam id being edited, or 'new'
     * @param {Object} draft whole builder state
     * @returns {Promise<boolean>} whether it was stored
     */
    function save(userId, slot, draft) {
        return serial(function () { return saveNow(userId, slot, draft); });
    }

    async function saveNow(userId, slot, draft) {
        if (!userId) return false;
        slot = slot || 'new';
        var payload = Object.assign({}, draft, { savedAt: Date.now() });
        var ok = await writeRaw(draftKey(userId, slot), payload);
        if (ok) {
            var fields = payload.fields || {};
            await updateIndex(userId, slot, {
                savedAt: payload.savedAt,
                subject: fields['exam-subject'] || '',
                targetClass: fields['exam-target-class'] || '',
                term: fields['exam-title'] || '',
                questionCount: Array.isArray(payload.questions) ? payload.questions.length : 0,
                publishFailed: !!payload.publishFailed
            });
        }
        return ok;
    }

    /** @returns {Promise<Object|null>} the draft, or null when absent or older than a day */
    async function load(userId, slot) {
        if (!userId) return null;
        slot = slot || 'new';
        var payload = await readRaw(draftKey(userId, slot));
        if (!payload) return null;
        if (!isFresh(payload)) {
            await clear(userId, slot);
            return null;
        }
        return payload;
    }

    function clear(userId, slot) {
        return serial(function () { return clearNow(userId, slot); });
    }

    async function clearNow(userId, slot) {
        if (!userId) return;
        slot = slot || 'new';
        await writeRaw(draftKey(userId, slot), null);
        await updateIndex(userId, slot, null);
    }

    /** Summaries of this user's unfinished exams, newest first — for the dashboard. */
    async function list(userId) {
        if (!userId) return [];
        var entries = (await readRaw(indexKey(userId))) || [];
        if (!Array.isArray(entries)) return [];
        return entries.filter(isFresh);
    }

    root.ExamAutosave = { save: save, load: load, clear: clear, list: list, MAX_AGE_MS: MAX_AGE_MS };
})(typeof window !== 'undefined' ? window : this);
