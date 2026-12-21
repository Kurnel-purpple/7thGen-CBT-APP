/**
 * "Back up data": one school's records as a zip of spreadsheets that open
 * without the app. Used on the Master Admin page (any school) and in a school
 * admin's Settings (their own school; the server decides which).
 *
 * Who may do this, the password and which tables can be read are enforced in
 * pocketbase_setup/pb_hooks/school_backup.pb.js; this file is only the screen
 * and the spreadsheet builder. Pages are read one at a time with a short pause,
 * so students in an exam are not slowed down.
 */
(function (global) {
    'use strict';

    const PAUSE_MS = 150;
    const MAX_ROWS = 1000000;      // Excel stops at 1,048,576 rows a sheet
    const MAX_CELL = 32767;        // and at this many characters a cell
    const NO_ANSWER = '(no answer)';

    const TABLES = [
        ['users', 'accounts'], ['profiles', 'accounts'], ['class_roster', 'class lists'],
        ['student_records', 'student records'], ['student_term_history', 'student records'],
        ['exams', 'exams'], ['results', 'results'], ['result_rejections', 'results'],
        ['score_sheets', 'recorded scores'], ['report_cards', 'report cards'],
        ['attendance', 'attendance'], ['fee_payments', 'fees'],
        ['homework_assignments', 'homework'], ['homework_submissions', 'homework'],
        ['admission_sessions', 'admissions'], ['admission_candidates', 'admissions'],
        ['feed_posts', 'feed posts'], ['app_settings', 'school settings']
    ];

    const $ = (id) => document.getElementById(id);
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const plural = (n, one, many) => `${Number(n).toLocaleString('en-GB')} ${n === 1 ? one : (many || one + 's')}`;
    const isNum = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
    const num = (v) => (isNum(v) ? Math.round(Number(v) * 100) / 100 : '');
    const pad = (n) => String(n).padStart(2, '0');

    function when(value, dateOnly) {
        if (!value) return '';
        const d = new Date(String(value).replace(' ', 'T'));
        if (isNaN(d.getTime())) return String(value);
        const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        return dateOnly ? day : `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }

    /** Plain dates (birthdays, due days) must not move with the time zone. */
    const day = (value) => String(value || '').slice(0, 10);

    function plain(html) {
        const text = String(html || '');
        if (!/<\w/.test(text)) return text;
        const doc = new DOMParser().parseFromString(text.replace(/<(\/p|\/div|\/li|br)[^>]*>/gi, '$&\n'), 'text/html');
        return doc.body.textContent.trim();
    }

    function fileName(text, fallback) {
        // eslint-disable-next-line no-control-regex
        const clean = String(text || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').replace(/\s+/g, ' ').trim()
            .slice(0, 80).replace(/[. ]+$/, '');
        return clean || fallback || 'Untitled';
    }

    function termOf(title, date) {
        const text = String(title || '').toLowerCase();
        const exact = global.Utils.normalizeTerm(title);
        if (exact) return exact;
        if (/\b(1st|first|one)\s*term\b|\bterm\s*(1|one)\b/.test(text)) return '1st Term';
        if (/\b(2nd|second|two)\s*term\b|\bterm\s*(2|two)\b/.test(text)) return '2nd Term';
        if (/\b(3rd|third|three)\s*term\b|\bterm\s*(3|three)\b/.test(text)) return '3rd Term';
        const d = new Date(String(date || '').replace(' ', 'T'));
        return isNaN(d.getTime()) ? '' : global.Utils.termForMonth(d.getMonth() + 1);
    }

    const CLASS_ORDER = ['CRECHE', 'PRENURSERY', 'PRE', 'NURSERY', 'KG', 'GRADE', 'PRIMARY', 'BASIC', 'JSS', 'JS', 'SSS', 'SS'];
    function classRank(name) {
        const m = /^([A-Z]*)(\d*)/.exec(String(name || '').toUpperCase().replace(/[\s-]+/g, ''));
        const at = CLASS_ORDER.indexOf(m[1]);
        return (at === -1 ? 50 : at) * 100 + (Number(m[2]) || 0);
    }
    const byClass = (a, b) => classRank(a) - classRank(b) || String(a).localeCompare(String(b), undefined, { numeric: true });

    // ------------------------------------------------------------------
    // Spreadsheet writer. Every text cell is written as text, never as a
    // formula, so a student's answer starting with "=" stays an answer.
    // ------------------------------------------------------------------
    // eslint-disable-next-line no-control-regex
    const BAD_XML = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(^|[^\ud800-\udbff])[\udc00-\udfff]/g;
    const xml = (text) => String(text).replace(BAD_XML, '$1')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    function colName(i) {
        let s = '';
        for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
        return s;
    }

    /** Gathers zip output. Moves it into Blobs as it goes, so a big backup is not held twice. */
    class ZipFile {
        constructor() {
            this.blobs = [];
            this.chunks = [];
            this.size = 0;
            this.names = new Set();
            this.done = new Promise((resolve, reject) => {
                this.zip = new global.fflate.Zip((error, data, final) => {
                    if (error) { reject(error); return; }
                    this.chunks.push(data);
                    this.size += data.length;
                    if (this.size > 16 * 1024 * 1024 || final) {
                        this.blobs.push(new Blob(this.chunks));
                        this.chunks = [];
                        this.size = 0;
                    }
                    if (final) resolve(new Blob(this.blobs, { type: 'application/zip' }));
                });
            });
        }

        open(name, squeeze) {
            const file = squeeze ? new global.fflate.ZipDeflate(name, { level: 6 }) : new global.fflate.ZipPassThrough(name);
            file.mtime = new Date();
            this.zip.add(file);
            return file;
        }

        add(name, bytes) { this.open(name, false).push(bytes, true); }

        /** A path nothing else in this zip uses, whatever the letter case. */
        unique(path) {
            const dot = path.lastIndexOf('.');
            const cut = dot > path.lastIndexOf('/') ? dot : path.length;
            let name = path;
            for (let i = 2; this.names.has(name.toLowerCase()); i++) name = `${path.slice(0, cut)} (${i})${path.slice(cut)}`;
            this.names.add(name.toLowerCase());
            return name;
        }

        finish() { this.zip.end(); return this.done; }
    }

    class Workbook {
        constructor(job) {
            this.job = job;
            this.zip = new ZipFile();
            this.sheets = [];
        }

        text(name, content) {
            this.zip.open(name, true).push(global.fflate.strToU8(content), true);
        }

        sheetName(wanted) {
            const base = String(wanted || 'Sheet').replace(/[\\/?*[\]:]/g, '-').replace(/^'+|'+$/g, '').slice(0, 31) || 'Sheet';
            let name = base;
            for (let i = 2; this.sheets.some((s) => s.toLowerCase() === name.toLowerCase()); i++) {
                name = `${base.slice(0, 31 - String(i).length - 1)} ${i}`;
            }
            return name;
        }

        /** columns: [title, width]; rows: an array, or a generator of arrays. */
        async sheet(name, columns, rows, plainSheet) {
            const iterator = rows[Symbol.iterator]();
            let next = iterator.next();
            do {
                const title = this.sheetName(name);
                this.sheets.push(title);
                const file = this.zip.open(`xl/worksheets/sheet${this.sheets.length}.xml`, true);
                const last = colName(columns.length - 1);
                let buffer = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
                    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
                    `<sheetViews><sheetView workbookViewId="0"${this.sheets.length === 1 ? ' tabSelected="1"' : ''}>` +
                    (plainSheet ? '' : '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>') +
                    '</sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/><cols>' +
                    columns.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c[1]}" customWidth="1"/>`).join('') +
                    '</cols><sheetData>' + this.row(1, columns.map((c) => c[0]), columns, 1);
                let n = 1;
                while (!next.done && n < MAX_ROWS) {
                    n += 1;
                    buffer += this.row(n, next.value, columns);
                    if (buffer.length > 262144) {
                        file.push(global.fflate.strToU8(buffer), false);
                        buffer = '';
                        await this.job.breathe();
                    }
                    next = iterator.next();
                }
                buffer += '</sheetData>' + (plainSheet ? '' : `<autoFilter ref="A1:${last}${n}"/>`) + '</worksheet>';
                file.push(global.fflate.strToU8(buffer), true);
                this.filters = this.filters || [];
                this.filters.push(plainSheet ? '' : `$A$1:$${last}$${n}`);
            } while (!next.done);
        }

        row(n, values, columns, style) {
            let out = `<row r="${n}">`;
            for (let i = 0; i < values.length; i++) {
                const v = values[i];
                if (v === null || v === undefined || v === '') continue;
                const ref = colName(i) + n;
                if (typeof v === 'number' && Number.isFinite(v)) {
                    out += `<c r="${ref}"${style ? ` s="${style}"` : ''}><v>${v}</v></c>`;
                    continue;
                }
                let text = String(v);
                if (text.length > MAX_CELL) {
                    this.job.problem(`"${columns[i][0]}" was longer than a spreadsheet cell allows and was cut short: ${text.slice(0, 60)}...`);
                    text = `${text.slice(0, MAX_CELL - 20)} ... (cut short)`;
                }
                const s = style || (text.length > 40 || text.indexOf('\n') !== -1 ? 2 : 3);
                out += `<c r="${ref}" s="${s}" t="inlineStr"><is><t xml:space="preserve">${xml(text)}</t></is></c>`;
            }
            return `${out}</row>`;
        }

        async finish() {
            const ns = 'http://schemas.openxmlformats.org/';
            const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
            this.text('[Content_Types].xml', `${head}<Types xmlns="${ns}package/2006/content-types">` +
                '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
                '<Default Extension="xml" ContentType="application/xml"/>' +
                '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
                '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
                this.sheets.map((s, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') +
                '</Types>');
            this.text('_rels/.rels', `${head}<Relationships xmlns="${ns}package/2006/relationships"><Relationship Id="rId1" Type="${ns}officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
            this.text('xl/_rels/workbook.xml.rels', `${head}<Relationships xmlns="${ns}package/2006/relationships">` +
                this.sheets.map((s, i) => `<Relationship Id="rId${i + 1}" Type="${ns}officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
                `<Relationship Id="rId${this.sheets.length + 1}" Type="${ns}officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`);
            const names = this.filters.map((range, i) => (range
                ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">'${xml(this.sheets[i].replace(/'/g, "''"))}'!${range}</definedName>` : '')).join('');
            this.text('xl/workbook.xml', `${head}<workbook xmlns="${ns}spreadsheetml/2006/main" xmlns:r="${ns}officeDocument/2006/relationships"><sheets>` +
                this.sheets.map((s, i) => `<sheet name="${xml(s)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') +
                `</sheets>${names ? `<definedNames>${names}</definedNames>` : ''}</workbook>`);
            // Styles: 1 heading, 2 wrapped text, 3 text
            this.text('xl/styles.xml', `${head}<styleSheet xmlns="${ns}spreadsheetml/2006/main">` +
                '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font></fonts>' +
                '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1A73E8"/><bgColor indexed="64"/></patternFill></fill></fills>' +
                '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
                '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
                '<cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top"/></xf>' +
                '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>' +
                '<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>' +
                '<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top"/></xf></cellXfs>' +
                '</styleSheet>');
            return new Uint8Array(await (await this.zip.finish()).arrayBuffer());
        }
    }

    // ------------------------------------------------------------------
    // Turning stored answers into words
    // ------------------------------------------------------------------
    const optionText = (q, id) => {
        const list = q.options || [];
        const at = list.findIndex((o) => o && o.id === id);
        if (at === -1) return `(a choice no longer in the exam: ${id})`;
        const letter = String.fromCharCode(65 + at);
        const text = String(list[at].text || '').trim();
        return q.type === 'true_false' ? text : `${letter}. ${text || '(picture)'}`;
    };

    /** -> { chose, correct, verdict, earned, possible }. Marks exactly as the app does. */
    function readAnswer(q, answer, theoryScores) {
        const possible = parseFloat(q.points) || 0.5;
        const blank = answer === undefined || answer === null || answer === '' ||
            (typeof answer === 'object' && !Object.values(answer).some((v) => v !== null && v !== ''));
        const out = { chose: NO_ANSWER, correct: '', verdict: blank ? 'Not answered' : 'Wrong', earned: 0, possible };

        if (q.type === 'theory') {
            const mark = (theoryScores || {})[q.id];
            out.correct = '(marked by a teacher)';
            out.verdict = isNum(mark) ? 'Marked' : (blank ? 'Not answered' : 'Not marked on its own');
            out.earned = isNum(mark) ? Number(mark) : '';
            if (!blank) out.chose = plain(answer);
        } else if (q.type === 'fill_blank') {
            out.correct = String(q.correctAnswer || '');
            if (!blank) {
                out.chose = String(answer);
                if (out.correct && out.chose.trim().toLowerCase() === out.correct.trim().toLowerCase()) out.earned = possible;
            }
        } else if (q.type === 'match') {
            const pairs = q.pairs || [];
            out.correct = pairs.map((p) => `${p.left} = ${p.right}`).join('\n');
            if (!blank) {
                out.chose = pairs.map((p, i) => `${p.left} = ${answer[i] || NO_ANSWER}`).join('\n');
                if (pairs.every((p, i) => answer[i] === p.right)) out.earned = possible;
            }
        } else if (q.type === 'image_multi') {
            const subs = q.subQuestions || [];
            out.correct = subs.map((s) => `${s.number}: ${s.correctAnswer || ''}`).join('\n');
            if (!blank) {
                out.chose = subs.map((s) => `${s.number}: ${answer[s.id] || NO_ANSWER}`).join('\n');
                out.earned = subs.length ? (subs.filter((s) => answer[s.id] === s.correctAnswer).length * possible) / subs.length : 0;
            }
        } else {
            const right = (q.options || []).find((o) => o && o.isCorrect);
            out.correct = right ? optionText(q, right.id) : '';
            if (!blank) {
                out.chose = optionText(q, answer);
                if (right && right.id === answer) out.earned = possible;
            }
        }
        if (q.type !== 'theory' && !blank) {
            out.verdict = out.earned >= possible - 1e-9 ? 'Correct' : out.earned > 0 ? 'Partly correct' : 'Wrong';
        }
        out.earned = num(out.earned);
        return out;
    }

    const TYPE_NAMES = {
        mcq: 'Multiple choice', image_mcq: 'Picture multiple choice', true_false: 'True or false',
        fill_blank: 'Fill in the blank', match: 'Matching', image_multi: 'Picture comprehension', theory: 'Theory'
    };

    const STATUS_NAMES = { completed: 'Submitted', 'in-progress': 'Not finished' };

    // ------------------------------------------------------------------
    // One backup run
    // ------------------------------------------------------------------
    class Job {
        constructor(opts) {
            Object.assign(this, opts); // school, name, counts, ticket, pictures, onProgress
            this.cancelled = false;
            this.problems = [];
            this.data = {};
            this.lastBreath = Date.now();
            this.pictureCount = 0;
        }

        problem(text) { if (this.problems.length < 5000) this.problems.push(text); }

        check() { if (this.cancelled) throw new Error('cancelled'); }

        /** Lets the page repaint (and Cancel work) during long stretches of work. */
        async breathe() {
            this.check();
            if (Date.now() - this.lastBreath < 40) return;
            await wait(0);
            this.lastBreath = Date.now();
        }

        async retry(work) {
            for (let attempt = 0; ; attempt++) {
                this.check();
                try {
                    return await work();
                } catch (error) {
                    const status = error?.status || 0;
                    if (attempt >= 5 || (status >= 400 && status < 500 && status !== 429)) throw error;
                    await wait(1000 * 2 ** attempt);
                }
            }
        }

        async run() {
            this.zip = new ZipFile();
            const total = Object.values(this.counts).reduce((a, b) => a + b, 0) || 1;
            const share = this.pictures ? 60 : 80;
            let read = 0;

            for (const [table, label] of TABLES) {
                const rows = [];
                let after = '';
                do {
                    this.onProgress((read / total) * share, `Reading ${label}`);
                    const page = await this.retry(() => send({
                        action: 'rows', ticket: this.ticket, table, after, pictures: this.pictures
                    }, 120000));
                    for (const row of page.items) {
                        if (table === 'exams') this.prepareExam(row);
                        rows.push(row);
                    }
                    read += page.items.length;
                    after = page.next;
                    await wait(PAUSE_MS);
                } while (after);
                // More is fine (someone saved something meanwhile); fewer is not.
                const expected = this.counts[table] || 0;
                if (rows.length < expected) {
                    this.problem(`${expected - rows.length} of ${expected} rows of ${label} were not returned. Run the backup again.`);
                }
                this.data[table] = rows;
            }

            this.index();
            if (this.pictures) await this.readFiles(share);
            await this.write();
            this.onProgress(98, 'Finishing the file');
            return this.zip.finish();
        }

        // -------------------------------------------------- exam pictures

        prepareExam(exam) {
            let questions = [];
            try { questions = JSON.parse(exam.questions || '[]') || []; } catch (e) {
                this.problem(`The questions of "${exam.title}" (${exam.subject}) could not be read.`);
            }
            exam.questions = Array.isArray(questions) ? questions : [];
            const folder = fileName([exam.target_class, exam.subject, exam.title].filter(Boolean).join(' '), 'Exam');
            exam.questions.forEach((q, i) => {
                const found = [];
                const look = (value) => {
                    if (typeof value === 'string') {
                        if (value.startsWith('data:')) found.push(value);
                    } else if (value && typeof value === 'object') {
                        Object.keys(value).forEach((key) => { if (key !== 'canvasJSON') look(value[key]); });
                    }
                };
                look(q);
                delete q.canvasJSON;
                delete q.canvasImage;
                delete q.image;
                delete q.mediaAttachments;
                const unique = [...new Set(found.filter((v) => v.length > 5))];
                this.pictureCount += unique.length;
                q._pictures = !this.pictures ? (found.length ? ['(has a picture)'] : []) : unique.map((dataUrl, k) => {
                    const path = this.zip.unique(`Pictures/Questions/${folder}/Question ${i + 1}${k ? ` - ${k + 1}` : ''}.${(/^data:image\/(\w+)/.exec(dataUrl) || [, 'png'])[1].replace('jpeg', 'jpg')}`);
                    try {
                        const comma = dataUrl.indexOf(',');
                        const raw = /;base64/i.test(dataUrl.slice(0, comma))
                            ? atob(dataUrl.slice(comma + 1)) : decodeURIComponent(dataUrl.slice(comma + 1));
                        const bytes = new Uint8Array(raw.length);
                        for (let b = 0; b < raw.length; b++) bytes[b] = raw.charCodeAt(b);
                        this.zip.add(path, bytes);
                        return path;
                    } catch (e) {
                        this.problem(`A picture in question ${i + 1} of "${exam.title}" (${exam.subject}) is damaged.`);
                        return '(damaged picture)';
                    }
                });
            });
        }

        // -------------------------------------------------- uploaded files

        async readFiles(from) {
            const d = this.data;
            const jobs = [];
            const want = (row, field, folder, name) => {
                const files = [].concat(row[field] || []).filter(Boolean);
                row[`_${field}`] = files.map((file, i) => {
                    const ext = file.indexOf('.') === -1 ? '' : file.slice(file.lastIndexOf('.'));
                    const path = this.zip.unique(`Pictures/${folder}/${fileName(name)}${files.length > 1 ? ` ${i + 1}` : ''}${ext}`);
                    jobs.push({ row, field, file, path });
                    return path;
                });
            };
            d.users.forEach((u) => want(u, 'avatar', 'Account photos', this.person(u.id)));
            d.student_records.forEach((r) => {
                const name = [r.surname, r.first_name, r.other_names].filter(Boolean).join(' ') || this.person(r.user);
                want(r, 'photo', 'Student photos', name);
                want(r, 'documents', 'Student documents', name);
            });
            d.fee_payments.forEach((f) => want(f, 'receipts', 'Fee receipts', `${f.student_name || this.person(f.student)} ${day(f.created)}`));
            d.feed_posts.forEach((p) => want(p, 'images', 'Feed', `${day(p.created)} ${p.title || p.author_name || 'Post'}`));
            d.app_settings.forEach((s) => want(s, 'logo', 'School', 'Logo'));

            let token = '';
            let tokenAt = 0;
            for (let i = 0; i < jobs.length; i++) {
                const { row, field, file, path } = jobs[i];
                this.onProgress(from + (i / jobs.length) * 20, `Reading uploaded file ${i + 1} of ${jobs.length}`);
                try {
                    const bytes = await this.retry(async () => {
                        // File keys last about two minutes.
                        if (Date.now() - tokenAt > 60000) {
                            token = await global.dataService.pb.files.getToken({ requestKey: null });
                            tokenAt = Date.now();
                        }
                        const res = await fetch(global.dataService.pb.files.getUrl(row, file, { token }));
                        if (!res.ok) throw Object.assign(new Error('file'), { status: res.status });
                        return new Uint8Array(await res.arrayBuffer());
                    });
                    this.zip.add(path, bytes);
                    this.pictureCount += 1;
                } catch (error) {
                    this.check();
                    const list = row[`_${field}`];
                    list[list.indexOf(path)] = '(could not be downloaded)';
                    this.problem(`This file could not be downloaded: ${path}`);
                }
                await wait(PAUSE_MS);
            }
        }

        /** What a sheet shows for uploaded files, with or without pictures. */
        files(row, field) {
            if (row[`_${field}`]) return row[`_${field}`].join('\n');
            const n = [].concat(row[field] || []).filter(Boolean).length;
            return n ? `(${plural(n, 'file')} not included)` : '';
        }

        // -------------------------------------------------- looking things up

        index() {
            const d = this.data;
            this.users = new Map(d.users.map((u) => [u.id, u]));
            this.profiles = new Map(d.profiles.map((p) => [p.user, p]));
            this.roster = new Map(d.class_roster.map((r) => [r.id, r]));
            this.exams = new Map(d.exams.map((e) => [e.id, e]));
            // Names for people whose account has since been deleted.
            this.oldNames = new Map();
            d.results.forEach((r) => { if (r.flags?._studentName) this.oldNames.set(r.student_id, r.flags._studentName); });
            d.result_rejections.forEach((r) => { if (r.student_name) this.oldNames.set(r.student_id, r.student_name); });
        }

        person(id) {
            if (!id) return '';
            const p = this.profiles.get(id);
            const u = this.users.get(id);
            return p?.full_name || u?.full_name || u?.name || this.roster.get(id)?.full_name ||
                this.oldNames.get(id) || u?.username || `(unknown account ${id})`;
        }

        classOf(id) {
            return this.profiles.get(id)?.class_level || this.users.get(id)?.class_level || this.roster.get(id)?.class_level || '';
        }

        // -------------------------------------------------- the spreadsheets

        async book(name, build) {
            const book = new Workbook(this);
            await build(book);
            this.zip.add(`${name}.xlsx`, await book.finish());
        }

        async write() {
            const d = this.data;
            const name = (id) => this.person(id);
            const sortBy = (rows, ...keys) => rows.slice().sort((a, b) => {
                for (const key of keys) {
                    const x = key(a) || '';
                    const y = key(b) || '';
                    const c = key.isClass ? byClass(x, y) : String(x).localeCompare(String(y), undefined, { numeric: true });
                    if (c) return c;
                }
                return 0;
            });
            const cls = (fn) => Object.assign((r) => fn(r), { isClass: true });

            // Attempts = results + rejected tries, whose answers were kept too.
            const attempts = d.results.map((r) => ({
                r, flags: r.flags || {}, answers: r.answers, studentId: r.student_id, examId: r.exam_id,
                title: r.exam_title, subject: r.exam_subject, exClass: r.exam_target_class,
                at: r.submitted_at || r.created,
                status: r.flags?._superseded ? 'Replaced by a retake' : STATUS_NAMES[r.flags?._status || 'completed'] || r.flags._status
            })).concat(d.result_rejections.map((r) => ({
                rejected: r, flags: r.previous_attempt?.flags || {}, answers: r.previous_attempt?.answers,
                studentId: r.student_id, examId: r.exam_id, title: r.exam_title, at: r.previous_submitted_at || r.created,
                status: 'Rejected'
            })));
            attempts.forEach((a) => {
                a.exam = this.exams.get(a.examId);
                a.title = a.title || a.exam?.title || '(deleted exam)';
                a.subject = a.subject || a.exam?.subject || '';
                a.exClass = a.exClass || a.exam?.target_class || this.classOf(a.studentId);
                a.student = this.person(a.studentId);
                a.term = termOf(a.title, a.at);
                a.session = global.Utils.getCurrentSession(String(a.at || '').replace(' ', 'T'));
                if (!a.answers || typeof a.answers !== 'object') a.answers = {};
            });
            attempts.sort((a, b) => byClass(a.exClass, b.exClass) || a.student.localeCompare(b.student) ||
                a.subject.localeCompare(b.subject) || String(a.at).localeCompare(String(b.at)));

            const groups = new Map();
            attempts.forEach((a) => {
                const key = `${a.session.replace('/', '-')} ${a.term}`.trim();
                if (!groups.has(key)) groups.set(key, []);
                groups.get(key).push(a);
            });
            const answerBooks = [...groups.keys()].sort();

            for (let i = 0; i < answerBooks.length; i++) {
                const key = answerBooks[i];
                this.onProgress(80 + (i / answerBooks.length) * 12, `Writing the answers for ${key}`);
                const classes = new Map();
                groups.get(key).forEach((a) => {
                    const c = a.exClass || 'No class';
                    if (!classes.has(c)) classes.set(c, []);
                    classes.get(c).push(a);
                });
                await this.book(`Answers ${fileName(key)}`, async (book) => {
                    for (const [c, list] of classes) {
                        await book.sheet(c, [['Student', 26], ['Subject', 20], ['Exam', 24], ['Submitted', 17], ['Status', 14],
                            ['No.', 6], ['Type', 20], ['Question', 60], ['They chose', 40], ['Correct answer', 40],
                            ['Result', 20], ['Points', 9], ['Out of', 9]], this.answerRows(list));
                    }
                });
            }

            this.onProgress(93, 'Writing the school records');
            const students = [];
            const staff = [];
            const others = [];
            d.users.forEach((u) => {
                const role = this.profiles.get(u.id)?.role || u.role;
                (role === 'student' ? students : role === 'teacher' || role === 'admin' ? staff : others).push({ ...u, role });
            });
            const accounts = (list) => sortBy(list, cls((u) => this.classOf(u.id)), (u) => name(u.id));

            await this.book(`${fileName(this.school)} records`, async (book) => {
                // A sheet with nothing in it is left out; the Summary still shows its 0.
                const summary = [];
                const sheets = [];
                const sheet = (title, columns, rows, note) => {
                    summary.push([title, rows.length, note || '']);
                    if (rows.length) sheets.push([title, columns, rows]);
                };

                sheet('Students', [['Name', 28], ['Class', 10], ['Username', 20], ['Email', 30], ['Status', 12], ['Joined', 17], ['Photo', 24], ['Account ID', 18]],
                    accounts(students).map((u) => [name(u.id), this.classOf(u.id), u.username, u.email,
                        this.profiles.get(u.id)?.enrollment_status || 'active', when(u.created), this.files(u, 'avatar'), u.id]));
                sheet('Staff', [['Name', 28], ['Role', 10], ['Username', 20], ['Email', 30], ['Joined', 17], ['Photo', 24], ['Account ID', 18]],
                    sortBy(staff, (u) => u.role, (u) => name(u.id)).map((u) => [name(u.id), u.role, u.username, u.email, when(u.created), this.files(u, 'avatar'), u.id]));
                sheet('Other accounts', [['Name', 28], ['Role', 12], ['Username', 20], ['Email', 30], ['Joined', 17], ['Account ID', 18]],
                    others.map((u) => [name(u.id), u.role, u.username, u.email, when(u.created), u.id]), 'Entrance exam candidates and similar');

                const perClass = new Map();
                const addTo = (c, i) => {
                    const k = c || 'No class';
                    if (!perClass.has(k)) perClass.set(k, [0, 0, 0]);
                    perClass.get(k)[i] += 1;
                };
                students.forEach((u) => addTo(this.classOf(u.id), 0));
                d.class_roster.forEach((r) => addTo(r.class_level, 1));
                d.exams.forEach((e) => addTo(e.target_class, 2));
                sheet('Classes', [['Class', 14], ['Students with accounts', 22], ['Names without accounts', 24], ['Exams', 10]],
                    [...perClass.keys()].sort(byClass).map((c) => [c, ...perClass.get(c)]));
                sheet('Names without accounts', [['Class', 10], ['Name', 30], ['Added', 17]],
                    sortBy(d.class_roster, cls((r) => r.class_level), (r) => r.full_name).map((r) => [r.class_level, r.full_name, when(r.created)]),
                    'Children added on Record Scores');

                sheet('Student records', [['Surname', 18], ['First name', 18], ['Other names', 18], ['Class', 10], ['Admission no.', 14], ['Status', 12], ['Gender', 9],
                    ['Date of birth', 13], ['Nationality', 13], ['State of origin', 16], ['LGA', 16], ['Religion', 13], ['Home address', 34], ['Date admitted', 13], ['Class admitted', 14],
                    ['Previous school', 24], ['Previous class', 14], ['Father', 22], ['Father phone', 16], ['Father email', 24], ['Father occupation', 18],
                    ['Mother', 22], ['Mother phone', 16], ['Mother email', 24], ['Mother occupation', 18], ['Guardian', 22], ['Guardian relationship', 20], ['Guardian phone', 16], ['Guardian address', 30],
                    ['Fee payer', 11], ['Blood group', 11], ['Genotype', 10], ['Allergies', 24], ['Medical conditions', 26], ['Doctor', 24], ['Notes', 30], ['Other details', 30], ['Photo', 24], ['Documents', 24]],
                sortBy(d.student_records, cls((r) => r.current_class), (r) => r.surname).map((r) => [r.surname, r.first_name, r.other_names, r.current_class, r.admission_number, r.status, r.gender,
                    day(r.date_of_birth), r.nationality, r.state_of_origin, r.lga, r.religion, r.home_address, day(r.date_admitted), r.class_admitted,
                    r.previous_school, r.previous_class, r.father_name, r.father_phone, r.father_email, r.father_occupation,
                    r.mother_name, r.mother_phone, r.mother_email, r.mother_occupation, r.guardian_name, r.guardian_relationship, r.guardian_phone, r.guardian_address,
                    r.fee_payer, r.blood_group, r.genotype, r.allergies, r.medical_conditions, r.doctor_contact, plain(r.notes), this.loose(r.custom_fields), this.files(r, 'photo'), this.files(r, 'documents')]));

                const records = new Map(d.student_records.map((r) => [r.id, [r.surname, r.first_name, r.other_names].filter(Boolean).join(' ')]));
                sheet('Past terms', [['Student', 28], ['Session', 12], ['Term', 10], ['Class', 10], ['Average', 10], ['Total', 10], ['Position', 10], ['Class size', 11], ['Attendance %', 13], ['Remarks', 40]],
                    sortBy(d.student_term_history, (h) => records.get(h.record), (h) => h.session, (h) => h.term).map((h) => [records.get(h.record) || '', h.session, h.term, h.class_level,
                        num(h.average_score), num(h.total_score), num(h.class_position), num(h.class_size), num(h.attendance_rate), h.remarks]));

                const exams = sortBy(d.exams, cls((e) => e.target_class), (e) => e.subject, (e) => e.created);
                const questions = [];
                exams.forEach((e) => e.questions.forEach((q, i) => {
                    const right = readAnswer(q, undefined, {}).correct;
                    const options = q.type === 'match' ? (q.pairs || []).map((p) => `${p.left} = ?`).join('\n')
                        : (q.type === 'fill_blank' || q.type === 'theory') ? ''
                            : (q.options || []).map((o) => optionText(q, o.id)).join('\n');
                    questions.push([e.target_class, e.subject, e.title, i + 1, TYPE_NAMES[q.type] || 'Multiple choice', plain(q.text), options, right,
                        parseFloat(q.points) || 0.5, (q._pictures || []).join('\n')]);
                }));
                sheet('Exams', [['Class', 10], ['Subject', 20], ['Title', 26], ['Questions', 10], ['Minutes', 9], ['Pass mark %', 12], ['Status', 12], ['Scheduled', 17], ['Teacher', 24], ['Created', 17], ['Instructions', 50], ['Theory instructions', 40]],
                    exams.map((e) => [e.target_class, e.subject, e.title, e.questions.length, num(e.duration), num(e.pass_score), e.extensions?._deleted ? 'deleted' : e.status,
                        when(e.scheduled_date), name(e.created_by), when(e.created), plain(e.instructions), plain(e.theory_instructions)]));
                sheet('Questions', [['Class', 10], ['Subject', 20], ['Exam', 26], ['No.', 6], ['Type', 20], ['Question', 60], ['Choices', 40], ['Correct answer', 34], ['Points', 8], ['Pictures', 40]], questions);

                sheet('Results', [['Student', 26], ['Class', 10], ['Subject', 20], ['Exam', 24], ['Session', 12], ['Term', 10], ['Score %', 9], ['Points', 9], ['Out of', 9],
                    ['Passed', 8], ['Status', 18], ['CA', 8], ['CA out of', 10], ['Theory', 9], ['Theory out of', 13], ['Submitted', 17], ['Result ID', 18]],
                attempts.filter((a) => a.r).map(({ r, flags: f, ...a }) => [a.student, a.exClass, a.subject, a.title, a.session, a.term, num(r.score),
                    num(isNum(f._real_points_scored) ? f._real_points_scored : ''), num(isNum(f._real_total_points) ? f._real_total_points : r.total_points),
                    a.status === 'Not finished' ? '' : r.passed ? 'Yes' : 'No', a.status, num(f._caScore), num(f._caTotal),
                    num(isNum(f._manualTheoryScore) ? f._manualTheoryScore : this.sum(f._theoryScores)), num(f._manualTheoryTotal), when(a.at), r.id]),
                'One row for each time a student took an exam');
                sheet('Rejected results', [['Student', 26], ['Exam', 26], ['Score % before', 14], ['Reason', 50], ['Rejected by', 24], ['Rejected', 17]],
                    sortBy(d.result_rejections, (r) => r.created).map((r) => [r.student_name || name(r.student_id), r.exam_title, num(r.previous_score), r.reason,
                        r.rejected_by_name || name(r.rejected_by), when(r.created)]), 'Their answers are in the Answers files');

                const typed = [];
                sortBy(d.score_sheets, (s) => s.session, (s) => s.term, cls((s) => s.class_level), (s) => s.subject).forEach((s) => {
                    Object.keys(s.entries || {}).map((id) => [name(id), s.entries[id] || {}]).sort((a, b) => a[0].localeCompare(b[0])).forEach(([who, e]) => {
                        const cell = (f) => num(e[f]);
                        const most = (f) => (isNum(e[f]) ? num(s.max?.[f]) : '');
                        typed.push([s.session, s.term, s.class_level, s.subject, who, cell('ca'), most('ca'), cell('ca1'), most('ca1'), cell('ca2'), most('ca2'),
                            cell('exam'), most('exam'), cell('obj'), most('obj'), cell('theory'), most('theory'), s.updated_by_name || name(s.updated_by), when(s.updated)]);
                    });
                });
                sheet('Recorded scores', [['Session', 12], ['Term', 10], ['Class', 10], ['Subject', 20], ['Student', 26], ['CA', 8], ['CA out of', 10], ['1st CA', 8], ['1st CA out of', 13], ['2nd CA', 8], ['2nd CA out of', 13],
                    ['Exam', 8], ['Exam out of', 12], ['Objective', 10], ['Objective out of', 15], ['Theory', 8], ['Theory out of', 13], ['Saved by', 22], ['Saved', 17]], typed, 'Marks typed on Record Scores');

                const cards = [];
                sortBy(d.report_cards, (r) => r.session, (r) => r.term, cls((r) => r.class_level), (r) => r.student_name).forEach((r) => {
                    (Array.isArray(r.subjects) && r.subjects.length ? r.subjects : [{}]).forEach((s) => cards.push([r.session, r.term, r.class_level, r.student_name, s.name || '', num(s.caScore), num(s.examScore),
                        num(s.score), num(s.totalPossible), num(s.percentage), s.grade || '', num(r.average_score), num(r.class_position), num(r.class_size), r.teacher_remarks, r.principal_remarks, r.status]));
                });
                sheet('Report cards', [['Session', 12], ['Term', 10], ['Class', 10], ['Student', 26], ['Subject', 20], ['CA', 8], ['Exam', 8], ['Total', 8], ['Out of', 8], ['%', 7], ['Grade', 8],
                    ['Average', 9], ['Position', 9], ['Class size', 10], ['Teacher remarks', 36], ['Principal remarks', 36], ['Status', 12]], cards, 'One row for each subject');

                sheet('Attendance', [['Date', 12], ['Class', 10], ['Student', 28], ['Status', 12], ['Note', 30], ['Marked by', 24]],
                    sortBy(d.attendance, (a) => a.date, cls((a) => a.class_level), (a) => a.student_name).map((a) => [day(a.date), a.class_level, a.student_name || name(a.student_id), a.status, a.note,
                        this.users.has(a.marked_by) ? name(a.marked_by) : a.marked_by]));
                sheet('Fees', [['Sent', 17], ['Student', 28], ['Class', 10], ['For', 16], ['Amount', 12], ['Session', 12], ['Term', 10], ['Status', 12], ['Caption', 30], ['Admin note', 30], ['Reviewed by', 24], ['Reviewed', 17], ['Receipts', 36]],
                    sortBy(d.fee_payments, (f) => f.created).map((f) => [when(f.created), f.student_name || name(f.student), f.class_level, f.purpose, num(f.amount), f.session, f.term, f.status, f.caption, f.admin_note,
                        f.reviewed_by_name || name(f.reviewed_by), when(f.reviewed_at), this.files(f, 'receipts')]));

                const work = new Map(d.homework_assignments.map((h) => [h.id, h]));
                sheet('Homework', [['Class', 10], ['Subject', 20], ['Title', 28], ['Instructions', 60], ['Points', 8], ['Due', 17], ['Status', 12], ['Teacher', 24], ['Created', 17]],
                    sortBy(d.homework_assignments, cls((h) => h.target_class), (h) => h.created).map((h) => [h.target_class, h.subject, h.title, plain(h.instructions), num(h.points), when(h.due_date), h.status, h.created_by_name || name(h.created_by), when(h.created)]));
                sheet('Homework answers', [['Class', 10], ['Student', 26], ['Subject', 20], ['Homework', 28], ['What they wrote', 70], ['Score', 8], ['Out of', 8], ['Feedback', 36], ['Status', 12], ['Submitted', 17]],
                    sortBy(d.homework_submissions, cls((h) => h.class_level), (h) => h.student_name).map((h) => {
                        const of = work.get(h.assignment_id) || {};
                        // An unmarked answer is stored as 0, which would read as a fail.
                        return [h.class_level, h.student_name || name(h.student_id), of.subject || '', of.title || '(deleted homework)', plain(h.content),
                            h.graded_at ? num(h.score) : '', num(of.points), plain(h.feedback), h.status, when(h.submitted_at || h.created)];
                    }));

                const intakes = new Map(d.admission_sessions.map((s) => [s.id, s.title]));
                sheet('Admissions', [['Entrance exam', 28], ['Candidate ID', 16], ['Name', 28], ['Status', 14], ['Decision', 14], ['Started', 17]],
                    sortBy(d.admission_candidates, (a) => intakes.get(a.session), (a) => a.full_name).map((a) => [intakes.get(a.session) || '', a.candidate_id, a.full_name, a.status, a.decision, when(a.started_at)]));
                sheet('Feed posts', [['Posted', 17], ['By', 24], ['Role', 10], ['Title', 28], ['Post', 70], ['Likes', 7], ['Comments', 10], ['Type', 10], ['Pictures', 36]],
                    sortBy(d.feed_posts, (p) => p.created).map((p) => [when(p.created), p.author_name || name(p.author), p.author_role, p.title, plain(p.body), num(p.like_count), num(p.comment_count),
                        p.reply_to ? 'Comment' : p.repost_of ? 'Repost' : 'Post', this.files(p, 'images')]));
                sheet('Settings', [['Setting', 30], ['Value', 100]], sortBy(d.app_settings, (s) => s.key).map((s) => [s.key, this.loose(s.value)]));

                await book.sheet('Summary', [[`${this.name} backup`, 30], ['', 14], ['', 70]], [
                    ['Made on', when(new Date().toISOString())],
                    ['School', this.school],
                    ['Pictures and files', this.pictures ? this.pictureCount : 'No', this.pictures ? 'In the Pictures folder' : 'Not included in this backup'],
                    [],
                    ['What is inside', 'Rows'],
                    ...summary,
                    ...answerBooks.map((key) => [`Answers ${key}`, groups.get(key).length, 'Its own file, one sheet per class. The number is exams taken.']),
                    [],
                    ['Good to know'],
                    ['Answers are shown beside the questions as they are today. If a teacher edited an exam after it was taken, the new wording shows.'],
                    ['Not included: passwords, exam start codes, sign-up codes and private messages.'],
                    ['This copy is for reading. It cannot be loaded back into the app.'],
                    ['It holds children\'s personal details. Keep it private.'],
                    ...(this.problems.length ? [[], ['Missing or incomplete'], ...this.problems.map((p) => [p])] : [])
                ], true);
                for (const [title, columns, rows] of sheets) await book.sheet(title, columns, rows);
            });
        }

        * answerRows(list) {
            for (const a of list) {
                const start = [a.student, a.subject, a.title, when(a.at), a.status];
                const questions = a.exam ? a.exam.questions : [];
                const known = new Set();
                for (let i = 0; i < questions.length; i++) {
                    const q = questions[i];
                    known.add(q.id);
                    const x = readAnswer(q, a.answers[q.id], a.flags._theoryScores);
                    yield [...start, i + 1, TYPE_NAMES[q.type] || 'Multiple choice', plain(q.text) || ((q._pictures || []).length ? '(picture)' : ''),
                        x.chose, x.correct, x.verdict, x.earned, x.possible];
                }
                // Answers to questions that have since been removed, or whose exam is gone.
                for (const id of Object.keys(a.answers)) {
                    if (!known.has(id)) yield [...start, '', '', '(this question is no longer stored)', this.loose(a.answers[id])];
                }
            }
        }

        sum(scores) {
            const values = Object.values(scores || {}).filter(isNum);
            return values.length ? values.reduce((a, b) => a + Number(b), 0) : '';
        }

        /** Free-form stored data as readable text. */
        loose(value) {
            if (value === null || value === undefined || value === '') return '';
            if (typeof value !== 'object') return String(value);
            if (Array.isArray(value)) return value.map((v) => this.loose(v)).join(', ');
            return Object.keys(value).map((k) => {
                const v = value[k];
                return `${k}: ${v && typeof v === 'object' ? JSON.stringify(v) : v}`;
            }).join('\n');
        }
    }

    // ------------------------------------------------------------------
    // Screen (one window, built on first use, on either page)
    // ------------------------------------------------------------------
    function send(body, timeoutMs) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs || 20000);
        return global.dataService.pb.send('/api/cbt/admin/backup', {
            method: 'POST', body, requestKey: null, signal: controller.signal
        }).finally(() => clearTimeout(timer));
    }

    let zipLibrary = null;
    function loadZipLibrary() {
        if (global.fflate) return Promise.resolve();
        if (!zipLibrary) {
            zipLibrary = new Promise((resolve, reject) => {
                const tag = document.createElement('script');
                tag.src = '../js/vendor/fflate.js';
                tag.onload = resolve;
                tag.onerror = () => { zipLibrary = null; tag.remove(); reject(new Error('library')); };
                document.head.appendChild(tag);
            });
        }
        return zipLibrary;
    }

    const CLOSE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" width="20" height="20" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';

    const schoolBackup = {
        job: null,
        opened: 0,
        school: '',
        link: '',

        /** Builds the window the first time it is needed, on whichever page this runs. */
        ensure() {
            if ($('sb-modal')) return;
            if (!document.querySelector('link[href$="school-backup.css"]')) {
                const css = document.createElement('link');
                css.rel = 'stylesheet';
                css.href = '../css/school-backup.css';
                document.head.appendChild(css);
            }
            const el = document.createElement('div');
            el.className = 'sb-modal';
            el.id = 'sb-modal';
            el.hidden = true;
            el.setAttribute('role', 'dialog');
            el.setAttribute('aria-modal', 'true');
            el.setAttribute('aria-labelledby', 'sb-title');
            el.innerHTML = `
                <div class="sb-backdrop" data-sb-close></div>
                <div class="sb-card" role="document">
                    <div class="sb-head">
                        <div>
                            <span class="sb-eyebrow">Backup</span>
                            <h3 id="sb-title"></h3>
                        </div>
                        <button type="button" class="sb-close" id="sb-x" data-sb-close aria-label="Close">${CLOSE_ICON}</button>
                    </div>
                    <div class="sb-body">
                        <form id="sb-form" novalidate>
                            <p class="sb-lead" id="sb-counts"></p>
                            <div class="sb-warning" id="sb-warning" hidden></div>
                            <label class="sb-check">
                                <input type="checkbox" id="sb-pictures">
                                <span>
                                    <strong>Include pictures</strong>
                                    <small>Question pictures, photos, receipts and documents. Takes longer and makes a bigger file.</small>
                                </span>
                            </label>
                            <div class="sb-field">
                                <label for="sb-password">Your password</label>
                                <input id="sb-password" type="password" autocomplete="current-password">
                            </div>
                            <div id="sb-error" class="sb-error" role="alert"></div>
                            <div class="sb-actions">
                                <button type="submit" class="sb-primary" id="sb-submit">Download backup</button>
                                <button type="button" class="sb-ghost" data-sb-close>Cancel</button>
                            </div>
                        </form>
                        <div id="sb-work" hidden>
                            <p class="sb-lead">Keep this page open until the file is saved.</p>
                            <div class="sb-track" role="progressbar" aria-label="Backup progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
                                <div class="sb-bar" id="sb-bar"></div>
                            </div>
                            <div class="sb-foot">
                                <span id="sb-step" role="status"></span>
                                <button type="button" class="sb-ghost" id="sb-stop">Cancel</button>
                            </div>
                        </div>
                        <div id="sb-done" hidden>
                            <p class="sb-lead" id="sb-result" role="status"></p>
                            <div class="sb-warning" id="sb-missing" hidden></div>
                            <p class="sb-lead">It holds children's personal details. Keep it on a private drive. To lock a file, open it in Excel and choose File, Info, Protect Workbook, Encrypt with Password.</p>
                            <div class="sb-actions">
                                <button type="button" class="sb-primary" data-sb-close>Done</button>
                                <a class="sb-ghost" id="sb-save">Save again</a>
                            </div>
                        </div>
                    </div>
                </div>`;
            document.body.appendChild(el);

            $('sb-form').addEventListener('submit', (event) => this.submit(event));
            el.querySelectorAll('[data-sb-close]').forEach((b) => b.addEventListener('click', () => this.close()));
            $('sb-stop').addEventListener('click', () => {
                if (!this.job) return;
                this.job.cancelled = true;
                $('sb-stop').disabled = true;
                $('sb-step').textContent = 'Stopping';
            });
            document.addEventListener('keydown', (event) => {
                if (event.key === 'Escape' && !el.hidden) this.close();
            });
            // Electron would quietly refuse to close the window instead of asking.
            global.addEventListener('beforeunload', (event) => {
                if (this.job && !/Electron/.test(navigator.userAgent)) { event.preventDefault(); event.returnValue = ''; }
            });
        },

        show(part) {
            ['form', 'work', 'done'].forEach((p) => { $(`sb-${p}`).hidden = p !== part; });
            $('sb-x').hidden = part === 'work';
        },

        /**
         * tenant: { schoolVersion, name } on the Master Admin page. Left out on a
         * school admin's page: the server uses the admin's own school.
         */
        async open(tenant) {
            this.ensure();
            if (this.job || this.starting) return;
            const opened = ++this.opened;
            this.school = '';
            $('sb-title').textContent = tenant ? `Back up ${tenant.name || tenant.schoolVersion}` : 'Back up school data';
            $('sb-counts').textContent = 'Checking the school\'s data...';
            $('sb-warning').hidden = true;
            $('sb-pictures').checked = false;
            $('sb-password').value = '';
            $('sb-error').textContent = '';
            $('sb-submit').disabled = true;
            this.show('form');
            $('sb-modal').hidden = false;

            // The Android app's web view cannot save a file made on the page.
            if (global.Capacitor?.isNativePlatform?.()) {
                $('sb-counts').textContent = 'Open this page in a browser on a computer to make a backup. The phone app cannot save the file.';
                return;
            }
            $('sb-password').focus();
            try {
                const found = await send({ action: 'check', school: tenant ? tenant.schoolVersion : '' }, 60000);
                if (opened !== this.opened) return;
                this.school = found.school;
                if (!tenant) $('sb-title').textContent = `Back up ${found.name}`;
                $('sb-counts').textContent = `${plural(found.counts.users, 'account')}, ${plural(found.counts.exams, 'exam')} and ${plural(found.counts.results, 'result')}, plus every other record the school has.`;
                if (found.in_exam) {
                    $('sb-warning').textContent = `${found.in_exam === 1 ? '1 student was' : `${found.in_exam} students were`} active in an exam in the last 15 minutes. It is better to wait until they finish.`;
                    $('sb-warning').hidden = false;
                }
                $('sb-submit').disabled = false;
            } catch (error) {
                if (opened !== this.opened) return;
                $('sb-counts').textContent = '';
                $('sb-error').textContent = error?.status === 404
                    ? 'The server needs its latest update before this works.'
                    : ((error?.status === 400 || error?.status === 403) && error.response?.message) || 'Could not reach the server. Check your connection and try again.';
            }
        },

        close() {
            if (this.job || this.starting || !$('sb-modal')) return;
            this.opened++;
            $('sb-modal').hidden = true;
            $('sb-password').value = '';
            if (this.link) { URL.revokeObjectURL(this.link); this.link = ''; }
        },

        async submit(event) {
            event.preventDefault();
            if (this.job || this.starting || $('sb-submit').disabled) return;
            const password = $('sb-password').value;
            if (!password) { $('sb-error').textContent = 'Type your password.'; return; }

            const school = this.school;
            const pictures = $('sb-pictures').checked;
            this.starting = true;
            $('sb-submit').disabled = true;
            $('sb-error').textContent = '';
            let begun;
            try {
                await loadZipLibrary();
                begun = await send({ action: 'start', school, password }, 60000);
            } catch (error) {
                $('sb-error').textContent = (error?.status && error.status < 500 && (error.response?.message || error.message)) ||
                    'Could not reach the server. Nothing was downloaded.';
                $('sb-password').focus();
                return;
            } finally {
                this.starting = false;
                $('sb-submit').disabled = false;
                $('sb-password').value = '';
            }

            this.show('work');
            $('sb-stop').disabled = false;
            $('sb-bar').style.width = '0%';
            $('sb-step').textContent = 'Starting';
            this.job = new Job({
                school, name: begun.name, counts: begun.counts, ticket: begun.ticket, pictures,
                onProgress: (percent, step) => {
                    if (this.job?.cancelled) return;
                    const p = Math.min(100, Math.round(percent));
                    $('sb-bar').style.width = `${p}%`;
                    $('sb-bar').parentNode.setAttribute('aria-valuenow', String(p));
                    $('sb-step').textContent = step;
                }
            });
            const job = this.job;
            try {
                const blob = await job.run();
                this.finish(job, blob);
            } catch (error) {
                this.job = null;
                this.show('form');
                if (!job.cancelled) {
                    console.error('[School backup]', error);
                    $('sb-error').textContent = error?.status === 403
                        ? 'The server ended this backup. Type your password and start again.'
                        : 'The backup stopped before it was complete, so no file was saved. Check your connection and try again.';
                }
            }
        },

        finish(job, blob) {
            const missing = job.problems.length;
            const size = blob.size > 1048576 ? `${(blob.size / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(blob.size / 1024))} KB`;
            const now = new Date();
            this.link = URL.createObjectURL(blob);
            const save = $('sb-save');
            save.href = this.link;
            save.download = `${fileName(job.school, 'School')} backup ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.zip`;
            $('sb-result').textContent = `${save.download} (${size}) is in your downloads.`;
            $('sb-missing').textContent = missing
                ? `${plural(missing, 'item')} could not be included in full. They are listed at the bottom of the Summary sheet.` : '';
            $('sb-missing').hidden = !missing;
            this.job = null;
            this.show('done');
            save.click();
        }
    };

    global.schoolBackup = schoolBackup;
})(window);
