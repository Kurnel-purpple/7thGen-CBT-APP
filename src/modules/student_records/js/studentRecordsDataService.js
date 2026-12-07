/**
 * Student Records Data Service
 * Extends window.dataService with the student file:
 *   student_records       — the school's file on each child (admin only)
 *   student_term_history  — past terms typed in by hand
 *
 * The student file's timeline is assembled here, read live from the modules
 * that own each number — report_cards (average, total, position), attendance
 * sheets (present / absent per term) and fee_payments (confirmed or not) —
 * through the record's linked account. Nothing is copied, so the file can
 * never disagree with the report card.
 *
 * Privileged rules live on the server: see
 * pb_migrations/1792800000_created_student_records.js and
 * pb_hooks/student_records_guard.pb.js. Must be loaded AFTER dataService.js.
 */

(function (ds) {
    if (!ds) {
        console.error('[studentRecordsDataService] window.dataService not found — load dataService.js first');
        return;
    }

    const RECORDS = 'student_records';
    const HISTORY = 'student_term_history';
    const TERMS = ['1st Term', '2nd Term', '3rd Term'];

    // Every field the form edits — listed once so mapping and saving agree.
    const FIELDS = [
        'surname', 'first_name', 'other_names', 'gender', 'date_of_birth',
        'nationality', 'state_of_origin', 'lga', 'religion', 'home_address',
        'admission_number', 'date_admitted', 'class_admitted', 'current_class',
        'previous_school', 'previous_class',
        'father_name', 'father_phone', 'father_email', 'father_occupation',
        'mother_name', 'mother_phone', 'mother_email', 'mother_occupation',
        'guardian_name', 'guardian_relationship', 'guardian_phone', 'guardian_address', 'fee_payer',
        'blood_group', 'genotype', 'allergies', 'medical_conditions', 'doctor_contact',
        'status', 'status_date', 'status_note', 'notes', 'user'
    ];
    ds.STUDENT_RECORD_FIELDS = FIELDS;
    ds.STUDENT_TERMS = TERMS;

    function moduleOn(id) {
        try {
            const loader = window.__moduleLoader;
            return !loader || typeof loader.isModuleEnabled !== 'function' || loader.isModuleEnabled(id);
        } catch (_) { return true; }
    }

    // PocketBase date fields come back as "2014-03-09 00:00:00.000Z"; the form
    // wants "2014-03-09".
    function dateOnly(v) { return v ? String(v).slice(0, 10) : ''; }

    ds._mapStudentRecord = function (r) {
        if (!r) return null;
        const out = { id: r.id, created: r.created, updated: r.updated };
        FIELDS.forEach((f) => { out[f] = r[f] == null ? '' : r[f]; });
        ['date_of_birth', 'date_admitted', 'status_date'].forEach((f) => { out[f] = dateOnly(r[f]); });
        out.photo = r.photo || '';
        out.documents = Array.isArray(r.documents) ? r.documents : (r.documents ? [r.documents] : []);
        out.custom_fields = r.custom_fields && typeof r.custom_fields === 'object' ? r.custom_fields : {};
        out.school_version = r.school_version || '';
        out.created_by_name = r.created_by_name || '';
        out.status = r.status || 'active';
        out.fullName = [r.surname, r.first_name, r.other_names].filter(Boolean).join(' ').trim() || 'Unnamed student';
        return out;
    };

    // --- File URLs (protected: need a short-lived token) -------------------

    let tokenCache = { value: '', at: 0 };
    ds.getStudentRecordFileToken = async function () {
        // PocketBase file tokens live ~2 minutes; refresh well before that.
        if (tokenCache.value && Date.now() - tokenCache.at < 90 * 1000) return tokenCache.value;
        const value = await ds.pb.files.getToken();
        tokenCache = { value, at: Date.now() };
        return value;
    };

    ds.studentRecordFileUrl = function (record, filename, token, thumb) {
        if (!record || !filename) return '';
        const query = {};
        if (token) query.token = token;
        if (thumb) query.thumb = thumb;
        return ds.pb.files.getUrl({ id: record.id, collectionId: RECORDS, collectionName: RECORDS }, filename, query);
    };

    // --- Records -------------------------------------------------------------

    function schoolFilter() {
        const school = ds.getSchoolContext ? ds.getSchoolContext() : {};
        return school && school.schoolVersion ? ds.pb.filter('school_version = {:sv}', { sv: school.schoolVersion }) : '';
    }

    ds.listStudentRecords = async function () {
        const rows = await ds.pb.collection(RECORDS).getFullList({
            filter: schoolFilter(),
            sort: 'surname,first_name',
            // The list never needs the long free-text fields.
            fields: 'id,surname,first_name,other_names,gender,admission_number,current_class,status,user,photo,date_admitted,father_phone,mother_phone,guardian_phone,updated,created,school_version'
        });
        return rows.map(ds._mapStudentRecord);
    };

    ds.getStudentRecord = async function (id) {
        return ds._mapStudentRecord(await ds.pb.collection(RECORDS).getOne(id));
    };

    /**
     * Create or update. `files` = { photo?: File|null (null removes it),
     * documents?: File[] (added), removeDocuments?: string[] }.
     */
    ds.saveStudentRecord = async function (id, data, files) {
        files = files || {};
        const form = new FormData();
        FIELDS.forEach((f) => {
            if (data[f] === undefined) return;
            form.append(f, data[f] == null ? '' : String(data[f]));
        });
        if (data.custom_fields !== undefined) form.append('custom_fields', JSON.stringify(data.custom_fields || {}));
        if (files.photo instanceof Blob) form.append('photo', files.photo);
        else if (files.photo === null) form.append('photo', '');
        (files.documents || []).forEach((file) => form.append('documents+', file));
        (files.removeDocuments || []).forEach((name) => form.append('documents-', name));

        const rec = id
            ? await ds.pb.collection(RECORDS).update(id, form)
            : await ds.pb.collection(RECORDS).create(form);
        return ds._mapStudentRecord(rec);
    };

    ds.deleteStudentRecord = async function (id) {
        await ds.pb.collection(RECORDS).delete(id);
        return true;
    };

    // --- App accounts (for linking, and creating records from them) ---------

    /** Every student account in the school, including former students. */
    ds.listSchoolStudentAccounts = async function () {
        const school = ds.getSchoolContext ? ds.getSchoolContext() : {};
        const rows = await ds.getUsers({
            role: 'student',
            schoolVersion: school.schoolVersion || undefined,
            includeNonStudents: true,
            forceRefresh: true
        });
        return (rows || []).map((p) => ({
            userId: p.user || p.id,
            name: (p.full_name || '').trim() || 'Unnamed student',
            classLevel: p.class_level || '',
            formerStudent: p.enrollment_status === 'non_student'
        })).sort((a, b) => a.name.localeCompare(b.name));
    };

    /**
     * Create a record for every account that has none yet, so a school
     * already on the app starts with every student listed. Name split:
     * first word = first name, last word = surname, anything between =
     * other names; the admin can correct it from the paper form.
     */
    ds.createRecordsFromAccounts = async function (accounts, onProgress) {
        let made = 0;
        const failed = [];
        for (let i = 0; i < accounts.length; i++) {
            const a = accounts[i];
            const parts = a.name.split(/\s+/).filter(Boolean);
            const first = parts.length > 1 ? parts[0] : (parts[0] || '');
            const surname = parts.length > 1 ? parts[parts.length - 1] : '';
            const other = parts.length > 2 ? parts.slice(1, -1).join(' ') : '';
            try {
                await ds.pb.collection(RECORDS).create({
                    surname, first_name: first, other_names: other,
                    current_class: a.classLevel || '',
                    status: a.formerStudent ? 'graduated' : 'active',
                    user: a.userId
                });
                made += 1;
            } catch (err) {
                failed.push(a.name + ': ' + (err?.response?.message || err.message || 'failed'));
            }
            if (onProgress) onProgress(i + 1, accounts.length);
        }
        return { made, failed };
    };

    // --- Past terms typed in by hand --------------------------------------

    ds.listStudentTermHistory = async function (recordId) {
        const rows = await ds.pb.collection(HISTORY).getFullList({
            filter: ds.pb.filter('record = {:rid}', { rid: recordId })
        });
        return rows.map((r) => ({
            id: r.id,
            session: r.session || '',
            term: r.term || '',
            classLevel: r.class_level || '',
            averageScore: r.average_score === null || r.average_score === '' ? null : Number(r.average_score),
            totalScore: r.total_score ? Number(r.total_score) : null,
            classPosition: r.class_position ? Number(r.class_position) : null,
            classSize: r.class_size ? Number(r.class_size) : null,
            attendanceRate: r.attendance_rate === null || r.attendance_rate === '' ? null : Number(r.attendance_rate),
            remarks: r.remarks || ''
        }));
    };

    ds.saveStudentTermHistory = async function (recordId, row) {
        const body = {
            record: recordId,
            session: ds.normalizeSession(row.session),
            term: row.term,
            class_level: row.classLevel || '',
            average_score: row.averageScore === '' || row.averageScore == null ? null : Number(row.averageScore),
            total_score: row.totalScore === '' || row.totalScore == null ? null : Number(row.totalScore),
            class_position: row.classPosition === '' || row.classPosition == null ? null : Number(row.classPosition),
            class_size: row.classSize === '' || row.classSize == null ? null : Number(row.classSize),
            attendance_rate: row.attendanceRate === '' || row.attendanceRate == null ? null : Number(row.attendanceRate),
            remarks: row.remarks || ''
        };
        try {
            return row.id
                ? await ds.pb.collection(HISTORY).update(row.id, body)
                : await ds.pb.collection(HISTORY).create(body);
        } catch (err) {
            // A clash on the (record, session, term) unique index comes back as
            // "not unique" on those fields (or, on some versions, a bare 400).
            const fields = (err && err.response && err.response.data) || {};
            const keys = Object.keys(fields);
            const clash = keys.length === 0 || keys.every((k) => fields[k] && fields[k].code === 'validation_not_unique');
            if (err && err.status === 400 && clash) {
                throw new Error('This student already has a past result for ' + body.term + ', ' + body.session + '. Edit that one instead.');
            }
            if (Object.keys(fields).length) {
                throw new Error('Please check: ' + Object.keys(fields).map((k) => k.replace(/_/g, ' ')).join(', ') + '.');
            }
            throw err;
        }
    };

    ds.deleteStudentTermHistory = async function (id) {
        await ds.pb.collection(HISTORY).delete(id);
        return true;
    };

    // --- The timeline -------------------------------------------------------

    /**
     * Sessions are typed freely in Report Cards ("2025/2026", "2025-26",
     * "2025 / 2026"), so they are folded to one spelling before terms are
     * lined up. Unrecognisable text is kept as typed.
     */
    ds.normalizeSession = function (value) {
        const v = String(value || '').trim();
        const m = /^(\d{4})\s*[\/\-–]\s*(\d{2}|\d{4})$/.exec(v);
        if (!m) return v;
        const start = Number(m[1]);
        let end = m[2].length === 2 ? Number(String(start).slice(0, 2) + m[2]) : Number(m[2]);
        if (end !== start + 1) end = start + 1;
        return start + '/' + end;
    };

    function termKey(session, term) { return session + '|' + term; }

    /** Sort key: session start year, then term order. Unknown sessions last. */
    function sortKey(row) {
        const year = /^(\d{4})/.exec(row.session || '');
        return (year ? Number(year[1]) : 9999) * 10 + Math.max(0, TERMS.indexOf(row.term));
    }

    /**
     * Everything known about one student, term by term.
     * @returns {Promise<{rows: Array, sources: {reportCards, attendance, fees}}>}
     *   row: { session, term, classLevel, averageScore, totalScore, classPosition,
     *          classSize, attendanceRate, fees: {confirmed, pending, rejected},
     *          reportCardId, source: 'app'|'manual', manualId, remarks }
     */
    ds.getStudentTimeline = async function (record) {
        const rows = new Map();
        const sources = { reportCards: false, attendance: false, fees: false };
        const row = (session, term) => {
            const key = termKey(session, term);
            if (!rows.has(key)) {
                rows.set(key, {
                    session, term, classLevel: '', averageScore: null, totalScore: null,
                    classPosition: null, classSize: null, attendanceRate: null,
                    fees: null, reportCardId: '', source: '', manualId: '', remarks: ''
                });
            }
            return rows.get(key);
        };
        const normTerm = (t) => (window.Utils && Utils.normalizeTerm ? Utils.normalizeTerm(t) : t) || '';
        const sessionOf = (session, when) => {
            const s = ds.normalizeSession(session);
            if (s) return s;
            // Report Cards leaves session optional; date the card instead.
            return when && window.Utils && Utils.getCurrentSession ? Utils.getCurrentSession(when) : '';
        };

        const userId = record.user || '';
        const jobs = [];

        // 1. Typed-in past terms (lowest priority: the app's own data wins)
        jobs.push(ds.listStudentTermHistory(record.id).then((list) => list.map((h) => ({ kind: 'manual', h }))).catch(() => []));

        // 2. Report cards
        if (userId && typeof ds.getReportCards === 'function' && moduleOn('report_cards')) {
            jobs.push(ds.getReportCards({ studentId: userId }).then((cards) => {
                sources.reportCards = true;
                return cards.map((c) => ({ kind: 'card', c }));
            }).catch((err) => { console.warn('[studentRecords] report cards unavailable:', err); return []; }));
        }

        // 3. Attendance (present / absent marks carry their sheet's term + session)
        if (userId && typeof ds.getStudentAttendanceHistory === 'function' && moduleOn('attendance')) {
            jobs.push(ds.getStudentAttendanceHistory(userId).then((marks) => {
                sources.attendance = true;
                return [{ kind: 'attendance', marks }];
            }).catch((err) => { console.warn('[studentRecords] attendance unavailable:', err); return []; }));
        }

        // 4. Fee payments
        if (userId && moduleOn('fees')) {
            jobs.push(ds.pb.collection('fee_payments').getFullList({
                filter: ds.pb.filter('student = {:sid}', { sid: userId }),
                fields: 'id,term,session,status,purpose,amount,created'
            }).then((list) => {
                sources.fees = true;
                return [{ kind: 'fees', list }];
            }).catch(() => []));
        }

        const parts = (await Promise.all(jobs)).flat();

        parts.filter((p) => p.kind === 'manual').forEach(({ h }) => {
            const term = normTerm(h.term);
            if (!term) return;
            const r = row(ds.normalizeSession(h.session), term);
            Object.assign(r, {
                classLevel: h.classLevel, averageScore: h.averageScore, totalScore: h.totalScore,
                classPosition: h.classPosition, classSize: h.classSize, attendanceRate: h.attendanceRate,
                remarks: h.remarks, source: 'manual', manualId: h.id
            });
        });

        // Prefer a published card over a draft for the same term.
        const cards = parts.filter((p) => p.kind === 'card').map((p) => p.c)
            .sort((a, b) => (a.status === 'published' ? 1 : 0) - (b.status === 'published' ? 1 : 0));
        cards.forEach((c) => {
            const term = normTerm(c.term);
            if (!term) return;
            const r = row(sessionOf(c.session, c.generatedAt || c.createdAt), term);
            const att = c.attendance && c.attendance.attendanceRate != null && c.attendance.attendanceRate !== ''
                ? Number(c.attendance.attendanceRate) : null;
            Object.assign(r, {
                classLevel: c.classLevel || r.classLevel,
                averageScore: Number(c.averageScore) || 0,
                totalScore: Number(c.totalScore) || 0,
                classPosition: c.classPosition, classSize: c.classSize,
                attendanceRate: att != null ? att : r.attendanceRate,
                reportCardId: c.id, reportCardStatus: c.status,
                source: 'app'
            });
        });

        // Attendance from the registers themselves, when a term has marks.
        const marks = (parts.find((p) => p.kind === 'attendance') || {}).marks || [];
        const tally = new Map();
        marks.forEach((m) => {
            const term = normTerm(m.term);
            if (!term) return;
            const key = termKey(sessionOf(m.session, m.date), term);
            const t = tally.get(key) || { present: 0, absent: 0 };
            if (m.status === 'present') t.present += 1;
            else if (m.status === 'absent') t.absent += 1;
            tally.set(key, t);
        });
        tally.forEach((t, key) => {
            const days = t.present + t.absent;
            if (!days) return;
            const [session, term] = key.split('|');
            const r = row(session, term);
            r.attendanceRate = Math.round((t.present / days) * 1000) / 10;
            r.attendanceDays = { present: t.present, absent: t.absent };
        });

        const fees = (parts.find((p) => p.kind === 'fees') || {}).list || [];
        fees.forEach((f) => {
            const term = normTerm(f.term);
            if (!term) return;
            const r = row(sessionOf(f.session, f.created), term);
            r.fees = r.fees || { confirmed: 0, pending: 0, rejected: 0 };
            if (r.fees[f.status] != null) r.fees[f.status] += 1;
        });

        const list = Array.from(rows.values()).sort((a, b) => sortKey(a) - sortKey(b));
        return { rows: list, sources };
    };
})(window.dataService);
