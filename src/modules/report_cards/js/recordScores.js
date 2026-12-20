/**
 * Record Scores — a teacher types a class's marks for one subject.
 *
 * Flow: class code (teachers) -> class, subject, term, session -> the class list
 * with score boxes -> Save. Reads come from reportCardDataService.js and every
 * write goes through POST /api/cbt/scores (pb_hooks/score_sheets.pb.js), which
 * checks the class code again. Totals are worked out by ds.combineScores, the
 * same function report cards use, so what shows here is what gets printed.
 *
 * Whatever is typed is kept on the device until it is saved, so a lost
 * connection, a phone call or a closed tab does not cost a class of marks.
 */
(function () {
    'use strict';

    const ds = window.dataService;
    const $ = (id) => document.getElementById(id);
    const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const num = (v) => (v === '' || v === null || v === undefined || !isFinite(v) ? null : Number(v));
    const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;
    const plural = (n, one, many) => `${n} ${n === 1 ? one : (many || one + 's')}`;

    const CODES_KEY = 'rs_class_codes';     // this tab only, like the report card gate
    const DRAFT_PREFIX = 'rs_draft:';
    const DRAFT_DAYS = 30;

    const LABEL = { ca: 'CA', exam: 'Exam', ca1: '1st CA', ca2: '2nd CA', obj: 'Objective', theory: 'Theory' };
    const FIELDS = { simple: ['ca', 'exam'], detailed: ['ca1', 'ca2', 'obj', 'theory'] };
    const ICON = {
        back: '<line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/>',
        save: '<path d="M19 21H5a2 2 0 01-2-2V5a2 2 0 012-2h11l5 5v11a2 2 0 01-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/>',
        add: '<path d="M16 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="8.5" cy="7" r="4"/><line x1="20" y1="8" x2="20" y2="14"/><line x1="23" y1="11" x2="17" y2="11"/>',
        removed: '<path d="M16 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="8.5" cy="7" r="4"/><line x1="23" y1="11" x2="17" y2="11"/>',
        x: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
        edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z"/>',
        mic: '<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10v1a7 7 0 0014 0v-1"/><line x1="12" y1="18" x2="12" y2="22"/>',
        info: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>'
    };
    const svg = (name, size = 18) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[name]}</svg>`;

    const st = {
        user: null, isAdmin: false, academic: null,
        codes: {},                  // { classLevel: code }
        sheet: null,                // see openSheet()
        loadId: 0, saving: false,
        voice: null                 // toggle function, once recordScoresVoice.js is ready
    };

    const say = (message, type) => Utils.showToast(esc(message), type || 'info');
    const errorText = (e, fallback) => {
        if ((ds.isNetworkError && ds.isNetworkError(e)) || e?.status === 0) return 'No connection to the server. Check your internet and try again.';
        if (e?.status === 404 && !e?.response?.message?.includes('student')) return 'The server does not have Record Scores yet. Ask your administrator to update it.';
        return e?.response?.message || e?.message || fallback;
    };

    // ---------------------------------------------------------------- codes

    function loadCodes() {
        try { st.codes = JSON.parse(sessionStorage.getItem(CODES_KEY) || '{}') || {}; } catch (_) { st.codes = {}; }
    }
    function storeCodes() {
        try { sessionStorage.setItem(CODES_KEY, JSON.stringify(st.codes)); } catch (_) { /* private mode */ }
    }

    async function unlock(code) {
        const res = await ds.scoreAction('unlock', { code });
        res.classes.forEach((c) => { st.codes[c] = code; });
        storeCodes();
        return res.classes;
    }

    function bindGate() {
        $('rs-gate-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            const input = $('rs-code');
            const err = $('rs-gate-error');
            const btn = $('rs-gate-btn');
            const code = input.value.replace(/\s+/g, '');
            err.textContent = '';
            if (!code) { err.textContent = 'Type the class code your admin gave you.'; return; }
            btn.disabled = true;
            btn.textContent = 'Checking…';
            try {
                const classes = await unlock(code);
                showMain(classes[0]);
            } catch (error) {
                err.textContent = errorText(error, 'Could not check the code.');
                input.select();
            } finally {
                btn.disabled = false;
                btn.textContent = 'Continue';
            }
        });
    }

    // -------------------------------------------------------------- pickers

    function classList() {
        const all = [];
        // Youngest first: the youngest classes are the ones that live here.
        const by = st.academic.classesByLevel || {};
        const order = ['early', 'primary', 'secondary'];
        order.concat(Object.keys(by).filter((l) => !order.includes(l)))
            .forEach((l) => (by[l] || []).forEach((c) => all.push({ ...c, level: l })));
        return all;
    }
    const levelOf = (cls) => classList().find((c) => c.value === cls)?.level || 'primary';

    function fillClasses(selected) {
        const open = classList().filter((c) => st.isAdmin || st.codes[c.value]);
        $('rs-class').innerHTML = (open.length === 1 ? '' : '<option value="">Select class</option>') +
            open.map((c) => `<option value="${esc(c.value)}">${esc(c.text)}</option>`).join('') +
            (st.isAdmin ? '' : '<option value="__more">Open another class…</option>');
        $('rs-class').value = selected || (open.length === 1 ? open[0].value : '');
    }

    async function fillSubjects(selected) {
        const cls = $('rs-class').value;
        const sel = $('rs-subject');
        const level = levelOf(cls);
        // General Knowledge is on the Create Exam list but not in the shared one.
        const base = [...((st.academic.subjectsByLevel || {})[level === 'early' ? 'primary' : level] || []), 'General Knowledge'];
        let saved = [];
        if (cls) {
            try { saved = (await ds.getScoreSheets(context())).map((s) => s.subject); } catch (_) { /* the list still works */ }
        }
        if ($('rs-class').value !== cls) return;        // changed while loading
        const extra = saved.concat(selected ? [selected] : []).filter((s) => !base.some((b) => b.toLowerCase() === s.toLowerCase()));
        const names = [...new Set([...base, ...extra])].sort((a, b) => a.localeCompare(b));
        sel.innerHTML = '<option value="">Select subject</option>' +
            names.map((s) => `<option value="${esc(s)}">${esc(s)}${saved.includes(s) ? ' (saved)' : ''}</option>`).join('') +
            '<option value="__other">Another subject…</option>';
        sel.value = names.find((s) => selected && s.toLowerCase() === selected.toLowerCase()) || '';
        sel.disabled = !cls;
    }

    function fillSessions() {
        const now = ds.normalizeSession(Utils.termCalendar?.session || Utils.getCurrentSession());
        const y = Number(now.slice(0, 4));
        $('rs-session').innerHTML = [y + 1, y, y - 1, y - 2, y - 3].map((n) => `<option value="${n}/${n + 1}">${n}/${n + 1}</option>`).join('');
        $('rs-session').value = now;
    }

    const context = () => ({
        classLevel: $('rs-class').value, subject: $('rs-subject').value,
        term: $('rs-term').value, session: $('rs-session').value
    });

    async function onClassChange() {
        const sel = $('rs-class');
        if (sel.value === '__more') {
            sel.value = st.sheet?.classLevel || '';
            const code = await Utils.showPrompt('Open another class', 'Type the class code your admin gave you.', { placeholder: 'Class code', uppercase: false });
            if (!code) return;
            try {
                const classes = await unlock(code.replace(/\s+/g, ''));
                fillClasses(classes[0]);
            } catch (error) {
                say(errorText(error, 'Could not check the code.'), 'error');
                return;
            }
        }
        const keep = $('rs-subject').value;
        await fillSubjects(keep && !keep.startsWith('__') ? keep : '');
        openSheet();
    }

    async function onSubjectChange() {
        if ($('rs-subject').value === '__other') {
            const name = await Utils.showPrompt('Another subject', 'Type the subject the way it should appear on the report card.', { placeholder: 'e.g. Handwriting', uppercase: false });
            await fillSubjects(name ? name.replace(/\s+/g, ' ').slice(0, 80) : (st.sheet?.subject || ''));
        }
        openSheet();
    }

    // ---------------------------------------------------------------- sheet

    function defaultMax(cbt) {
        const tpl = ds.getReportCardTemplateSync ? ds.getReportCardTemplateSync() : {};
        const ca = num(tpl.caMax) || 40;
        const exam = num(tpl.examMax) || 60;
        // What most of the class's CBT exam was marked out of.
        const seen = {};
        Object.values(cbt).forEach((c) => { seen[c.obj.max] = (seen[c.obj.max] || 0) + 1; });
        const common = Number(Object.keys(seen).sort((a, b) => seen[b] - seen[a])[0]);
        const obj = common > 0 ? common : round1(exam / 2);
        return { ca, exam, ca1: round1(ca / 2), ca2: round1(ca / 2), obj, theory: Math.max(0, round1(exam - obj)) };
    }

    const draftKey = (s) => `${DRAFT_PREFIX}${st.user.id}:${s.classLevel}|${s.subject}|${s.term}|${s.session}`;

    function keepDraft() {
        const s = st.sheet;
        if (!s) return;
        try {
            if (!s.dirty) { localStorage.removeItem(draftKey(s)); return; }
            const entries = {}, removed = {};
            s.changed.forEach((k) => { entries[k] = s.entries[k] || null; });
            s.removedChanged.forEach((k) => { removed[k] = !!s.removed[k]; });
            localStorage.setItem(draftKey(s), JSON.stringify({ at: Date.now(), formType: s.formType, max: s.max, entries, removed }));
        } catch (_) { /* storage full: the marks are still on screen */ }
    }

    function tidyDrafts() {
        const old = Date.now() - DRAFT_DAYS * 864e5;
        for (const k of Object.keys(localStorage)) {
            if (!k.startsWith(DRAFT_PREFIX)) continue;
            try { if (!(JSON.parse(localStorage.getItem(k)).at > old)) localStorage.removeItem(k); } catch (_) { localStorage.removeItem(k); }
        }
    }

    function applyDraft(s) {
        let d = null;
        try { d = JSON.parse(localStorage.getItem(draftKey(s)) || 'null'); } catch (_) { return false; }
        if (!d) return false;
        const here = new Set(s.students.map((x) => x.id));
        s.formType = d.formType === 'detailed' ? 'detailed' : 'simple';
        Object.assign(s.max, d.max || {});
        Object.entries(d.entries || {}).forEach(([k, e]) => {
            if (!here.has(k)) return;           // left the class since
            if (e) s.entries[k] = e; else delete s.entries[k];
            s.changed.add(k);
        });
        Object.entries(d.removed || {}).forEach(([k, on]) => {
            if (!here.has(k)) return;
            if (on) s.removed[k] = true; else delete s.removed[k];
            s.removedChanged.add(k);
        });
        s.dirty = true;
        return true;
    }

    async function openSheet({ quiet } = {}) {
        const ctx = context();
        const id = ++st.loadId;
        st.sheet = null;
        renderActions();
        window.dispatchEvent(new Event('rs:render'));
        const body = $('rs-sheet');
        if (!ctx.classLevel || !ctx.subject || ctx.subject.startsWith('__')) {
            body.innerHTML = `<div class="rs-empty">${ctx.classLevel ? 'Choose a subject to see the class list.' : 'Choose a class and a subject to see the class list.'}</div>`;
            return;
        }
        body.innerHTML = '<div class="rs-empty"><div class="loader"></div>Loading the class list…</div>';
        try {
            const usesCbt = levelOf(ctx.classLevel) !== 'early';
            const [students, sheets, cbt] = await Promise.all([
                ds.getClassListWithRoster(ctx.classLevel),
                ds.getScoreSheets(ctx),
                usesCbt ? ds.getCbtScoresForSubject(ctx) : {}
            ]);
            if (id !== st.loadId) return;
            const saved = sheets.find((s) => s.subject.toLowerCase() === ctx.subject.toLowerCase());
            const tookCbt = students.some((x) => cbt[x.id]);
            const s = {
                ...ctx, students, cbt,
                subject: saved ? saved.subject : ctx.subject,
                formType: saved ? saved.formType : (tookCbt ? 'detailed' : 'simple'),
                max: { ...defaultMax(cbt), ...(saved ? saved.max : {}) },
                entries: saved ? { ...saved.entries } : {},
                removed: saved ? { ...saved.removed } : {},
                changed: new Set(), removedChanged: new Set(), dirty: false,
                savedInfo: saved ? { by: saved.updatedByName, at: saved.updated } : null
            };
            st.sheet = s;
            const restored = applyDraft(s);
            render();
            if (restored && !quiet) say('Scores you had not saved yet were brought back.', 'info');
        } catch (error) {
            if (id !== st.loadId) return;
            console.error('[RecordScores] load failed:', error);
            body.innerHTML = `<div class="rs-empty">${esc(errorText(error, 'The class list could not be loaded.'))}<button type="button" class="btn btn-primary" id="rs-retry">Try again</button></div>`;
            $('rs-retry').onclick = () => openSheet();
        }
    }

    const isCbt = (key) => !!st.sheet.cbt[key];
    const calc = (key) => ds.combineScores(st.sheet.cbt[key] || null, st.sheet.entries[key], st.sheet);

    /** A part the CBT exam already has a mark for is shown, not typed. */
    function cbtPart(key, field) {
        const c = st.sheet.cbt[key];
        if (!c) return null;
        if (field === 'obj') return c.obj;
        if (field === 'theory') return c.theory.score !== null ? c.theory : null;
        if (field === 'exam') return { score: round1(c.obj.score + (c.theory.score || 0)), max: round1(c.obj.max + c.theory.max) };
        return c.ca.score !== null ? c.ca : null;     // ca, ca1, ca2
    }

    function groups() {
        const s = st.sheet;
        const shown = s.students.filter((x) => isCbt(x.id) || !s.removed[x.id]);
        return { took: shown.filter((x) => isCbt(x.id)), rest: shown.filter((x) => !isCbt(x.id)) };
    }

    function cellHtml(student, field) {
        const part = cbtPart(student.id, field);
        const locked = (label, extra) => `<td class="rs-in${extra ? ' rs-span2" colspan="2' : ''}" data-label="${label}"><span class="rs-locked" title="From the CBT exam">${part.score}<small>/${part.max}</small></span></td>`;
        // The CBT result keeps CA as one figure, so it spans both CA boxes.
        if (part && field === 'ca2') return '';
        if (part) return field === 'ca1' ? locked('CA', true) : locked(LABEL[field]);
        const v = st.sheet.entries[student.id]?.[field];
        return `<td class="rs-in" data-label="${LABEL[field]}"><input type="text" inputmode="decimal" autocomplete="off" maxlength="6" data-key="${esc(student.id)}" data-field="${field}" value="${v ?? ''}" aria-label="${LABEL[field]} for ${esc(student.name)}"></td>`;
    }

    /** A grade means something only once every box has a mark that can be right. */
    function isComplete(key) {
        const s = st.sheet;
        return FIELDS[s.formType].every((f) => {
            if (cbtPart(key, f) || !(s.max[f] > 0)) return true;
            const v = num(s.entries[key]?.[f]);
            return v !== null && v >= 0 && v <= s.max[f];
        });
    }

    function totalsHtml(key) {
        const c = calc(key);
        const dash = '<span class="rs-dash">–</span>';
        const grade = c && isComplete(key) ? ds.gradeForPercentage(c.percentage).letter : '';
        const exam = st.sheet.formType === 'detailed' ? `<td class="rs-out rs-exam">${c ? `${c.exam}<small>/${c.examMax}</small>` : dash}</td>` : '';
        return `${exam}<td class="rs-out rs-total">${c ? `${c.total}<small>/${c.possible}</small>` : dash}</td><td class="rs-out rs-grade">${grade ? esc(grade) : dash}</td>`;
    }

    const noteHtml = (key) => (calc(key)?.ignored || [])
        .map((i) => esc(`${i.label}: CBT score ${i.used} used, not the ${i.typed} typed`)).join('<br>');

    function rowHtml(student, i) {
        const note = noteHtml(student.id);
        const tools = [];
        if (student.rosterId) tools.push(`<button type="button" class="rs-icon" data-edit="${esc(student.rosterId)}" title="Edit this student" aria-label="Edit ${esc(student.name)}">${svg('edit', 16)}</button>`);
        if (!isCbt(student.id)) tools.push(`<button type="button" class="rs-icon" data-remove="${esc(student.id)}" title="Does not offer this subject" aria-label="Remove ${esc(student.name)} from this subject">${svg('x', 16)}</button>`);
        return `<tr data-row="${esc(student.id)}"><td class="rs-n">${i}</td>` +
            `<th scope="row" class="rs-name"><span data-n="${i}" title="${esc(student.name)}">${esc(student.name)}</span><em class="rs-note"${note ? '' : ' hidden'}>${note}</em></th>` +
            FIELDS[st.sheet.formType].map((f) => cellHtml(student, f)).join('') + totalsHtml(student.id) +
            `<td class="rs-tools">${tools.join('')}</td></tr>`;
    }

    function render() {
        const s = st.sheet;
        const { took, rest } = groups();
        const fields = FIELDS[s.formType];
        const detailed = s.formType === 'detailed';
        const cols = fields.length + (detailed ? 6 : 5);
        let n = 0;
        const section = (title, list) => (list.length
            ? (title ? `<tr class="rs-group"><td colspan="${cols}">${title}</td></tr>` : '') + list.map((x) => rowHtml(x, ++n)).join('')
            : '');
        const rows = took.length
            ? section(`Took the CBT exam (${took.length})`, took) + section(`No CBT score (${rest.length})`, rest)
            : section('', rest);

        $('rs-sheet').innerHTML = `
            <div class="rs-bar">
                <div class="rs-seg" role="group" aria-label="Form type">
                    <button type="button" data-form="simple" aria-pressed="${!detailed}">CA + Exam</button>
                    <button type="button" data-form="detailed" aria-pressed="${detailed}">CAs, Objective, Theory</button>
                </div>
                <p class="rs-status" id="rs-status"></p>
            </div>
            <div class="rs-info" id="rs-info" hidden></div>
            ${rows ? `<table class="rs-table is-${s.formType}">
                <thead><tr><th class="rs-n">#</th><th class="rs-name">Student</th>
                    ${fields.map((f) => `<th class="rs-in" data-label="${LABEL[f]}"><span>${LABEL[f]}</span><input type="text" inputmode="decimal" maxlength="5" data-max="${f}" value="${s.max[f]}" title="Highest mark for ${LABEL[f]}" aria-label="Highest mark for ${LABEL[f]}"></th>`).join('')}
                    ${detailed ? '<th class="rs-out rs-exam">Exam</th>' : ''}<th class="rs-out rs-total">Total</th><th class="rs-out rs-grade">Grade</th><th class="rs-tools"><span class="rs-sr">Actions</span></th>
                </tr></thead><tbody>${rows}</tbody></table>` : `
            <div class="rs-empty">${s.students.length ? 'Everyone has been removed from this subject.' : `No students in ${esc(s.classLevel)} yet. Add their names and they stay on this class's list for every subject.`}
                <button type="button" class="btn btn-primary" data-add>Add students</button></div>`}`;
        document.querySelectorAll('#rs-sheet input[data-key]').forEach(check);
        refreshNotes();
        renderActions();
        window.dispatchEvent(new Event('rs:render'));
    }

    /** Red box when a mark cannot be right. */
    function check(input) {
        const raw = input.value.trim();
        const v = num(raw);
        const max = st.sheet.max[input.dataset.field];
        const bad = raw !== '' && (v === null || v < 0 || v > max);
        input.classList.toggle('is-bad', bad);
        input.setAttribute('aria-invalid', String(bad));
        input.title = bad ? `Must be a number from 0 to ${max}` : '';
    }

    function refreshNotes() {
        const s = st.sheet;
        const { took, rest } = groups();
        const all = took.concat(rest);
        const entered = all.filter((x) => calc(x.id)).length;
        const gaps = all.filter((x) => calc(x.id)?.typed &&
            FIELDS[s.formType].some((f) => !cbtPart(x.id, f) && s.max[f] > 0 && num(s.entries[x.id]?.[f]) === null)).length;
        const when = s.savedInfo?.at ? new Date(String(s.savedInfo.at).replace(' ', 'T')) : null;
        const saved = when && !isNaN(when)
            ? `Saved ${esc(when.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }))}${s.savedInfo.by ? ' by ' + esc(s.savedInfo.by) : ''}`
            : 'Nothing saved yet';
        $('rs-status').innerHTML = `${s.dirty ? '<strong class="rs-unsaved">Not saved yet</strong>' : saved}. ${entered} of ${plural(all.length, 'student')} with scores`;

        const lines = [];
        const over = took.filter((x) => calc(x.id).ignored.length);
        if (over.length) {
            const names = over.slice(0, 3).map((x) => x.name).join(', ') + (over.length > 3 ? ` and ${over.length - 3} more` : '');
            lines.push(`The CBT score was used instead of the typed one for ${esc(names)}.`);
        }
        if (gaps) lines.push(`${plural(gaps, 'student has an empty box', 'students have empty boxes')}. An empty box counts as 0 on the report card.`);
        const other = FIELDS[s.formType === 'simple' ? 'detailed' : 'simple'];
        const hidden = all.filter((x) => !calc(x.id)?.typed && other.some((f) => num(s.entries[x.id]?.[f]) !== null)).length;
        if (hidden) lines.push(`${plural(hidden, 'student has', 'students have')} scores in the other form. Report cards use only the form shown here when you save.`);
        $('rs-info').hidden = !lines.length;
        $('rs-info').innerHTML = lines.length ? svg('info', 18) + `<div>${lines.map((l) => `<p>${l}</p>`).join('')}</div>` : '';
    }

    function touch(key) {
        const s = st.sheet;
        if (key) s.changed.add(key);
        s.dirty = true;
        keepDraft();
    }

    function onInput(e) {
        const s = st.sheet;
        const t = e.target;
        if (!s) return;
        if (t.dataset.key) {
            const key = t.dataset.key;
            const v = num(t.value.trim());
            const entry = { ...(s.entries[key] || {}) };
            if (v === null) delete entry[t.dataset.field];
            else entry[t.dataset.field] = round1(v);
            if (Object.keys(entry).length) s.entries[key] = entry; else delete s.entries[key];
            check(t);
            touch(key);
            refreshRow(key);
            // Not when voice writes (box not focused) or a digit was deleted.
            if (document.activeElement === t && !String(e.inputType || '').startsWith('delete')) jumpOn(t);
        } else if (t.dataset.max) {
            const v = num(t.value.trim());
            const bad = v === null || v < 0 || v > 1000;
            t.classList.toggle('is-bad', bad);
            if (!bad) s.max[t.dataset.max] = round1(v);
            document.querySelectorAll(`#rs-sheet input[data-field="${t.dataset.max}"]`).forEach(check);
            touch();
            document.querySelectorAll('#rs-sheet tr[data-row]').forEach((tr) => refreshRow(tr.dataset.row));
        } else return;
        refreshNotes();
        renderActions();
    }

    function refreshRow(key) {
        const tr = document.querySelector(`#rs-sheet tr[data-row="${CSS.escape(key)}"]`);
        if (!tr) return;
        tr.querySelectorAll('.rs-out').forEach((td) => td.remove());
        tr.querySelector('.rs-tools').insertAdjacentHTML('beforebegin', totalsHtml(key));
        const note = tr.querySelector('.rs-note');
        note.innerHTML = noteHtml(key);
        note.hidden = !note.innerHTML;
    }

    /**
     * Rapid entry, as on the exam results page: a full mark moves the cursor to
     * the next box, and from a finished student to the next one. "Full" is two
     * digits; a box marked out of 100 waits for a third while one could still
     * come. A wrong mark (red) or a decimal point keeps the cursor where it is.
     */
    function jumpOn(t) {
        const raw = t.value.trim();
        const max = st.sheet.max[t.dataset.field];
        if (!/^\d{2,}$/.test(raw) || t.classList.contains('is-bad')) return;
        if (raw.length < String(Math.floor(max)).length && Number(raw) * 10 <= max) return;

        const tr = t.closest('tr');
        const boxes = [...tr.querySelectorAll('input[data-key]')];
        const next = boxes[boxes.indexOf(t) + 1] || boxes.find((b) => b.value.trim() === '') || firstBoxAfter(tr);
        if (!next) return;
        next.focus();
        next.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }

    /** The next student with a box to type in; fully marked CBT rows have none. */
    function firstBoxAfter(tr) {
        for (let r = tr.nextElementSibling; r; r = r.nextElementSibling) {
            const box = r.querySelector('input[data-key]');
            if (box) return box;
        }
        return null;
    }

    /** Enter and the arrow keys walk down a column, like a spreadsheet. */
    function onKey(e) {
        const t = e.target;
        if (!t.dataset?.key || !['Enter', 'ArrowDown', 'ArrowUp'].includes(e.key)) return;
        e.preventDefault();
        const col = [...document.querySelectorAll(`#rs-sheet input[data-field="${t.dataset.field}"]`)];
        const next = col[col.indexOf(t) + (e.key === 'ArrowUp' ? -1 : 1)];
        if (next) next.focus();
    }

    function setForm(form) {
        const s = st.sheet;
        if (!s || form === s.formType) return;
        if (form === 'simple') {
            // Carry the detailed marks over as totals, for children with none here.
            const add = (a, b) => (num(a) === null && num(b) === null ? null : round1((num(a) || 0) + (num(b) || 0)));
            let carried = false;
            Object.keys(s.entries).forEach((k) => {
                const e = s.entries[k];
                if (num(e.ca) !== null || num(e.exam) !== null) return;
                const ca = add(e.ca1, e.ca2), exam = isCbt(k) ? null : add(e.obj, e.theory);
                if (ca === null && exam === null) return;
                s.entries[k] = { ...e, ...(ca !== null && { ca }), ...(exam !== null && { exam }) };
                s.changed.add(k);
                carried = true;
            });
            if (carried) {
                s.max.ca = round1(s.max.ca1 + s.max.ca2);
                s.max.exam = round1(s.max.obj + s.max.theory);
            }
        }
        s.formType = form;
        touch();
        render();
    }

    function setRemoved(key, on) {
        const s = st.sheet;
        if (on) s.removed[key] = true; else delete s.removed[key];
        s.removedChanged.add(key);
        touch();
        render();
    }

    /** What would be sent to the server right now. */
    function pending(s) {
        const changes = {}, removed = {};
        s.changed.forEach((k) => { changes[k] = s.entries[k] || null; });
        s.removedChanged.forEach((k) => { removed[k] = !!s.removed[k]; });
        return { formType: s.formType, max: { ...s.max }, changes, removed };
    }

    async function save() {
        const s = st.sheet;
        if (!s || st.saving) return;
        const bad = document.querySelector('#rs-sheet .is-bad');
        if (bad) {
            bad.focus();
            say(bad.dataset.max ? "Check the highest mark shown in red." : bad.title, 'warning');
            return;
        }
        st.saving = true;
        renderActions();
        const body = pending(s);
        const sent = JSON.stringify(body);
        let codeRefused = false;
        try {
            const { sheet } = await ds.scoreAction('save', {
                classLevel: s.classLevel, code: st.codes[s.classLevel] || '', subject: s.subject, term: s.term, session: s.session, ...body
            });
            ds.invalidateReportCardSnapshot?.();
            s.savedInfo = { by: sheet.updated_by_name, at: sheet.updated };
            // Anything typed while the save was on its way stays unsaved.
            if (JSON.stringify(pending(s)) === sent) {
                s.changed.clear();
                s.removedChanged.clear();
                s.dirty = false;
                // Take in marks another teacher saved on this sheet meanwhile.
                const same = (a, b) => Object.keys({ ...a, ...b }).every((k) => JSON.stringify(Object.entries(a[k] || {}).sort()) === JSON.stringify(Object.entries(b[k] || {}).sort()) && !!a[k] === !!b[k]);
                const redraw = !same(s.entries, sheet.entries) || !same(s.removed, sheet.removed);
                s.entries = sheet.entries;
                s.removed = sheet.removed;
                if (redraw && st.sheet === s) render();
            }
            if (st.sheet === s) keepDraft();
            else localStorage.removeItem(draftKey(s));
            const over = s.students.filter((x) => s.cbt[x.id] && ds.combineScores(s.cbt[x.id], s.entries[x.id], s).ignored.length).length;
            say(over ? `Scores saved. The CBT score was used for ${plural(over, 'student')} instead of the typed one.` : 'Scores saved.', 'success');
        } catch (error) {
            console.error('[RecordScores] save failed:', error);
            codeRefused = error?.status === 403 && !st.isAdmin;
            await Utils.showAlert('Scores not saved', esc(errorText(error, 'The scores could not be saved.')) + '<br><br>What you typed is kept on this device.');
        } finally {
            st.saving = false;
            if (st.sheet === s) refreshNotes();
            renderActions();
        }
        if (codeRefused) askCodeAgain(s.classLevel);
    }

    async function askCodeAgain(cls) {
        delete st.codes[cls];
        storeCodes();
        const code = await Utils.showPrompt('Class code changed', `Type the current code for ${esc(cls)}.`, { placeholder: 'Class code', uppercase: false });
        if (!code) return;
        try {
            const classes = await unlock(code.replace(/\s+/g, ''));
            if (classes.includes(cls)) say('Code accepted. You can save now.', 'success');
            else say(`That code is for ${classes.join(', ')}, not ${cls}.`, 'warning');
        } catch (error) { say(errorText(error, 'Could not check the code.'), 'error'); }
    }

    // --------------------------------------------------------------- dialogs

    function openDialog(title, html) {
        $('rs-dialog-title').textContent = title;
        $('rs-dialog-body').innerHTML = html;
        $('rs-dialog').hidden = false;
        $('rs-dialog-body').querySelector('input, textarea, button')?.focus();
        return $('rs-dialog-body');
    }
    function closeDialog() { $('rs-dialog').hidden = true; }
    const dialogError = (text) => { const box = $('rs-dialog-error'); if (box) box.textContent = text; };

    /** Run name-list changes in order, then reload the class list (typed marks are kept). */
    async function rosterChange(button, steps, done) {
        const text = button.textContent;
        button.disabled = true;
        button.textContent = 'Please wait…';
        try {
            let res = null;
            for (const [action, body] of steps) {
                res = await ds.scoreAction(action, { code: st.codes[st.sheet.classLevel] || '', ...body });
            }
            closeDialog();
            ds.invalidateReportCardSnapshot?.();
            if (steps.some(([a]) => a === 'roster_link')) await ds.getUsers({ role: 'student', forceRefresh: true }).catch(() => { });
            await openSheet({ quiet: true });
            say(typeof done === 'function' ? done(res) : done, 'success');
        } catch (error) {
            dialogError(errorText(error, 'That did not work. Try again.'));
            button.disabled = false;
            button.textContent = text;
        }
    }

    function addDialog() {
        const cls = st.sheet.classLevel;
        const body = openDialog('Add students', `
            <p>Type or paste the names for ${esc(cls)}, one on each line. They stay on this class's list for every subject.</p>
            ${levelOf(cls) === 'early' ? '' : '<p>Only add students who have no account. Those with an account in this class are already on the list.</p>'}
            <textarea id="rs-names" rows="8" aria-label="Names" placeholder="Ada Obi&#10;Bola Adeyemi"></textarea>
            <p class="rs-error" id="rs-dialog-error" role="alert"></p>
            <div class="rs-dialog-actions"><button type="button" class="btn btn-primary" id="rs-names-ok">Add to class list</button></div>`);
        $('rs-names').focus();
        body.querySelector('#rs-names-ok').onclick = (e) => {
            // "1. Ada Obi" pasted from a register should not keep its number.
            const names = $('rs-names').value.split(/\n/).map((n) => n.replace(/^\s*\d+\s*[.)-]?\s*/, '').trim()).filter(Boolean);
            if (!names.length) { dialogError('Type at least one name.'); return; }
            rosterChange(e.currentTarget, [['roster_add', { classLevel: cls, names }]], (r) =>
                `${plural(r.added.length, 'student')} added.` + (r.skipped.length ? ` ${r.skipped.length} already on the list.` : ''));
        };
    }

    function removedDialog() {
        const s = st.sheet;
        const list = s.students.filter((x) => s.removed[x.id] && !isCbt(x.id));
        const body = openDialog('Not offering this subject', list.length
            ? `<p>These students are left out of ${esc(s.subject)}. Put back anyone who takes it.</p>
               <ul class="rs-list">${list.map((x) => `<li><span>${esc(x.name)}</span><button type="button" class="ghost-cta" data-back="${esc(x.id)}">Put back</button></li>`).join('')}</ul>`
            : '<p>Nobody has been removed from this subject.</p>');
        body.onclick = (e) => {
            const b = e.target.closest('[data-back]');
            if (!b) return;
            setRemoved(b.dataset.back, false);
            if (list.length > 1) removedDialog(); else closeDialog();
        };
    }

    async function editDialog(rosterId) {
        const s = st.sheet;
        const child = s.students.find((x) => x.rosterId === rosterId);
        if (!child) return;
        const linked = !child.noAccount;
        const mayDelete = st.isAdmin || child.createdBy === st.user.id;
        let accounts = [];
        if (st.isAdmin && !linked) {
            try {
                const users = await ds.getUsers({ role: 'student', forceRefresh: true });
                const used = new Set(s.students.filter((x) => x.rosterId).map((x) => x.id));
                accounts = users.filter((u) => (u.class_level === s.classLevel || !u.class_level) && !used.has(u.user || u.id))
                    .sort((a, b) => (a.full_name || '').localeCompare(b.full_name || ''));
            } catch (_) { /* the section says none were found */ }
        }
        const cls = esc(s.classLevel);
        const login = linked
            ? '<p>Linked. The parent signs in to that account to see this child\'s results.</p><button type="button" class="ghost-cta" id="rs-unlink">Remove the link</button>'
            : accounts.length
                ? `<select id="rs-edit-user" aria-label="Account"><option value="">No login yet</option>${accounts.map((u) => `<option value="${esc(u.user || u.id)}">${esc(u.full_name || u.username)}${u.username ? ` (${esc(u.username)})` : ''}</option>`).join('')}</select><p>The account you choose will show this child's results, so check it belongs to the right family.</p>`
                : `<p>No free account in ${cls}. Ask the parent to register as a student with your school's registration code and choose ${cls}. The account will then show here.</p>`;
        const body = openDialog('Edit student', `
            <label class="rs-field"><span>Name</span><input type="text" id="rs-edit-name" maxlength="120" value="${esc(child.name)}"></label>
            ${st.isAdmin && !linked ? `<label class="rs-field"><span>Class</span><select id="rs-edit-class">${classList().map((c) => `<option value="${esc(c.value)}"${c.value === s.classLevel ? ' selected' : ''}>${esc(c.text)}</option>`).join('')}</select></label>` : ''}
            ${st.isAdmin ? `<div class="rs-field"><span>Parent login</span>${login}</div>` : ''}
            <p class="rs-error" id="rs-dialog-error" role="alert"></p>
            <div class="rs-dialog-actions">${mayDelete ? '<button type="button" class="ghost-cta rs-danger" id="rs-edit-delete">Delete name</button>' : ''}
                <button type="button" class="btn btn-primary" id="rs-edit-ok">Save</button></div>`);

        // Linking moves saved marks to the account, so unsaved ones go in first.
        const unsaved = () => { if (s.dirty) dialogError('Save the scores on this page first.'); return s.dirty; };

        body.querySelector('#rs-edit-ok').onclick = (e) => {
            const name = $('rs-edit-name').value.trim();
            const to = $('rs-edit-class')?.value || s.classLevel;
            const userId = $('rs-edit-user')?.value || '';
            const moving = to !== s.classLevel;
            if (userId && moving) { dialogError('Change the class or choose a login, one at a time.'); return; }
            if ((userId || moving) && unsaved()) return;
            const steps = [];
            if (name !== child.name) steps.push(['roster_rename', { id: rosterId, name }]);
            if (userId) steps.push(['roster_link', { id: rosterId, userId }]);
            if (moving) steps.push(['roster_move', { id: rosterId, classLevel: to }]);
            if (!steps.length) { closeDialog(); return; }
            rosterChange(e.currentTarget, steps, moving ? `Moved to ${to}.` : 'Student updated.');
        };
        const un = body.querySelector('#rs-unlink');
        if (un) un.onclick = () => { if (!unsaved()) rosterChange(un, [['roster_link', { id: rosterId, userId: '' }]], 'Link removed.'); };
        const del = body.querySelector('#rs-edit-delete');
        if (del) del.onclick = () => {
            // A second tap confirms: the scores typed for this name go with it.
            if (!del.dataset.sure) {
                del.dataset.sure = '1';
                del.textContent = linked ? 'Tap again to delete the name' : 'Tap again: name and scores go';
                return;
            }
            rosterChange(del, [['roster_delete', { id: rosterId }]], 'Name deleted.');
        };
    }

    // ------------------------------------------------------------ action bar

    function renderActions() {
        const s = st.sheet;
        const item = (id, icon, label, opts = {}) => `<button type="button" class="bottom-nav-item${opts.primary ? ' nav-action-primary' : ''}" data-act="${id}"${opts.disabled ? ' disabled' : ''}>${svg(icon, 22)}<span>${label}</span></button>`;
        const gone = s ? s.students.filter((x) => s.removed[x.id] && !isCbt(x.id)).length : 0;
        const html = item('back', 'back', 'Back') + (s
            ? item('add', 'add', 'Add Students') + item('removed', 'removed', `Removed${gone ? ` (${gone})` : ''}`) +
              (st.voice ? item('voice', 'mic', 'Speak Scores') : '') +
              item('save', 'save', st.saving ? 'Saving…' : 'Save Scores', { primary: true, disabled: st.saving || !s.dirty })
            : '');
        if (renderActions.last !== html) { $('rs-actions').innerHTML = html; renderActions.last = html; }
    }

    async function showMain(selectedClass) {
        $('rs-gate').hidden = true;
        $('rs-main').hidden = false;
        fillClasses(selectedClass);
        await fillSubjects('');
        openSheet();
    }

    function bind() {
        $('rs-class').addEventListener('change', onClassChange);
        $('rs-subject').addEventListener('change', onSubjectChange);
        ['rs-term', 'rs-session'].forEach((id) => $(id).addEventListener('change', async () => {
            const keep = $('rs-subject').value;
            await fillSubjects(keep.startsWith('__') ? '' : keep);
            openSheet();
        }));
        const sheet = $('rs-sheet');
        sheet.addEventListener('input', onInput);
        sheet.addEventListener('keydown', onKey);
        sheet.addEventListener('focusin', (e) => { if (e.target.matches('input')) e.target.select(); });
        sheet.addEventListener('click', (e) => {
            const b = e.target.closest('button');
            if (!b) return;
            if (b.dataset.form) setForm(b.dataset.form);
            else if (b.dataset.remove) {
                const name = st.sheet.students.find((x) => x.id === b.dataset.remove)?.name || 'Student';
                setRemoved(b.dataset.remove, true);
                say(`${name} removed from this subject. Tap Removed to put them back.`);
            } else if (b.dataset.edit) editDialog(b.dataset.edit);
            else if ('add' in b.dataset) addDialog();
        });
        $('rs-actions').addEventListener('click', (e) => {
            const act = e.target.closest('[data-act]')?.dataset.act;
            if (act === 'back') Utils.goBack();
            if (act === 'add') addDialog();
            if (act === 'removed') removedDialog();
            if (act === 'voice') st.voice();
            if (act === 'save') save();
        });
        $('rs-dialog').addEventListener('click', (e) => { if (e.target.id === 'rs-dialog' || e.target.closest('#rs-dialog-close')) closeDialog(); });
        document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('rs-dialog').hidden) closeDialog(); });
        bindGate();
    }

    async function init() {
        st.user = ds.getCurrentUser();
        if (!st.user || !['teacher', 'admin', 'super_admin'].includes(st.user.role)) {
            window.location.replace(Utils.getDashboardUrl(st.user));
            return;
        }
        st.isAdmin = st.user.role !== 'teacher';
        const name = st.user.name || st.user.username || 'User';
        $('user-name').textContent = name;
        $('sidebar-avatar').textContent = name.charAt(0).toUpperCase();
        $('rs-role').textContent = st.isAdmin ? 'Administrator' : 'Teacher';

        st.academic = window.academicEntities.withEarlyClasses(ds.getAcademicCatalog());
        tidyDrafts();
        loadCodes();
        bind();
        renderActions();
        // The school's own term dates and marks, when they can be reached. Both
        // have sensible defaults, so a failure here never blocks the page. The
        // student list is refreshed once per visit so new accounts show up.
        await Promise.allSettled([
            ds.loadTermCalendar?.(), ds.loadReportCardTemplate?.(),
            ds.getUsers({ role: 'student', forceRefresh: true })
        ]);
        fillSessions();
        $('rs-term').value = Utils.getCurrentTerm();

        if (st.isAdmin || Object.keys(st.codes).length) showMain();
        else {
            $('rs-gate').hidden = false;
            $('rs-code').focus();
        }
    }

    // What recordScoresVoice.js works with: the rows on screen, in order.
    const voiceApi = {
        LABEL,
        enable(toggle) { st.voice = toggle; document.body.classList.add('rs-voice'); renderActions(); },
        rows() {
            if (!st.sheet) return [];
            const { took, rest } = groups();
            return took.concat(rest).map((x) => ({ id: x.id, name: x.name, fields: FIELDS[st.sheet.formType].filter((f) => !cbtPart(x.id, f)) }));
        },
        detailed: () => st.sheet?.formType === 'detailed',
        max: (field) => st.sheet.max[field],
        box: (id, field) => document.querySelector(`#rs-sheet input[data-key="${CSS.escape(id)}"][data-field="${field}"]`),
        rowEl: (id) => document.querySelector(`#rs-sheet tr[data-row="${CSS.escape(id)}"]`),
        get: (id, field) => num(st.sheet.entries[id]?.[field]),
        set(id, field, value) {
            const box = voiceApi.box(id, field);
            if (!box) return;
            box.value = value ?? '';
            box.dispatchEvent(new Event('input', { bubbles: true }));
        },
        save
    };

    window.recordScores = { init, voice: voiceApi };
})();
