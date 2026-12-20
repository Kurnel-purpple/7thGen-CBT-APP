/**
 * recordScoresVoice.js — Voice Entry on the Record Scores page.
 *
 * Same way of speaking as the exam results page (cbt/js/resultsVoice.js): one
 * student is selected, numbers fill that student's empty boxes from left to
 * right, and a finished student moves the selection to the next.
 *
 *   "35 50"  or "3550"        CA 35, Exam 50, then the next student
 *   "15 16 24 22"             the four-box form
 *   "student 5" / "next"      choose a student
 *   "exam 45", "second CA 12", "objective 20", "theory 18"   one box
 *   "undo"  "save"  "stop"
 *
 * Marks go in through the page's own boxes, so limits, totals, drafts and
 * saving work exactly as they do for typing. Boxes filled by a CBT exam are
 * skipped. Nothing is saved until Save.
 */
(function (global) {
    'use strict';

    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const LAST = 'That was the last student. Say “save”, or a student number to go back.';
    const WORDS = { caone: 'ca1', catwo: 'ca2', objective: 'obj', objectives: 'obj', exam: 'exam', exams: 'exam', examination: 'exam' };

    const st = {
        session: null, listening: false,
        id: null,               // selected student; null once past the last one
        filled: new Set(),      // boxes filled since this student was selected
        preview: null,          // selection before an early (interim) jump
        history: []
    };
    let page = null;            // window.recordScores.voice
    let dock = null;

    const label = (f) => page.LABEL[f];
    const indexOf = (rows, id) => rows.findIndex((r) => r.id === id);
    const current = () => page.rows().find((r) => r.id === st.id) || null;
    const left = (row) => row.fields.filter((f) => !st.filled.has(f));

    /** "1st CA", "CA 2 15", "c.a." -> words parseScores can read as box names. */
    function prepare(text) {
        let t = String(text || '').toLowerCase().replace(/\bc\s*\.?\s*a\b\.?/g, 'ca').replace(/\bsee a\b/g, 'ca');
        if (page.detailed()) {
            t = t.replace(/\b(1st|first)\s+(ca|test)\b/g, ' caone ').replace(/\b(2nd|second)\s+(ca|test)\b/g, ' catwo ')
                // "CA 2 15" names the box; "CA 2" alone is a mark of 2
                .replace(/\bca\s+(1|one)\b(?=\s+\w)/g, ' caone ').replace(/\bca\s+(2|two|to|too)\b(?=\s+\w)/g, ' catwo ');
        }
        return t;
    }
    const parse = (text) => global.VoiceInput.parseScores(prepare(text), WORDS);

    // ------------------------------------------------------------ selection

    function paint() {
        document.querySelectorAll('.voice-current, .voice-next').forEach((el) => el.classList.remove('voice-current', 'voice-next'));
        if (!st.listening) return;
        const row = current();
        if (!row) { dock.setTitle('Listening'); return; }
        page.rowEl(row.id)?.classList.add('voice-current');
        const next = left(row)[0];
        if (next) page.box(row.id, next)?.classList.add('voice-next');
        dock.setTitle(`${indexOf(page.rows(), row.id) + 1}. ${row.name}${next ? ` · ${label(next)} next` : ''}`);
    }

    function select(id) {
        st.id = id;
        st.filled = new Set();
        paint();
        if (id) page.rowEl(id)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }

    /** On to the next student who has a box to fill. False at the end. */
    function advance() {
        const rows = page.rows();
        const next = rows.slice(indexOf(rows, st.id) + 1).find((r) => r.fields.length);
        select(next ? next.id : null);
        return !!next;
    }

    const mark = () => ({ id: st.id, filled: new Set(st.filled) });
    const restore = (m) => { st.id = m.id; st.filled = m.filled; paint(); };

    // -------------------------------------------------------------- writing

    function write(row, pairs, done) {
        st.history.push({ ...mark(), before: pairs.map(([f]) => [f, page.get(row.id, f)]) });
        pairs.forEach(([f, v]) => { page.set(row.id, f, v); st.filled.add(f); });
        done.push({ n: indexOf(page.rows(), row.id) + 1, name: row.name, parts: pairs.map(([f, v]) => `${label(f)} ${v}`) });
        return left(row).length || advance();
    }

    /**
     * Scores said as one number: "1314" -> 13, 14 against the limits of the
     * boxes still empty. Two digits each is the normal case. Null when nothing
     * fits or two readings are equally good: a wrong mark is worse than asking.
     */
    function splitRun(digits, limits) {
        const found = [];
        (function walk(rest, parts) {
            if (!rest) { if (parts.length > 1) found.push(parts); return; }
            if (parts.length >= limits.length) return;
            for (let n = 1; n <= Math.min(3, rest.length); n++) {
                const part = rest.slice(0, n);
                if ((n === 1 || part[0] !== '0') && Number(part) <= limits[parts.length]) walk(rest.slice(n), parts.concat(part));
            }
        })(digits, []);
        const cost = (parts) => parts.reduce((sum, p) => sum + Math.abs(p.length - 2), 0);
        found.sort((a, b) => cost(a) - cost(b));
        if (!found.length || (found[1] && cost(found[1]) === cost(found[0]))) return null;
        return found[0].map(Number);
    }

    function takeNumber(op, done, problems) {
        const row = current();
        if (!row) { problems.push(LAST); return; }
        const open = left(row);
        if (!open.length) { problems.push(`${row.name}'s scores all come from the CBT exam.`); return; }
        let values = [op.v];
        if (op.v > page.max(open[0])) {
            // Never split two digits: "45" over 40 is a mistake, not 4 and 5.
            values = op.raw && op.raw.length > 2 ? splitRun(op.raw, open.map(page.max)) : null;
            if (!values) {
                problems.push(op.raw && op.raw.length > 2
                    ? `Not sure how to split “${op.raw}”. Say the scores one at a time.`
                    : `${row.name}: ${label(open[0])} is out of ${page.max(open[0])}, heard ${op.v}.`);
                return;
            }
        }
        if (!write(row, values.map((v, i) => [open[i], v]), done)) problems.push(LAST);
    }

    function takeLabelled(op, done, problems) {
        const row = current();
        if (!row) { problems.push(LAST); return; }
        // Plain "CA" on the four-box form: the first CA still empty.
        const field = op.field === 'ca' && page.detailed() ? (st.filled.has('ca1') ? 'ca2' : 'ca1') : op.field;
        if (!row.fields.includes(field)) {
            const onForm = (page.detailed() ? ['ca1', 'ca2', 'obj', 'theory'] : ['ca', 'exam']).includes(field);
            problems.push(!onForm
                ? `There is no ${label(field)} box on this form.`
                : `${row.name}'s ${label(field)} comes from the CBT exam.`);
            return;
        }
        if (op.v > page.max(field)) { problems.push(`${row.name}: ${label(field)} is out of ${page.max(field)}, heard ${op.v}.`); return; }
        if (!write(row, [[field, op.v]], done)) problems.push(LAST);
    }

    /** "student N". Scores glued to the number ("student 13550") are peeled off. */
    function takeRow(op, problems) {
        const rows = page.rows();
        if (rows[op.n - 1]) { select(rows[op.n - 1].id); return null; }
        const raw = op.raw || '';
        for (let n = 1; n <= Math.min(3, raw.length - 2); n++) {
            const row = rows[Number(raw.slice(0, n)) - 1];
            const rest = raw.slice(n);
            if (!row || !row.fields.length || rest[0] === '0') continue;
            if (Number(rest) <= page.max(row.fields[0]) || splitRun(rest, row.fields.map(page.max))) {
                select(row.id);
                return { op: 'num', v: Number(rest), raw: rest };
            }
        }
        problems.push(`There is no student ${op.n}. This list has ${rows.length}.`);
        return null;
    }

    function undo() {
        const last = st.history.pop();
        if (!last) return false;
        last.before.forEach(([f, v]) => page.set(last.id, f, v));
        restore(last);
        page.rowEl(last.id)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return true;
    }

    // -------------------------------------------------------------- phrases

    function onPhrase(alternatives) {
        // Judge the finished phrase from where things stood before an early jump.
        if (st.preview) { restore(st.preview); st.preview = null; }
        const best = alternatives
            .map((text, rank) => { const p = parse(text); return { text, p, score: p.ops.length * 10 - p.unclear.length - rank * 0.1 }; })
            .sort((a, b) => b.score - a.score)[0];
        if (!best) return;

        const done = [], problems = [], notes = [];
        let after = null;
        const queue = best.p.ops.slice();
        while (queue.length) {
            const op = queue.shift();
            if (op.op === 'row') { const rest = takeRow(op, problems); if (rest) queue.unshift(rest); }
            else if (op.op === 'next') { if (!advance()) problems.push(LAST); }
            else if (op.op === 'num') takeNumber(op, done, problems);
            else if (op.op === 'set') takeLabelled(op, done, problems);
            else if (op.cmd === 'undo') { if (undo()) notes.push('Undone.'); else problems.push('Nothing to undo.'); }
            else after = op.cmd;
            // Anything said after a mistake would land in the wrong box.
            if (problems.length) break;
        }
        if (!best.p.ops.length) problems.push(`Didn't catch “${best.text.slice(0, 50)}”. Say the scores, or “student 2”.`);

        const lines = [];
        done.forEach((d) => {
            const prev = lines[lines.length - 1];
            if (prev && prev.n === d.n) prev.parts.push(...d.parts); else lines.push(d);
        });
        dock.setHeard(lines.map((l) => `<strong>${l.n}. ${esc(l.name)}</strong> <span class="voice-detail">${esc(l.parts.join(' · '))}</span>`)
            .concat(notes.concat(problems).map(esc)).join('<br>'), problems.length ? 'warn' : 'ok');
        progress();
        if (after === 'save') saveAll();
        else if (after === 'stop') stop();
    }

    /** Move the highlight as soon as "student 3" is heard, before the phrase ends. */
    function onInterim(text) {
        dock.setInterim(text);
        if (!text) return;
        const last = parse(text).ops.pop();
        const row = last && last.op === 'row' ? page.rows()[last.n - 1] : null;
        if (!row || row.id === st.id) return;
        if (!st.preview) st.preview = mark();
        select(row.id);
    }

    const hasAny = (r) => r.fields.some((f) => page.get(r.id, f) !== null);
    function progress() {
        const rows = page.rows().filter((r) => r.fields.length);
        dock.setProgress(`${rows.filter(hasAny).length} of ${rows.length} done`);
    }

    // ------------------------------------------------------------ listening

    function saveAll() { stop(); page.save(); }

    function start() {
        const rows = page.rows().filter((r) => r.fields.length);
        if (st.listening) return;
        if (!rows.length) { global.Utils.showToast('There are no boxes to fill on this list.', 'info'); return; }
        dock = dock || global.VoiceInput.createDock({
            id: 'rs-voice-dock', ariaLabel: 'Voice scores', onMic: stop,
            buttons: [
                { id: 'rs-voice-undo', label: 'Undo', icon: 'undo', onClick: () => { const ok = undo(); dock.setHeard(ok ? 'Undone.' : 'Nothing to undo.', ok ? 'ok' : 'warn'); progress(); } },
                { id: 'rs-voice-save', label: 'Save', primary: true, onClick: saveAll }
            ]
        });
        st.history = [];
        st.preview = null;
        st.listening = true;
        document.activeElement?.blur?.();       // puts the phone keyboard away
        dock.show();
        dock.setHeard(page.detailed() ? 'Say the scores in order, like “15 16 24 22”. Say “student 5” to jump.' : 'Say CA then Exam, like “35 50”. Say “student 5” to jump.', '');
        select((rows.find((r) => !hasAny(r)) || rows[0]).id);
        progress();
        st.session = global.VoiceInput.listen({
            onPhrase, onInterim,
            onStateChange: (s) => { if (s === 'stopped') stop(); },
            onError: (message) => global.Utils.showToast(message, 'error')
        });
    }

    function stop() {
        if (!st.listening) return;
        st.listening = false;
        const session = st.session;
        st.session = null;
        st.preview = null;
        if (session) session.stop();
        dock.hide();
        paint();
    }

    async function init() {
        page = global.recordScores && global.recordScores.voice;
        if (!page || !global.VoiceInput?.isSupported() || !(await global.VoiceInput.isEnabled())) return;
        // Another class, subject or form is on screen: what was selected is gone.
        global.addEventListener('rs:render', stop);
        page.enable(start);
    }

    global.RecordScoresVoice = { init, _phrase: onPhrase, _interim: onInterim };
    init();
})(window);
