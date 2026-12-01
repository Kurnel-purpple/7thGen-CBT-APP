/**
 * theoryVoice.js — Voice Entry on a student's script (results.html), where
 * a teacher marks each theory answer.
 *
 * Same cursor idea as the results list: one theory question is SELECTED
 * (its card highlighted, its score box ringed). A spoken number becomes that
 * question's score and the selection moves to the next theory question, so
 * marking a script is just reading and saying the marks:
 *
 *   "8"            → selected question gets 8, moves to the next theory question
 *   "question 42"  → select Q42 (the number shown on the card). "question 2"
 *                    when there's no Q2 theory card = the 2nd theory question
 *   "question 42, 7" / "next" / "undo" / "save" / "stop"
 *   "seven and a half", "7.5" are fine. A score above the question's
 *   points is refused, never written.
 *
 * Scores go into the same boxes and the same resultsController.theoryScores
 * typing uses; "Save Theory Grades" (or saying "save") saves them.
 */
(function (global) {
    'use strict';

    function controller() {
        // eslint-disable-next-line no-undef
        return typeof resultsController !== 'undefined' ? resultsController : global.resultsController;
    }

    function escapeHtml(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    const fmt = (n) => {
        const x = Number(n);
        return Number.isInteger(x) ? String(x) : x.toFixed(1);
    };

    const st = { session: null, listening: false, idx: -1, finished: false, preview: null, history: [] };
    let dock = null;
    let items = []; // [{ q, num (shown "Q" number), k (1-based theory order), max }]

    function buildItems() {
        const c = controller();
        const exam = c && c.currentExam;
        if (!exam || !Array.isArray(exam.questions)) return [];
        const list = [];
        exam.questions.forEach((q, i) => {
            if (q.type !== 'theory') return;
            if (!document.getElementById(`theory-score-${q.id}`)) return;
            list.push({ q, num: i + 1, k: list.length + 1, max: parseFloat(q.points) || 0 });
        });
        return list;
    }

    const inputFor = (it) => document.getElementById(`theory-score-${it.q.id}`);
    const cardFor = (it) => { const el = inputFor(it); return el ? el.closest('.result-item') : null; };

    // ── Highlight ───────────────────────────────────────────────────────
    function paint() {
        document.querySelectorAll('.voice-current').forEach(el => el.classList.remove('voice-current'));
        document.querySelectorAll('.voice-next').forEach(el => el.classList.remove('voice-next'));
        if (!st.listening || st.finished || st.idx < 0) return;
        const it = items[st.idx];
        const card = it && cardFor(it);
        if (card) card.classList.add('voice-current');
        const input = it && inputFor(it);
        if (input) input.classList.add('voice-next');
    }

    function describe() {
        if (!dock) return;
        const it = items[st.idx];
        if (!it || st.finished) { dock.setTitle('Listening'); return; }
        dock.setTitle(`Q${it.num} · out of ${fmt(it.max)}`);
    }

    function select(idx, { scroll = true } = {}) {
        st.idx = idx;
        st.finished = false;
        paint();
        describe();
        if (scroll) {
            const card = cardFor(items[idx]);
            if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
    }

    function advance() {
        if (st.idx + 1 < items.length) { select(st.idx + 1); return true; }
        st.finished = true;
        paint();
        describe();
        return false;
    }

    /** "question N": the card numbered N, else the Nth theory question. */
    function resolveQuestion(n) {
        if (!Number.isInteger(n)) return -1;
        const byNum = items.findIndex(it => it.num === n);
        if (byNum >= 0) return byNum;
        if (n >= 1 && n <= items.length) return n - 1;
        return -1;
    }

    // ── Writing ─────────────────────────────────────────────────────────
    function setScore(it, value) {
        const c = controller();
        const input = inputFor(it);
        if (input) input.value = value === undefined ? '' : String(value);
        if (value === undefined) delete c.theoryScores[it.q.id];
        else c.theoryScores[it.q.id] = value;
    }

    function takeNumber(v, done, problems) {
        if (st.finished) {
            problems.push('That was the last theory question. Say “save”, or a question number to go back.');
            return;
        }
        const it = items[st.idx];
        if (!it) return;
        if (v > it.max) {
            problems.push(`Q${it.num} is out of ${fmt(it.max)} — heard ${fmt(v)}.`);
            return;
        }
        const c = controller();
        st.history.push({ idx: st.idx, finished: st.finished, value: c.theoryScores[it.q.id] });
        setScore(it, v);
        done.push(`<strong>Q${it.num}</strong> <span class="voice-detail">${fmt(v)} / ${fmt(it.max)}</span>`);
        if (!advance()) problems.push('That was the last theory question. Say “save” to save the grades.');
    }

    /** "question N"; peels a glued score off the end ("question 427" = Q42, 7). */
    function takeQuestion(op, problems) {
        const idx = resolveQuestion(op.n);
        if (idx >= 0) { select(idx); return null; }
        if (op.raw && op.raw.length > 1) {
            for (let len = op.raw.length - 1; len >= 1; len--) {
                const qi = resolveQuestion(parseInt(op.raw.slice(0, len), 10));
                const rest = op.raw.slice(len);
                if (qi < 0 || (rest[0] === '0' && rest.length > 1)) continue;
                if (parseInt(rest, 10) <= items[qi].max) {
                    select(qi);
                    return parseInt(rest, 10);
                }
            }
        }
        problems.push(`There's no theory question ${fmt(op.n)} on this script.`);
        return null;
    }

    function undo() {
        const last = st.history.pop();
        if (!last) return null;
        const it = items[last.idx];
        setScore(it, last.value);
        select(last.idx);
        return it.num;
    }

    async function save() {
        stop();
        const c = controller();
        if (c && typeof c.saveTheoryScores === 'function') await c.saveTheoryScores();
    }

    function updateProgress() {
        if (!dock) return;
        const c = controller();
        const marked = items.filter(it => c.theoryScores[it.q.id] !== undefined && c.theoryScores[it.q.id] !== null && c.theoryScores[it.q.id] !== '').length;
        dock.setProgress(`${marked} of ${items.length} marked`);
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
        if (st.preview) {
            st.idx = st.preview.idx;
            st.finished = st.preview.finished;
            st.preview = null;
            paint();
            describe();
        }
        const reading = bestReading(alternatives);
        if (!reading) return;
        const { text, parsed } = reading;
        const done = [];
        const problems = [];
        let stopAfter = false;
        let saveAfter = false;

        const queue = parsed.ops.slice();
        while (queue.length) {
            const op = queue.shift();
            if (op.op === 'row') {
                const leftover = takeQuestion(op, problems);
                if (leftover !== null) takeNumber(leftover, done, problems);
            } else if (op.op === 'next') {
                if (!advance()) problems.push('That was the last theory question.');
            } else if (op.op === 'num' || op.op === 'set') {
                takeNumber(op.v, done, problems);
            } else if (op.op === 'cmd') {
                if (op.cmd === 'undo') {
                    const n = undo();
                    if (n !== null) done.push(`Undid Q${n}`);
                    else problems.push('Nothing to undo.');
                } else if (op.cmd === 'stop') stopAfter = true;
                else if (op.cmd === 'save') saveAfter = true;
            }
        }

        if (!parsed.ops.length) {
            problems.push(`Didn't catch that (“${text.length > 50 ? text.slice(0, 49) + '…' : text}”). Say a mark like “8”, or “question 42”.`);
        }
        const html = done.concat(problems.map(escapeHtml));
        dock.setHeard(html.join('<br>'), problems.length ? 'warn' : (done.length ? 'ok' : ''));
        updateProgress();

        if (saveAfter) save();
        else if (stopAfter) stop();
    }

    function handleInterim(text) {
        if (dock) dock.setInterim(text);
        if (!text) return;
        const ops = global.VoiceInput.parseScores(text).ops;
        const last = ops[ops.length - 1];
        if (last && last.op === 'row') {
            const idx = resolveQuestion(last.n);
            if (idx >= 0 && idx !== st.idx) {
                if (!st.preview) st.preview = { idx: st.idx, finished: st.finished };
                select(idx);
            }
        }
    }

    // ── Listening ───────────────────────────────────────────────────────
    function ensureDock() {
        if (dock) return dock;
        dock = global.VoiceInput.createDock({
            id: 'theory-voice-dock',
            ariaLabel: 'Voice marking',
            onMic: stop,
            buttons: [
                {
                    id: 'theory-voice-undo', label: 'Undo', icon: 'undo',
                    onClick: () => {
                        const n = undo();
                        dock.setHeard(n !== null ? `Undid Q${n}` : 'Nothing to undo.', n !== null ? 'ok' : 'warn');
                        updateProgress();
                    }
                },
                { id: 'theory-voice-save', label: 'Save', primary: true, onClick: save }
            ]
        });
        return dock;
    }

    function start() {
        if (st.listening || !global.VoiceInput) return;
        items = buildItems();
        if (!items.length) {
            Utils.showToast('This script has no theory answers to mark.', 'info');
            return;
        }
        const c = controller();
        st.history = [];
        st.listening = true;
        const d = ensureDock();
        d.show();
        d.setHeard('Say the mark for the highlighted answer — “8” — and it moves to the next one. Say “question 42” to jump.', '');
        const firstUnmarked = items.findIndex(it => c.theoryScores[it.q.id] === undefined || c.theoryScores[it.q.id] === 0);
        select(firstUnmarked >= 0 ? firstUnmarked : 0);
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

    /** Teachers only, and only once the script has rendered theory boxes. */
    async function init() {
        const ds = global.dataService;
        const user = ds && typeof ds.getCurrentUser === 'function' ? ds.getCurrentUser() : null;
        if (!user || user.role !== 'teacher') return;
        if (!global.VoiceInput || !global.VoiceInput.isSupported()) return;
        if (!(await global.VoiceInput.isEnabled())) return;

        // results.js renders asynchronously; wait (up to ~15s) for the boxes.
        for (let i = 0; i < 60 && !buildItems().length; i++) {
            await new Promise(r => setTimeout(r, 250));
        }
        if (!buildItems().length) return;

        const fab = document.createElement('button');
        fab.type = 'button';
        fab.id = 'theory-voice-fab';
        fab.className = 'voice-fab';
        fab.title = 'Mark theory answers by voice — say the mark, e.g. “8”';
        fab.setAttribute('aria-label', 'Mark theory answers by voice');
        fab.innerHTML = global.VoiceInput.MIC_SVG;
        fab.addEventListener('click', toggle);
        document.body.appendChild(fab);
    }

    global.TheoryVoice = { init, start, stop, toggle, _handlePhrase: handlePhrase, _handleInterim: handleInterim, _state: st };

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})(window);
