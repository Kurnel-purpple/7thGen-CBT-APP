/**
 * Report Card Data Service
 * Extends window.dataService with report-card-specific functionality.
 * Aggregates exam results, attendance, and rankings into per-student term reports.
 * Uses PocketBase when the collection exists, with localStorage fallback.
 */

(function(ds) {
    if (!ds) {
        console.error('[reportCardDataService] window.dataService not found — load dataService.js first');
        return;
    }

    var COLLECTION = 'report_cards';
    var STORAGE_KEY = 'report_cards.local_store';
    var _collectionMissing = false; // Cache the 404 state to avoid spamming PocketBase

    function isMissingCollection(error) {
        var statusCode = error?.status ?? error?.statusCode;
        var message = String(error?.message || '').toLowerCase();
        return statusCode === 404 || message.includes('404') || message.includes('not found') || message.includes('missing');
    }

    function markCollectionMissing() {
        if (!_collectionMissing) {
            _collectionMissing = true;
            console.warn('[ReportCards] Collection "' + COLLECTION + '" not found on server — using localStorage for this session.');
        }
    }

    function readLocalReportCards() {
        try {
            var raw = localStorage.getItem(STORAGE_KEY);
            return raw ? JSON.parse(raw) : [];
        } catch (e) {
            console.warn('[ReportCards] Failed to read local store:', e);
            return [];
        }
    }

    function writeLocalReportCards(items) {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
        } catch (e) {
            console.error('[ReportCards] Failed to write local store:', e);
            throw e;
        }
    }

    function mapReportCard(record) {
        if (!record) return null;
        return {
            id: record.id,
            studentId: record.student_id || '',
            studentName: record.student_name || '',
            classLevel: record.class_level || '',
            term: record.term || '',
            session: record.session || '',
            schoolVersion: record.school_version || '',
            subjects: record.subjects || [],
            totalScore: record.total_score ?? 0,
            averageScore: record.average_score ?? 0,
            classPosition: record.class_position ?? null,
            classSize: record.class_size ?? null,
            attendance: record.attendance || {},
            teacherRemarks: record.teacher_remarks || '',
            principalRemarks: record.principal_remarks || '',
            status: record.status || 'draft',
            generatedBy: record.generated_by || '',
            generatedAt: record.generated_at || record.created || null,
            publishedAt: record.published_at || null,
            createdAt: record.created || record.createdAt || null,
            updatedAt: record.updated || record.updatedAt || null
        };
    }

    function serializeReportCard(card) {
        return {
            student_id: card.studentId || '',
            student_name: card.studentName || '',
            class_level: card.classLevel || '',
            term: card.term || '',
            session: card.session || '',
            school_version: card.schoolVersion || '',
            subjects: card.subjects || [],
            total_score: card.totalScore ?? 0,
            average_score: card.averageScore ?? 0,
            class_position: card.classPosition ?? null,
            class_size: card.classSize ?? null,
            attendance: card.attendance || {},
            teacher_remarks: card.teacherRemarks || '',
            principal_remarks: card.principalRemarks || '',
            status: card.status || 'draft',
            generated_by: card.generatedBy || '',
            generated_at: card.generatedAt || new Date().toISOString(),
            published_at: card.publishedAt || null
        };
    }

    // ================================================================
    // GRADING SNAPSHOT
    // Both bulk reads a generation needs, fetched once and shared.
    //
    // Report cards must grade from complete, live data — generating from a
    // partial result set, or without knowing which exams were deleted, quietly
    // writes wrong cards over good drafts. So both reads bypass the IndexedDB
    // caches (forceRefresh) and a failure aborts the whole run rather than
    // grading on what happened to arrive.
    //
    // That made every run re-download the entire school, including runs that
    // repeat a filter the user just generated. The snapshot below keeps the
    // fail-closed guarantee for the first run and then reuses it briefly, so
    // working down a list of classes — or re-running the same one — is instant.
    // The window is short enough that a freshly marked exam still lands.
    // ================================================================

    var SNAPSHOT_TTL_MS = 60 * 1000;
    var snapshotCache = null;   // { at, data }
    var snapshotInFlight = null;

    /** Drop the cache so the next generation refetches. */
    ds.invalidateReportCardSnapshot = function() {
        snapshotCache = null;
        snapshotInFlight = null;
    };

    async function fetchGradingSnapshot() {
        // Independent reads — no reason to wait for one before starting the other.
        var settled = await Promise.allSettled([
            ds.getResults({ forceRefresh: true }),
            ds.getExamSummaries({ includeDeleted: true, forceRefresh: true })
        ]);

        if (settled[0].status === 'rejected') {
            console.error('[ReportCards] Failed to fetch results:', settled[0].reason);
            throw new Error('Could not load exam results — report cards were NOT generated. Check your connection and try again.');
        }
        if (settled[1].status === 'rejected') {
            console.error('[ReportCards] Could not resolve deleted exams:', settled[1].reason);
            throw new Error('Could not verify which exams are deleted — report cards were NOT generated. Check your connection and try again.');
        }

        var results = settled[0].value || [];
        var exams = settled[1].value || [];

        // Results belonging to soft-deleted exams stay in the database for
        // record-keeping, but they must NOT grade report cards — a scrapped
        // exam's results were inflating subject totals (e.g. ICT at 42.6/60
        // when the only real ICT exam totals 30).
        var deletedExamIds = new Set();
        var examTitles = {};
        exams.forEach(function(ex) {
            if (!ex) return;
            if (ex.extensions && ex.extensions._deleted) deletedExamIds.add(ex.id);
            if (ex.id) examTitles[ex.id] = ex.title || '';
        });

        return { results: results, deletedExamIds: deletedExamIds, examTitles: examTitles };
    }

    function loadGradingSnapshot() {
        var fresh = snapshotCache && (Date.now() - snapshotCache.at) < SNAPSHOT_TTL_MS;
        if (fresh) return Promise.resolve(snapshotCache.data);

        // Concurrent generations share one round trip instead of racing.
        if (snapshotInFlight) return snapshotInFlight;

        snapshotInFlight = fetchGradingSnapshot().then(function(data) {
            snapshotCache = { at: Date.now(), data: data };
            snapshotInFlight = null;
            return data;
        }).catch(function(err) {
            snapshotInFlight = null;
            throw err;
        });

        return snapshotInFlight;
    }

    // ================================================================
    // TYPED SCORES (Record Scores page)
    // Marks teachers type by hand live in score_sheets, one row per class,
    // subject, term and session. Children without an account (KG 1 to
    // Grade 3) come from class_roster. Both are read here, and nowhere else,
    // so report cards, the broadsheet and the Record Scores page always agree.
    // ================================================================

    // Term-signature detection — matches "1st term", "first term", "term 1", etc.
    // Returns which term (1, 2, 3) a text mentions, or null if it has no term signature.
    function detectTerm(text) {
        if (!text) return null;
        // Canonical mapping first (Utils.CBT_TERMS) — also catches bare
        // titles like "SECOND" or "2nd" that lack the word "term", which
        // otherwise leak into every term's report via include-by-default
        if (window.Utils && typeof Utils.normalizeTerm === 'function') {
            var canon = Utils.normalizeTerm(text);
            if (canon === '1st Term') return 1;
            if (canon === '2nd Term') return 2;
            if (canon === '3rd Term') return 3;
        }
        var t = String(text).toLowerCase();
        if (/\b(1st|first|one)\s*term\b|\bterm\s*(1|one)\b/.test(t)) return 1;
        if (/\b(2nd|second|two)\s*term\b|\bterm\s*(2|two)\b/.test(t)) return 2;
        if (/\b(3rd|third|three)\s*term\b|\bterm\s*(3|three)\b/.test(t)) return 3;
        return null;
    }

    // De-duplicate: one result per (student, exam), keeping the most
    // recent submission. Offline-sync retries and retake flows can leave
    // duplicate records for the same exam, which double the subject's
    // score AND total (e.g. a 30-point ICT exam showing as /60).
    function latestPerExam(results) {
        var dedupedByKey = {};
        results.forEach(function(r) {
            var key = r.studentId + '::' + (r.examId || (r.examSubject + '|' + r.examTitle));
            var prev = dedupedByKey[key];
            var rTime = new Date(r.submittedAt || 0).getTime() || 0;
            var pTime = prev ? (new Date(prev.submittedAt || 0).getTime() || 0) : -1;
            if (!prev || rTime >= pTime) dedupedByKey[key] = r;
        });
        return Object.keys(dedupedByKey).map(function(k) { return dedupedByKey[k]; });
    }

    /**
     * The CBT results for one subject, class and term, by student, already split
     * into parts. Only the matching exams are asked for, so opening a score
     * sheet does not download the school's results the way generating cards does.
     * @returns {Promise<Object>} { studentId: splitCbtResults(...) }
     */
    ds.getCbtScoresForSubject = async function(opts) {
        var spaced = opts.classLevel.replace(/([A-Za-z])(\d)/, '$1 $2');
        var exams = await ds.pb.collection('exams').getFullList({
            filter: ds.pb.filter('subject ~ {:s} && (target_class = {:c} || target_class = {:c2} || target_class = "All")',
                { s: opts.subject, c: opts.classLevel, c2: spaced }),
            fields: 'id,title,subject,extensions'
        });
        var wanted = detectTerm(opts.term);
        var ids = exams.filter(function(e) {
            if (e.extensions && e.extensions._deleted) return false;
            var t = detectTerm(e.title);
            return sameName(e.subject, opts.subject) && (t === null || t === wanted);
        }).map(function(e) { return e.id; });
        if (!ids.length) return {};

        var rows = [];
        for (var i = 0; i < ids.length; i += 40) {
            rows = rows.concat(await ds.pb.collection('results').getFullList({
                filter: ids.slice(i, i + 40).map(function(id) { return 'exam_id = "' + id + '"'; }).join(' || '),
                fields: 'id,exam_id,student_id,score,total_points,flags,submitted_at,exam_title,exam_subject'
            }));
        }
        var byStudent = {};
        latestPerExam(rows.map(function(r) { return ds._mapResult(r); }).filter(function(r) { return r.status === 'completed'; }))
            .forEach(function(r) { (byStudent[r.studentId] = byStudent[r.studentId] || []).push(r); });
        Object.keys(byStudent).forEach(function(id) { byStudent[id] = ds.splitCbtResults(byStudent[id]); });
        return byStudent;
    };

    /** Every write to typed scores and the name list goes through one checked route. */
    ds.scoreAction = async function(action, body) {
        return ds.pb.send('/api/cbt/scores', { method: 'POST', body: Object.assign({ action: action }, body) });
    };

    var PARTS = { simple: ['ca', 'exam'], detailed: ['ca1', 'ca2', 'obj', 'theory'] };

    function r1(n) { return Math.round((Number(n) || 0) * 10) / 10; }
    function has(v) { return v !== null && v !== undefined && v !== '' && isFinite(v); }
    function sameName(a, b) {
        return String(a || '').trim().replace(/\s+/g, ' ').toLowerCase() === String(b || '').trim().replace(/\s+/g, ' ').toLowerCase();
    }

    /** "2026-2027", "2026 / 27" -> "2026/2027". Blank or unreadable -> the current session. */
    ds.normalizeSession = function(value) {
        var m = /(\d{4})\s*[\/\-\u2013]?\s*(\d{2,4})?/.exec(String(value || ''));
        if (m) return m[1] + '/' + (Number(m[1]) + 1);
        return window.Utils && Utils.getCurrentSession ? Utils.getCurrentSession() : '';
    };

    async function readAll(collection, filter, sort) {
        try {
            return await ds.pb.collection(collection).getFullList({ filter: filter, sort: sort || '' });
        } catch (error) {
            // A server that has not been updated yet simply has no typed scores.
            if ((error && error.status) === 404) return [];
            throw error;
        }
    }

    ds.getScoreSheets = async function(opts) {
        var school = (ds.getSchoolContext() || {}).schoolVersion || '';
        var rows = await readAll('score_sheets', ds.pb.filter(
            'school_version = {:sv} && class_level = {:c} && term = {:t} && session = {:s}',
            { sv: school, c: opts.classLevel, t: opts.term, s: ds.normalizeSession(opts.session) }
        ));
        return rows.map(function(r) {
            return {
                id: r.id, subject: r.subject, classLevel: r.class_level, term: r.term, session: r.session,
                formType: r.form_type === 'detailed' ? 'detailed' : 'simple',
                max: r.max || {}, entries: r.entries || {}, removed: r.removed || {},
                updated: r.updated, updatedByName: r.updated_by_name || ''
            };
        });
    };

    /**
     * Everyone in a class: student accounts, plus children listed by name only.
     * A child linked to a parent's login is one entry, under that account's id.
     */
    ds.getClassListWithRoster = async function(classLevel) {
        var school = (ds.getSchoolContext() || {}).schoolVersion || '';
        var both = await Promise.all([
            ds.getUsers({ role: 'student' }),
            readAll('class_roster', ds.pb.filter('school_version = {:sv} && class_level = {:c}', { sv: school, c: classLevel }), 'full_name')
        ]);
        var byId = {}, classOf = {};
        var list = [];
        both[0].forEach(function(s) {
            var id = s.user || s.id;
            classOf[id] = s.class_level || '';
            if (s.class_level !== classLevel) return;
            byId[id] = { id: id, name: s.full_name || s.username || 'Unknown', classLevel: classLevel };
            list.push(byId[id]);
        });
        both[1].forEach(function(r) {
            var key = r.user || r.id;
            // Linked to an account that has since moved to another class: the
            // account decides where the child is now.
            if (r.user && classOf[r.user] && classOf[r.user] !== classLevel) return;
            if (byId[key]) {
                byId[key].rosterId = r.id;
                byId[key].name = r.full_name || byId[key].name;
                return;
            }
            byId[key] = { id: key, name: r.full_name, classLevel: classLevel, rosterId: r.id, noAccount: !r.user, createdBy: r.created_by };
            list.push(byId[key]);
        });
        return list.sort(function(a, b) { return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }); });
    };

    /**
     * Split one or more CBT results for the same subject into its parts.
     * `score: null` means "not marked yet", so a typed mark may fill it.
     */
    ds.splitCbtResults = function(results) {
        var out = { obj: { score: 0, max: 0 }, theory: { score: null, max: 0 }, ca: { score: null, max: 0 } };
        (results || []).forEach(function(r) {
            var f = r.flags || {};
            var num = function(v) { var n = parseFloat(v); return isFinite(n) ? n : null; };
            var total = Number(r.totalPoints) || 0;
            var raw = r1((Number(r.score) || 0) / 100 * total);
            var ca = num(f._caScore);
            var caMax = num(f._caTotal) || 0;
            var theory = num(f._manualTheoryScore);
            if (theory === null && f._theoryScores && typeof f._theoryScores === 'object' && Object.keys(f._theoryScores).length) {
                theory = Object.keys(f._theoryScores).reduce(function(sum, k) { return sum + (num(f._theoryScores[k]) || 0); }, 0);
            }
            var objMax = num(f._objective_total_points);
            if (objMax === null) objMax = Math.max(0, total - caMax - (num(f._manualTheoryTotal) || 0));
            objMax = Math.min(objMax, Math.max(0, total - caMax));
            var theoryMax = Math.max(0, r1(total - caMax - objMax));
            // Whatever was scored and is not CA or theory is the objective part,
            // so the parts always add back up to the result itself.
            out.obj.score += Math.max(0, raw - (ca || 0) - (theory || 0));
            out.obj.max += objMax;
            out.theory.max += theoryMax;
            if (theory !== null) out.theory.score = (out.theory.score || 0) + theory;
            out.ca.max += caMax;
            if (ca !== null) out.ca.score = (out.ca.score || 0) + ca;
        });
        ['obj', 'theory', 'ca'].forEach(function(k) {
            out[k].max = r1(out[k].max);
            if (out[k].score !== null) out[k].score = r1(out[k].score);
        });
        return out;
    };

    /**
     * One child's marks for one subject, from what the CBT exam recorded and
     * what the teacher typed. The CBT exam always wins: a typed mark only fills
     * a part the exam has no mark for (usually CA, or theory done on paper).
     *
     * @param {Object|null} cbt   from splitCbtResults, or null
     * @param {Object|null} entry the child's typed marks
     * @param {Object} sheet      { formType, max }
     * @returns {Object|null} null when nothing has been recorded; otherwise
     *   { ca, caMax, exam, examMax, total, possible, percentage, ignored: [{label, typed, used}] }
     */
    ds.combineScores = function(cbt, entry, sheet) {
        entry = entry || {};
        var max = (sheet && sheet.max) || {};
        var form = sheet && sheet.formType === 'detailed' ? 'detailed' : 'simple';
        // Theory typed beside a CBT objective counts in either form: the two-box
        // form has nowhere else to put it.
        var typedTheory = has(entry.theory) && (form === 'detailed' || !!cbt);
        var typed = typedTheory || PARTS[form].some(function(f) { return has(entry[f]); });
        if (!cbt && !typed) return null;

        var v = function(f) { return has(entry[f]) ? Number(entry[f]) : 0; };
        var m = function(f) { return Number(max[f]) || 0; };
        var caTyped = form === 'detailed' ? (has(entry.ca1) || has(entry.ca2)) : has(entry.ca);
        var typedCa = form === 'detailed' ? { score: v('ca1') + v('ca2'), max: m('ca1') + m('ca2') } : { score: v('ca'), max: m('ca') };
        var ignored = [];
        var ca, exam;

        if (!cbt) {
            ca = typedCa;
            exam = form === 'detailed'
                ? { score: v('obj') + v('theory'), max: m('obj') + m('theory') }
                : { score: v('exam'), max: m('exam') };
        } else {
            if (cbt.ca.score !== null) {
                ca = cbt.ca;
                if (caTyped && r1(typedCa.score) !== cbt.ca.score) ignored.push({ label: 'CA', typed: r1(typedCa.score), used: cbt.ca.score });
            } else {
                // Once anything is typed for this child, an empty box counts as 0,
                // exactly as it does for a child who did not take the CBT exam.
                ca = typed ? typedCa : { score: 0, max: cbt.ca.max };
            }
            var theory;
            if (cbt.theory.score !== null) {
                theory = cbt.theory;
                if (form === 'detailed' && has(entry.theory) && r1(entry.theory) !== cbt.theory.score) ignored.push({ label: 'Theory', typed: r1(entry.theory), used: cbt.theory.score });
            } else if (typedTheory || (form === 'detailed' && typed)) {
                theory = { score: v('theory'), max: m('theory') };
            } else {
                theory = { score: 0, max: cbt.theory.max };
            }
            exam = { score: cbt.obj.score + theory.score, max: cbt.obj.max + theory.max };
            if (form === 'detailed' && has(entry.obj) && r1(entry.obj) !== cbt.obj.score) ignored.push({ label: 'Objective', typed: r1(entry.obj), used: cbt.obj.score });
            if (form === 'simple' && has(entry.exam) && r1(entry.exam) !== r1(exam.score)) ignored.push({ label: 'Exam', typed: r1(entry.exam), used: r1(exam.score) });
        }

        var total = r1(ca.score + exam.score);
        var possible = r1(ca.max + exam.max);
        return {
            ca: r1(ca.score), caMax: r1(ca.max), exam: r1(exam.score), examMax: r1(exam.max),
            total: total, possible: possible,
            percentage: possible > 0 ? Math.round(total / possible * 100) : 0,
            typed: typed, ignored: ignored
        };
    };

    /** Put typed marks onto the subjects worked out from CBT results, in place. */
    function applyScoreSheets(subjects, studentId, cbtBySubject, sheets) {
        sheets.forEach(function(sheet) {
            if (sheet.removed[studentId] || !sheet.entries[studentId]) return;
            var at = subjects.findIndex(function(s) { return sameName(s.name, sheet.subject); });
            var cbtKey = Object.keys(cbtBySubject).find(function(k) { return sameName(k, sheet.subject); });
            var c = ds.combineScores(cbtKey ? ds.splitCbtResults(cbtBySubject[cbtKey]) : null, sheet.entries[studentId], sheet);
            if (!c || !c.typed) return;
            var grade = computeGrade(c.percentage);
            var row = {
                name: at >= 0 ? subjects[at].name : sheet.subject,
                score: c.total, caScore: c.ca, caTotal: c.caMax, examScore: c.exam, examTotal: c.examMax,
                totalPossible: c.possible, percentage: c.percentage,
                grade: grade.letter, gradeLabel: grade.label,
                examCount: at >= 0 ? subjects[at].examCount : 1
            };
            if (at >= 0) subjects[at] = row;
            else subjects.push(row);
        });
    }

    // ================================================================
    // AGGREGATE ENGINE — builds report card data from existing records
    // ================================================================

    /**
     * Build report card data for all students in a class for a given term.
     * Pulls exam results + attendance, computes per-subject scores and rankings.
     *
     * @param {Object} opts - { classLevel, term, session, dateRange: { start, end } }
     * @returns {Promise<Array>} Array of report card data objects (one per student)
     */
    ds.generateReportCardData = async function(opts) {
        var classLevel = opts.classLevel;
        var term = opts.term;
        var session = opts.session || '';
        var dateRange = opts.dateRange || {};

        // The grading snapshot does not depend on the roster, so start it now
        // and let it download while the class list resolves. The extra catch
        // keeps an early return below from surfacing as an unhandled rejection;
        // the real error is still raised where the snapshot is awaited.
        var snapshotPromise = loadGradingSnapshot();
        snapshotPromise.catch(function() { /* handled at the await */ });

        // Marks typed on the Record Scores page. Like the snapshot, a failure
        // here stops the run rather than printing cards with subjects missing.
        var sheetsPromise = term
            ? ds.getScoreSheets({ classLevel: classLevel, term: term, session: session })
            : Promise.resolve([]);
        sheetsPromise.catch(function() { /* handled at the await */ });

        // 1. Get all students in this class, including those without accounts
        var students = await ds.getClassListWithRoster(classLevel);

        if (students.length === 0) return [];

        // 2. The two bulk reads every generation needs: every result, and every
        //    exam (including soft-deleted ones). Fetched together — they do not
        //    depend on each other — and served from a short-lived cache so that
        //    generating class after class, or re-running the same filter, does
        //    not re-download the whole school each time.
        var snapshot = await snapshotPromise;
        var scoreSheets = await sheetsPromise;
        var allResults = snapshot.results;
        var deletedExamIds = snapshot.deletedExamIds;

        // Exam titles for results whose snapshot is missing one. The exam list
        // above already carries every title, so this is a lookup rather than
        // the per-exam fetch it used to be — that loop pulled whole exams,
        // questions and embedded images included, one request at a time.
        var examTitleCache = snapshot.examTitles;

        var requestedTerm = detectTerm(term);

        // Filter to completed results for students in this class
        var studentIdSet = new Set(students.map(function(s) { return s.id; }));
        var classResults = allResults.filter(function(r) {
            if (!studentIdSet.has(r.studentId)) return false;
            if (r.status !== 'completed') return false;
            if (r.examId && deletedExamIds.has(r.examId)) return false;
            if (!term) return true;

            // 1. Explicit term field on result — exact match required
            if (r.term) {
                var rt = detectTerm(r.term);
                if (rt !== null && requestedTerm !== null) return rt === requestedTerm;
                return r.term.toLowerCase() === term.toLowerCase();
            }

            // 2. Check snapshot title; backfill from lookup if needed
            var title = r.examTitle || '';
            if (!title && r.examId && examTitleCache[r.examId]) {
                title = examTitleCache[r.examId];
                r.examTitle = title; // backfill for subject grouping
            }

            // 3. If the exam title carries a term signature, require it to match
            var examTermNum = detectTerm(title);
            if (examTermNum !== null) {
                return examTermNum === requestedTerm;
            }

            // 4. No term signature anywhere — include by default
            //    (exam titles often don't encode term; filtering them all out would empty the report)
            return true;
        });

        classResults = latestPerExam(classResults);

        // Diagnostic: which exams grade each subject (check DevTools console
        // when a subject total looks doubled — every contributing exam is listed)
        var subjectBreakdown = {};
        classResults.forEach(function(r) {
            var subj = r.examSubject || 'Unknown';
            var label = (r.examTitle || 'untitled') + ' [' + (r.examId || 'no-id') + '] /' + (r.totalPoints || 0) + 'pts';
            if (!subjectBreakdown[subj]) subjectBreakdown[subj] = {};
            subjectBreakdown[subj][label] = (subjectBreakdown[subj][label] || 0) + 1;
        });
        console.log('[ReportCards] Exams grading each subject:', subjectBreakdown);

        // 3. Group results by student, then by subject
        var studentSubjectScores = {};
        students.forEach(function(s) { studentSubjectScores[s.id] = {}; });

        // The same results, kept whole, for putting typed marks beside them.
        var cbtResults = {};
        classResults.forEach(function(r) {
            var mine = cbtResults[r.studentId] = cbtResults[r.studentId] || {};
            (mine[r.examSubject || 'Unknown'] = mine[r.examSubject || 'Unknown'] || []).push(r);
        });

        // CA (continuous assessment) component of a result. Prefer the
        // dedicated CA field entered on the exam results page; fall back to
        // the legacy convention (manual theory score counted as CA) for
        // results saved before the CA input existed.
        function extractCaPoints(r) {
            var flags = (r && r.flags) || {};
            var ca = parseFloat(flags._caScore);
            if (isFinite(ca)) return ca;
            var manual = parseFloat(flags._manualTheoryScore);
            if (isFinite(manual)) return manual;
            var theoryScores = flags._theoryScores;
            if (theoryScores && typeof theoryScores === 'object') {
                var sum = 0;
                Object.keys(theoryScores).forEach(function(k) {
                    var v = parseFloat(theoryScores[k]);
                    if (isFinite(v)) sum += v;
                });
                return sum;
            }
            return 0;
        }

        // The CA component's maximum (the "40" in "CA / 40"). Stored alongside
        // the CA score when the exam was marked; results predating the CA
        // input have neither, and contribute 0 to both.
        function extractCaTotal(r) {
            var flags = (r && r.flags) || {};
            var caTotal = parseFloat(flags._caTotal);
            return isFinite(caTotal) ? caTotal : 0;
        }

        classResults.forEach(function(r) {
            var sid = r.studentId;
            var subject = r.examSubject || 'Unknown';
            if (!studentSubjectScores[sid]) studentSubjectScores[sid] = {};
            if (!studentSubjectScores[sid][subject]) {
                studentSubjectScores[sid][subject] = { scores: [], caScores: [], caTotals: [], totalPoints: [] };
            }
            // result.score is stored as a PERCENTAGE (0–100), not raw marks —
            // convert to raw points against the exam's total so subject sums
            // like "13.5 / 30" stay dimensionally sane (was producing 63/15).
            var rawPoints = ((r.score || 0) / 100) * (r.totalPoints || 0);
            rawPoints = Math.round(rawPoints * 10) / 10;
            // CA can never exceed what was actually scored on the result
            var caPoints = Math.min(extractCaPoints(r), rawPoints);
            studentSubjectScores[sid][subject].scores.push(rawPoints);
            studentSubjectScores[sid][subject].caScores.push(Math.round(caPoints * 10) / 10);
            studentSubjectScores[sid][subject].caTotals.push(extractCaTotal(r));
            studentSubjectScores[sid][subject].totalPoints.push(r.totalPoints || 0);
        });

        // 4. Get attendance stats if available
        var attendanceByStudent = {};
        if (dateRange.start && dateRange.end && typeof ds.getAttendanceStats === 'function') {
            try {
                var attendanceStats = await ds.getAttendanceStats(classLevel, dateRange.start, dateRange.end);
                if (attendanceStats && attendanceStats.students) {
                    attendanceStats.students.forEach(function(s) {
                        attendanceByStudent[s.studentId] = {
                            present: s.present || 0,
                            absent: s.absent || 0,
                            late: s.late || 0,
                            excused: s.excused || 0,
                            totalDays: s.totalDays || 0,
                            attendanceRate: s.attendanceRate || 0
                        };
                    });
                }
            } catch (e) {
                console.warn('[ReportCards] Attendance fetch failed (non-fatal):', e);
            }
        }

        // 5. Build per-student report card data
        var school = ds.getSchoolContext() || {};
        var reportCards = students.map(function(student) {
            var subjectMap = studentSubjectScores[student.id] || {};
            var subjects = Object.keys(subjectMap).map(function(subject) {
                var data = subjectMap[subject];
                var totalScore = data.scores.reduce(function(a, b) { return a + b; }, 0);
                totalScore = Math.round(totalScore * 10) / 10;
                var totalPossible = data.totalPoints.reduce(function(a, b) { return a + b; }, 0);
                var percentage = totalPossible > 0 ? Math.round((totalScore / totalPossible) * 100) : 0;
                var grade = computeGrade(percentage);
                var caScore = (data.caScores || []).reduce(function(a, b) { return a + b; }, 0);
                caScore = Math.round(caScore * 10) / 10;
                var examScore = Math.max(0, Math.round((totalScore - caScore) * 10) / 10);
                // Maxima for the report card's "CA / 40 | Exam / 60" columns.
                // result.totalPoints already includes the CA component, so the
                // exam's own maximum is whatever is left over.
                var caTotal = (data.caTotals || []).reduce(function(a, b) { return a + b; }, 0);
                caTotal = Math.round(caTotal * 10) / 10;
                var examTotal = Math.max(0, Math.round((totalPossible - caTotal) * 10) / 10);
                return {
                    name: subject,
                    score: totalScore,
                    caScore: caScore,
                    caTotal: caTotal,
                    examScore: examScore,
                    examTotal: examTotal,
                    totalPossible: totalPossible,
                    percentage: percentage,
                    grade: grade.letter,
                    gradeLabel: grade.label,
                    examCount: data.scores.length
                };
            });

            applyScoreSheets(subjects, student.id, cbtResults[student.id] || {}, scoreSheets);

            // Sort subjects alphabetically
            subjects.sort(function(a, b) { return a.name.localeCompare(b.name); });

            var totalPercentage = 0;
            if (subjects.length > 0) {
                var sumPct = subjects.reduce(function(acc, s) { return acc + s.percentage; }, 0);
                totalPercentage = Math.round(sumPct / subjects.length);
            }

            return {
                studentId: student.id,
                studentName: student.name,
                classLevel: classLevel,
                term: term,
                session: session,
                schoolVersion: school.schoolVersion || '',
                subjects: subjects,
                totalScore: subjects.reduce(function(acc, s) { return acc + s.score; }, 0),
                averageScore: totalPercentage,
                attendance: attendanceByStudent[student.id] || {},
                teacherRemarks: '',
                principalRemarks: '',
                status: 'draft',
                generatedBy: school.userId || '',
                generatedAt: new Date().toISOString()
            };
        });

        // 6. Compute class positions (rank by average score, highest first)
        var sorted = reportCards.slice().sort(function(a, b) { return b.averageScore - a.averageScore; });
        var classSize = reportCards.length;
        sorted.forEach(function(card, index) {
            // Handle ties — students with the same average get the same position
            if (index > 0 && card.averageScore === sorted[index - 1].averageScore) {
                card.classPosition = sorted[index - 1].classPosition;
            } else {
                card.classPosition = index + 1;
            }
            card.classSize = classSize;
        });

        return reportCards;
    };

    /**
     * Compute letter grade from percentage.
     */
    /**
     * The school's configured grading scale decides this — see
     * reportCardTemplate.js. The letter is stored on the card at generation
     * time, but the renderers ask again from the percentage, so editing the
     * scale corrects cards that are already out.
     *
     * The fallback only applies if the template module failed to load; it
     * mirrors the shipped default scale rather than inventing a second one.
     */
    function computeGrade(percentage) {
        if (typeof ds.gradeForPercentage === 'function') {
            return ds.gradeForPercentage(percentage);
        }
        if (percentage >= 100) return { letter: 'A++', label: 'Outstanding' };
        if (percentage >= 90) return { letter: 'A+', label: 'Excellent' };
        if (percentage >= 80) return { letter: 'A', label: 'Very Good' };
        if (percentage >= 70) return { letter: 'A-', label: 'Good' };
        if (percentage >= 60) return { letter: 'B', label: 'Credit' };
        if (percentage >= 50) return { letter: 'C', label: 'Pass' };
        if (percentage >= 40) return { letter: 'D', label: 'Fair' };
        return { letter: 'E', label: 'Weak' };
    }

    // ================================================================
    // CRUD — save/load/publish report cards
    // ================================================================

    // Find previously saved card(s) for the same student/class/term/session,
    // newest first — regeneration must update in place, not stack duplicates.
    async function findExistingCards(payload) {
        if (_collectionMissing) return null;
        try {
            var f = 'student_id="' + payload.student_id + '" && class_level="' + payload.class_level + '" && term="' + payload.term + '"';
            if (payload.session) f += ' && session="' + payload.session + '"';
            if (payload.school_version) f += ' && school_version="' + payload.school_version + '"';
            var rows = await ds.pb.collection(COLLECTION).getFullList({ filter: f, sort: '-updated' });
            if (!rows || rows.length === 0) return null;
            return { keep: rows[0], extraIds: rows.slice(1).map(function(r) { return r.id; }) };
        } catch (error) {
            if (isMissingCollection(error)) markCollectionMissing();
            else console.warn('[ReportCards] Existing-card lookup failed:', error);
            return null;
        }
    }

    ds.saveReportCard = async function(cardData) {
        var school = ds.getSchoolContext() || {};
        var payload = serializeReportCard(cardData);
        payload.school_version = payload.school_version || school.schoolVersion || '';

        // Skip PocketBase if we already know the collection is missing
        if (!_collectionMissing) {
            try {
                // Upsert: a regenerated card has no id — adopt the stored
                // card's id (and its human-entered remarks) instead of
                // creating a duplicate draft
                if (!cardData.id) {
                    var existing = await findExistingCards(payload);
                    if (existing) {
                        cardData.id = existing.keep.id;
                        if (!payload.teacher_remarks) payload.teacher_remarks = existing.keep.teacher_remarks || '';
                        if (!payload.principal_remarks) payload.principal_remarks = existing.keep.principal_remarks || '';
                        // Sweep older duplicates left by previous generates
                        for (var d = 0; d < existing.extraIds.length; d++) {
                            try { await ds.pb.collection(COLLECTION).delete(existing.extraIds[d]); } catch (e) { /* best effort */ }
                        }
                    }
                }

                if (cardData.id) {
                    var updated = await ds.pb.collection(COLLECTION).update(cardData.id, payload);
                    return mapReportCard(updated);
                }
                var created = await ds.pb.collection(COLLECTION).create(payload);
                return mapReportCard(created);
            } catch (error) {
                if (!isMissingCollection(error)) throw error;
                markCollectionMissing();
            }
        }

        // localStorage fallback
        var localCards = readLocalReportCards();
        var now = new Date().toISOString();

        // Local upsert: match by id, or by student/class/term/session
        var idx = -1;
        if (cardData.id) {
            idx = localCards.findIndex(function(c) { return c.id === cardData.id; });
        }
        if (idx === -1) {
            idx = localCards.findIndex(function(c) {
                return c.student_id === payload.student_id &&
                    c.class_level === payload.class_level &&
                    c.term === payload.term &&
                    (c.session || '') === (payload.session || '');
            });
        }
        if (idx !== -1) {
            if (!payload.teacher_remarks) payload.teacher_remarks = localCards[idx].teacher_remarks || '';
            if (!payload.principal_remarks) payload.principal_remarks = localCards[idx].principal_remarks || '';
            localCards[idx] = { ...localCards[idx], ...payload, updated: now };
            writeLocalReportCards(localCards);
            return mapReportCard(localCards[idx]);
        }

        var localRecord = {
            id: 'rc-local-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
            ...payload,
            created: now,
            updated: now
        };
        localCards.unshift(localRecord);
        writeLocalReportCards(localCards);
        return mapReportCard(localRecord);
    };

    ds.saveReportCards = async function(cardsArray) {
        var saved = 0;
        var failed = 0;
        var results = [];

        for (var i = 0; i < cardsArray.length; i++) {
            try {
                var result = await ds.saveReportCard(cardsArray[i]);
                results.push(result);
                saved++;
            } catch (err) {
                console.warn('[ReportCards] Failed to save card for student ' + (cardsArray[i].studentName || i) + ':', err);
                failed++;
            }
        }

        return { saved: saved, failed: failed, results: results };
    };

    ds.getReportCards = async function(filters) {
        filters = filters || {};
        var school = ds.getSchoolContext() || {};
        var clauses = [];
        var params = {};

        var sv = filters.schoolVersion || school.schoolVersion || '';
        if (sv) {
            clauses.push('school_version = {:sv}');
            params.sv = sv;
        }
        if (filters.classLevel) {
            clauses.push('class_level = {:classLevel}');
            params.classLevel = filters.classLevel;
        }
        if (filters.term) {
            clauses.push('term = {:term}');
            params.term = filters.term;
        }
        if (filters.session) {
            clauses.push('session = {:session}');
            params.session = filters.session;
        }
        if (filters.studentId) {
            clauses.push('student_id = {:studentId}');
            params.studentId = filters.studentId;
        }
        if (filters.status) {
            clauses.push('status = {:status}');
            params.status = filters.status;
        }

        if (!_collectionMissing) {
            try {
                var filter = clauses.length > 0 ? ds.pb.filter(clauses.join(' && '), params) : '';
                var records = await ds.pb.collection(COLLECTION).getFullList({
                    filter: filter,
                    sort: 'student_name'
                });
                return records.map(mapReportCard);
            } catch (error) {
                if (!isMissingCollection(error)) throw error;
                markCollectionMissing();
            }
        }

        // localStorage fallback
        return readLocalReportCards()
            .map(mapReportCard)
            .filter(function(c) { return !sv || c.schoolVersion === sv; })
            .filter(function(c) { return !filters.classLevel || c.classLevel === filters.classLevel; })
            .filter(function(c) { return !filters.term || c.term === filters.term; })
            .filter(function(c) { return !filters.session || c.session === filters.session; })
            .filter(function(c) { return !filters.studentId || c.studentId === filters.studentId; })
            .filter(function(c) { return !filters.status || c.status === filters.status; })
            .sort(function(a, b) { return (a.studentName || '').localeCompare(b.studentName || ''); });
    };

    /**
     * One card by record id — what the printable document page loads from its
     * ?id= parameter. Returns null when the card does not exist.
     */
    ds.getReportCardById = async function(cardId) {
        if (!cardId) return null;

        if (!_collectionMissing) {
            try {
                var record = await ds.pb.collection(COLLECTION).getOne(String(cardId));
                return mapReportCard(record);
            } catch (error) {
                if (error && (error.status === 404 || error.status === 403)) return null;
                if (!isMissingCollection(error)) throw error;
                markCollectionMissing();
            }
        }

        var local = readLocalReportCards()
            .map(mapReportCard)
            .filter(function(c) { return String(c.id) === String(cardId); });
        return local[0] || null;
    };

    ds.publishReportCards = async function(cardIds) {
        var published = 0;
        var failed = 0;
        var now = new Date().toISOString();
        var updatePayload = { status: 'published', published_at: now };

        for (var i = 0; i < cardIds.length; i++) {
            if (!_collectionMissing) {
                try {
                    await ds.pb.collection(COLLECTION).update(cardIds[i], updatePayload);
                    published++;
                    continue;
                } catch (error) {
                    if (isMissingCollection(error)) {
                        markCollectionMissing();
                    } else {
                        console.warn('[ReportCards] Failed to publish card ' + cardIds[i] + ':', error);
                        failed++;
                        continue;
                    }
                }
            }

            // localStorage fallback
            var localCards = readLocalReportCards();
            var idx = localCards.findIndex(function(c) { return c.id === cardIds[i]; });
            if (idx !== -1) {
                localCards[idx].status = 'published';
                localCards[idx].published_at = now;
                localCards[idx].updated = now;
                writeLocalReportCards(localCards);
                published++;
            } else {
                console.warn('[ReportCards] Card not found in local store: ' + cardIds[i]);
                failed++;
            }
        }
        return { published: published, failed: failed };
    };

    ds.deleteReportCard = async function(cardId) {
        if (!cardId) return false;

        if (!_collectionMissing) {
            try {
                await ds.pb.collection(COLLECTION).delete(cardId);
                return true;
            } catch (error) {
                if (!isMissingCollection(error)) throw error;
                markCollectionMissing();
            }
        }

        // localStorage fallback
        var localCards = readLocalReportCards();
        var filtered = localCards.filter(function(c) { return c.id !== cardId; });
        if (filtered.length === localCards.length) return false;
        writeLocalReportCards(filtered);
        return true;
    };

    // ================================================================
    // ACCESS CODES — per-class 6-digit codes for report card access
    // ================================================================

    var ACCESS_CODE_KEY = 'report_cards.access_codes';
    var ACCESS_CODES_SETTING_KEY = 'report_card_access_codes';

    function readAccessCodes() {
        try {
            var raw = localStorage.getItem(ACCESS_CODE_KEY);
            return raw ? JSON.parse(raw) : {};
        } catch (e) {
            return {};
        }
    }

    function writeAccessCodes(codes) {
        localStorage.setItem(ACCESS_CODE_KEY, JSON.stringify(codes));
    }

    function generateCode() {
        var code = '';
        for (var i = 0; i < 6; i++) {
            code += Math.floor(Math.random() * 10);
        }
        return code;
    }

    /**
     * Get all access codes for the current school.
     * Returns { classLevel: code, ... }
     */
    ds.getReportCardAccessCodes = async function() {
        var school = ds.getSchoolContext() || {};
        var sv = school.schoolVersion || 'default';
        var legacy = readAccessCodes()[sv] || {};
        var stored = await ds.getAppSetting(ACCESS_CODES_SETTING_KEY);

        if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
            return stored;
        }

        // Codes created before this change only exist in the admin's browser.
        // When that admin next opens the Codes page, copy them once into the
        // shared, school-scoped store so teachers can use the existing codes.
        var user = ds.getCurrentUser ? ds.getCurrentUser() : null;
        var canMigrate = user && (user.role === 'admin' || user.role === 'super_admin');
        if (legacy && Object.keys(legacy).length && canMigrate && stored !== undefined) {
            try {
                await ds.saveAppSetting(ACCESS_CODES_SETTING_KEY, legacy);
                return legacy;
            } catch (error) {
                console.warn('Could not migrate report-card access codes:', error);
            }
        }

        // Keep the legacy copy as an offline fallback. It is never the source
        // of truth once shared settings are available.
        return legacy;
    };

    /**
     * Generate a new 6-digit code for a specific class.
     * @param {string} classLevel
     * @returns {string} the generated code
     */
    ds.generateReportCardAccessCode = async function(classLevel) {
        var codes = await ds.getReportCardAccessCodes();
        var code = generateCode();
        codes[classLevel] = code;

        await ds.saveAppSetting(ACCESS_CODES_SETTING_KEY, codes);

        // Retain a local copy for offline display, but shared storage above is
        // authoritative and is what makes the code work for every teacher.
        var school = ds.getSchoolContext() || {};
        var sv = school.schoolVersion || 'default';
        var all = readAccessCodes();
        if (!all[sv]) all[sv] = {};
        all[sv] = codes;
        writeAccessCodes(all);
        return code;
    };

    /**
     * Remove an access code for a specific class.
     * @param {string} classLevel
     */
    ds.removeReportCardAccessCode = async function(classLevel) {
        var codes = await ds.getReportCardAccessCodes();
        delete codes[classLevel];
        await ds.saveAppSetting(ACCESS_CODES_SETTING_KEY, codes);

        var school = ds.getSchoolContext() || {};
        var sv = school.schoolVersion || 'default';
        var all = readAccessCodes();
        if (all[sv]) {
            delete all[sv][classLevel];
            writeAccessCodes(all);
        }
    };

    /**
     * Verify an access code for a specific class.
     * @param {string} classLevel
     * @param {string} code
     * @returns {boolean}
     */
    ds.verifyReportCardAccessCode = async function(classLevel, code) {
        var codes = await ds.getReportCardAccessCodes();
        // If no code is set for this class, deny access
        if (!codes[classLevel]) return false;
        return codes[classLevel] === code;
    };

    /**
     * Check if a class has an access code set.
     * @param {string} classLevel
     * @returns {boolean}
     */
    ds.hasReportCardAccessCode = async function(classLevel) {
        var codes = await ds.getReportCardAccessCodes();
        return !!codes[classLevel];
    };

})(window.dataService);
