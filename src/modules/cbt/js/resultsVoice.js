/**
 * resultsVoice.js — Voice Entry on an exam's results page (teacher view).
 *
 * Works like a cursor over the student rows. One student is SELECTED at a
 * time — their whole row stays highlighted, and the box the next number will
 * go into (Theory first, then CA) is marked. Numbers go into the selected
 * student; when both boxes are filled the selection moves to the next
 * student by itself. So a whole class is just:
 *
 *   "student 1, 1314"   → 1st student: Theory 13, CA 14 → moves to the 2nd
 *   "1520"              → 2nd student: 15 / 20            → moves to the 3rd
 *   "13 16", "2020"     → 3rd 13 / 16, 4th 20 / 20
 *
 * Also understood:
 *   "number 5" / "student 5"   select that student (no scores needed)
 *   "next"                     skip to the next student
 *   "theory 12" / "CA 9"       fill one box of the selected student
 *   "undo"  "save"  "stop"/"done"
 * Glued digits ("1314") are split against the page's expected totals.
 *
 * Voice fills the same boxes typing does (onManualTheoryChange /
 * onCaScoreChange). Nothing is saved until Save all. Scores above the
 * expected totals are refused, never written.
 */
(function (global) {
    'use strict';

    // examResults is a top-level const in examResults.js.
    function manager() {
        // eslint-disable-next-line no-undef
        return typeof examResults !== 'undefined' ? examResults : global.examResults;
    }

    function escapeHtml(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    const FIELDS = ['theory', 'ca'];
    const LABEL = { theory: 'Theory', ca: 'CA' };

    const st = {
        session: null,
        listening: false,
        row: 0,             // selected student, 1-based; 0 = none
        filled: new Set(),  // boxes filled since this student was selected
        finished: false,    // ran past the last student
        preview: null,      // selection before an early (interim) jump
        history: []
    };
    let dock = null;

    const fmt = (n) => {
        const m = manager();
        return m && typeof m._fmt === 'function' ? m._fmt(n) : String(n);
    };
    const total = () => (manager() ? manager().results.length : 0);
    const resultAt = (n) => manager().results[n - 1];
    const limit = (field) => {
        const l = manager()._scoreLimit(field);
        return l === null || l === 0 ? null : l;
    };
    const nextField = () => FIELDS.find(f => !st.filled.has(f)) || null;

    // ── Highlight ───────────────────────────────────────────────────────
    function inputIds(id, field) {
        return field === 'theory'
            ? [`manual-theory-${id}`, `mobile-manual-theory-${id}`]
            : [`ca-score-${id}`, `mobile-ca-score-${id}`];
    }

    /** Paint the selected row and its next box. Runs after every re-render. */
    function paint() {
        document.querySelectorAll('.voice-current').forEach(el => el.classList.remove('voice-current'));
        document.querySelectorAll('.voice-next').forEach(el => el.classList.remove('voice-next'));
        if (!st.listening || !st.row) return;
        const r = resultAt(st.row);
        if (!r) return;
        document.querySelectorAll(`[data-result-id="${CSS.escape(r.id)}"]`).forEach(el => el.classList.add('voice-current'));
        const field = nextField();
        if (field) {
            inputIds(r.id, field).forEach(id => {
                const el = document.getElementById(id);
                if (el) el.classList.add('voice-next');
            });
        }
    }

    function scrollToRow() {
        const r = st.row && resultAt(st.row);
        if (!r) return;
        const els = Array.from(document.querySelectorAll(`[data-result-id="${CSS.escape(r.id)}"]`));
        const visible = els.find(el => el.offsetParent !== null);
        if (visible) visible.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }

    function describeSelection() {
        if (!dock) return;
        const r = st.row && resultAt(st.row);
        if (!r || st.finished) {
            dock.setTitle('Listening');
            return;
        }
        const field = nextField();
        dock.setTitle(`${st.row}. ${r.studentName}${field ? ` · ${LABEL[field]} next` : ''}`);
    }

    function select(n, { scroll = true } = {}) {
        st.row = n;
        st.filled = new Set();
        st.finished = false;
        paint();
        describeSelection();
        if (scroll) scrollToRow();
    }

    function advance() {
        if (st.row < total()) {
            select(st.row + 1);
            return true;
        }
        st.finished = true;
        st.filled = new Set();
        paint();
        describeSelection();
        return false;
    }

    // ── Writing scores ──────────────────────────────────────────────────
    function snapshot() {
        const m = manager();
        const r = resultAt(st.row);
        return {
            row: st.row,
            filled: new Set(st.filled),
            finished: st.finished,
            id: r ? r.id : null,
            theory: r ? m.manualTheoryScores[r.id] : undefined,
            ca: r ? m.caScores[r.id] : undefined
        };
    }

    function write(field, value) {
        const m = manager();
        const r = resultAt(st.row);
        if (field === 'theory') m.onManualTheoryChange(r.id, String(value));
        else m.onCaScoreChange(r.id, String(value));
        st.filled.add(field);
    }

    function checkValue(field, value, problems) {
        const l = limit(field);
        if (l === null) {
            problems.push(`Set the expected ${LABEL[field]} total at the top of the page first (what ${LABEL[field]} is marked out of).`);
            return false;
        }
        if (value > l) {
            problems.push(`Student ${st.row}: ${LABEL[field]} is out of ${fmt(l)} — heard ${fmt(value)}.`);
            return false;
        }
        return true;
    }

    function needRow(problems) {
        if (st.finished) {
            problems.push('That was the last student. Say “save”, or a student number to go back.');
            return false;
        }
        if (!st.row) {
            problems.push('Say a student number first — “student 1”.');
            return false;
        }
        return true;
    }

    /** One spoken number into the selected student. */
    function takeNumber(op, done, problems) {
        if (!needRow(problems)) return;
        const field = nextField();
        const r = resultAt(st.row);
        const before = snapshot();

        // Fits the next box as said: "13" → Theory 13.
        const l = limit(field);
        if (l !== null && op.v <= l) {
            write(field, op.v);
            st.history.push(before);
            done.push({ row: st.row, name: r.studentName, parts: [`${LABEL[field]} ${fmt(op.v)}`] });
        } else if (field === 'theory' && op.raw && op.raw.length >= 3 && limit('theory') !== null && limit('ca') !== null) {
            // Two scores said as one: "1314" → 13 and 14. Never a two-digit
            // number — "45" over a total of 30 is a mistake to flag, not 4 and 5.
            const parts = global.VoiceInput.splitDigits(op.raw, [limit('theory'), limit('ca')]);
            if (!parts) {
                problems.push(`Student ${st.row}: couldn't fit “${op.raw}” into Theory (out of ${fmt(limit('theory'))}) and CA (out of ${fmt(limit('ca'))}).`);
                return;
            }
            write('theory', parts[0]);
            write('ca', parts[1]);
            st.history.push(before);
            done.push({ row: st.row, name: r.studentName, parts: [`Theory ${fmt(parts[0])}`, `CA ${fmt(parts[1])}`] });
        } else {
            if (field === 'theory' && op.raw && op.raw.length >= 3 && limit('theory') !== null && limit('ca') === null) {
                problems.push('Set the expected CA total at the top of the page first (what CA is marked out of).');
            } else {
                checkValue(field, op.v, problems);
            }
            return;
        }
        if (!nextField() && !advance()) {
            problems.push('That was the last student. Say “save” to save everything, or a student number to go back.');
        } else {
            paint();
        }
    }

    /** "theory 12" / "CA 9" into the selected student. */
    function takeLabelled(op, done, problems) {
        if (!needRow(problems)) return;
        if (!checkValue(op.field, op.v, problems)) return;
        const r = resultAt(st.row);
        st.history.push(snapshot());
        write(op.field, op.v);
        done.push({ row: st.row, name: r.studentName, parts: [`${LABEL[op.field]} ${fmt(op.v)}`] });
        if (!nextField() && !advance()) {
            problems.push('That was the last student. Say “save” to save everything, or a student number to go back.');
        } else {
            paint();
        }
    }

    /**
     * "student N". A recogniser can glue the scores onto the number
     * ("student 11314" for "student 1, 1314"): when N is past the end of the
     * list, peel the row off the front and keep the rest as scores.
     */
    function takeRow(op, problems) {
        const n = op.n;
        if (Number.isInteger(n) && n >= 1 && n <= total()) {
            select(n);
            return null;
        }
        if (op.raw && op.raw.length > 2) {
            for (let len = 1; len <= Math.min(3, op.raw.length - 1); len++) {
                const row = parseInt(op.raw.slice(0, len), 10);
                const rest = op.raw.slice(len);
                if (row < 1 || row > total() || rest[0] === '0') continue;
                const t = limit('theory');
                const c = limit('ca');
                const restFits = (t !== null && parseInt(rest, 10) <= t)
                    || (t !== null && c !== null && global.VoiceInput.splitDigits(rest, [t, c]));
                if (restFits) {
                    select(row);
                    return { op: 'num', v: parseInt(rest, 10), raw: rest };
                }
            }
        }
        problems.push(`There's no student ${fmt(n)} — this list has ${total()} student${total() === 1 ? '' : 's'}.`);
        return null;
    }

    function undo() {
        const last = st.history.pop();
        if (!last) return null;
        const m = manager();
        if (last.id) {
            m.onManualTheoryChange(last.id, last.theory === undefined ? '' : String(last.theory));
            m.onCaScoreChange(last.id, last.ca === undefined ? '' : String(last.ca));
        }
        st.row = last.row;
        st.filled = last.filled;
        st.finished = last.finished;
        paint();
        describeSelection();
        scrollToRow();
        return last.row;
    }

    async function saveAll() {
        stop();
        const m = manager();
        if (m && typeof m.saveAllManualTheoryScores === 'function') await m.saveAllManualTheoryScores();
    }

    function updateProgress() {
        const m = manager();
        if (!m || !dock) return;
        const done = m.results.filter(r => m.manualTheoryScores[r.id] !== undefined || m.caScores[r.id] !== undefined).length;
        dock.setProgress(total() ? `${done} of ${total()} have scores` : '');
    }

    // ── Phrases ─────────────────────────────────────────────────────────
    function bestReading(alternatives) {
        let best = null;
        alternatives.forEach((text, rank) => {
            const parsed = global.VoiceInput.parseScores(text);
            const score = parsed.ops.length * 10 - parsed.unclear.length - rank * 0.1;
            if (!best || score > best.score) best = { text, parsed, score };
        });
        return best;
    }

    function handlePhrase(alternatives) {
        // The final phrase is processed from where the selection was before
        // any early jump, so "13 14, student 2" puts 13 14 on the right row.
        if (st.preview) {
            st.row = st.preview.row;
            st.filled = st.preview.filled;
            st.finished = st.preview.finished;
            st.preview = null;
            paint();
            describeSelection();
        }
        const reading = bestReading(alternatives);
        if (!reading) return;
        const { text, parsed } = reading;
        const done = [];
        const problems = [];
        const notes = [];
        let stopAfter = false;
        let saveAfter = false;

        const queue = parsed.ops.slice();
        while (queue.length) {
            const op = queue.shift();
            if (op.op === 'row') {
                const leftover = takeRow(op, problems);
                if (leftover) queue.unshift(leftover);
            } else if (op.op === 'next') {
                if (!advance()) problems.push('That was the last student.');
            } else if (op.op === 'num') {
                takeNumber(op, done, problems);
            } else if (op.op === 'set') {
                takeLabelled(op, done, problems);
            } else if (op.op === 'cmd') {
                if (op.cmd === 'undo') {
                    const row = undo();
                    if (row !== null) notes.push(`Undid student ${row}`);
                    else problems.push('Nothing to undo.');
                } else if (op.cmd === 'stop') stopAfter = true;
                else if (op.cmd === 'save') saveAfter = true;
            }
        }

        if (!parsed.ops.length) {
            problems.push(`Didn't catch that (“${text.length > 50 ? text.slice(0, 49) + '…' : text}”). Say a score like “13 14”, or “student 2”.`);
        }

        // Merge consecutive writes to the same student into one line.
        const lines = [];
        done.forEach(d => {
            const prev = lines[lines.length - 1];
            if (prev && prev.row === d.row) prev.parts.push(...d.parts);
            else lines.push({ row: d.row, name: d.name, parts: d.parts.slice() });
        });
        const html = lines.map(l => `<strong>${l.row}. ${escapeHtml(l.name)}</strong> <span class="voice-detail">${l.parts.join(' · ')}</span>`)
            .concat(notes.map(escapeHtml));
        if (problems.length) {
            dock.setHeard(html.concat(problems.map(escapeHtml)).join('<br>'), 'warn');
        } else if (html.length) {
            dock.setHeard(html.join('<br>'), 'ok');
        } else {
            dock.setHeard('', '');
        }
        updateProgress();

        if (saveAfter) saveAll();
        else if (stopAfter) stop();
    }

    /**
     * Move the highlight while the teacher is still talking: as soon as the
     * recogniser has "number 3", select it — before the phrase is finished.
     * Only a trailing "student N" with nothing after it is acted on early.
     */
    function handleInterim(text) {
        if (dock) dock.setInterim(text);
        if (!text) return;
        const ops = global.VoiceInput.parseScores(text).ops;
        const last = ops[ops.length - 1];
        if (last && last.op === 'row' && Number.isInteger(last.n) && last.n >= 1 && last.n <= total() && last.n !== st.row) {
            if (!st.preview) st.preview = { row: st.row, filled: new Set(st.filled), finished: st.finished };
            select(last.n);
        }
    }

    // ── Listening ───────────────────────────────────────────────────────
    function ensureDock() {
        if (dock) return dock;
        dock = global.VoiceInput.createDock({
            id: 'results-voice-dock',
            ariaLabel: 'Voice scores',
            onMic: stop,
            buttons: [
                {
                    id: 'results-voice-undo', label: 'Undo', icon: 'undo',
                    onClick: () => {
                        const row = undo();
                        dock.setHeard(row !== null ? `Undid student ${row}` : 'Nothing to undo.', row !== null ? 'ok' : 'warn');
                        updateProgress();
                    }
                },
                { id: 'results-voice-save', label: 'Save all', primary: true, onClick: saveAll }
            ]
        });
        return dock;
    }

    /** Start on the first student without scores, or the first student. */
    function firstUnscored() {
        const m = manager();
        const idx = m.results.findIndex(r => m.manualTheoryScores[r.id] === undefined && m.caScores[r.id] === undefined);
        return idx >= 0 ? idx + 1 : 1;
    }

    function start() {
        const m = manager();
        if (st.listening || !global.VoiceInput || !m) return;
        if (!total()) {
            Utils.showToast('There are no submissions to score yet.', 'info');
            return;
        }
        st.history = [];
        st.listening = true;
        const d = ensureDock();
        d.show();
        d.setHeard('Say the scores — “13 14” fills Theory and CA, then moves to the next student. Say “student 5” to jump.', '');
        select(st.row && st.row <= total() && !st.finished ? st.row : firstUnscored());
        updateProgress();
        st.session = global.VoiceInput.listen({
            onPhrase: handlePhrase,
            onInterim: handleInterim,
            onStateChange: (s) => {
                if (s === 'stopped') {
                    st.listening = false;
                    st.session = null;
                    d.hide();
                    paint();
                }
            },
            onError: (message) => Utils.showToast(message, 'error')
        });
    }

    function stop() {
        if (st.session) st.session.stop();
        st.session = null;
        st.listening = false;
        st.preview = null;
        if (dock) dock.hide();
        paint();
    }

    function toggle() {
        if (st.listening) stop();
        else start();
    }

    async function init() {
        if (!global.VoiceInput || !global.VoiceInput.isSupported()) return;
        if (!(await global.VoiceInput.isEnabled())) return;
        const m = manager();
        if (!m) return;

        // Every score change re-renders the list; keep the selection painted.
        ['renderTable', 'renderCards'].forEach(fn => {
            const original = m[fn];
            if (typeof original !== 'function' || original._voiceWrapped) return;
            const wrapped = function () {
                const out = original.apply(this, arguments);
                paint();
                return out;
            };
            wrapped._voiceWrapped = true;
            m[fn] = wrapped;
        });

        // Number the rows so "student 3" has something to point at.
        m.showRowNumbers = true;
        if (m.results.length) {
            m.renderTable();
            m.renderCards();
        }

        const fab = document.createElement('button');
        fab.type = 'button';
        fab.id = 'results-voice-fab';
        fab.className = 'voice-fab';
        fab.title = 'Speak scores — “13 14” for Theory and CA';
        fab.setAttribute('aria-label', 'Speak scores');
        fab.innerHTML = global.VoiceInput.MIC_SVG;
        fab.addEventListener('click', toggle);
        document.body.appendChild(fab);
    }

    global.ResultsVoice = { init, start, stop, toggle, _handlePhrase: handlePhrase, _handleInterim: handleInterim, _state: st };

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})(window);
