/**
 * Attendance Dashboard Controller
 * Powers the teacher/admin attendance marking and history views.
 */

(function() {
    'use strict';

    // ---------- helpers ----------
    function _escapeHtml(str) {
        if (!str) return '';
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }

    function _todayISO() {
        const d = new Date();
        const yyyy = d.getFullYear();
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        return `${yyyy}-${mm}-${dd}`;
    }

    function _formatDate(iso) {
        if (!iso) return '';
        const d = new Date(iso + 'T00:00:00');
        return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
    }

    const classesByLevel = window.academicEntities?.getClassesByLevel() || {};

    // Flatten for dropdowns (no "All" option for attendance — must pick a class)
    function _allClasses() {
        const out = [];
        Object.values(classesByLevel).forEach(arr => arr.forEach(c => out.push(c)));
        return out;
    }

    // Statuses supported by the sheet-based marking flow.
    const SUPPORTED_STATUSES = ['present', 'absent', 'ph', 'mtb'];

    // ---------- state ----------
    const state = {
        students: [],       // { id, name, classLevel } — resolved from sheet roster
        attendance: {},     // studentId → { status }
        currentClass: '',
        sheets: [],         // attendance sheets for the current class
        selectedSheet: null,
        currentColumnKey: '',
        currentDate: '',
        saving: false,
        controlsOpen: false // when true, keep selection dropdowns visible even with a full selection
    };

    // ---------- DOM refs (resolved once on init) ----------
    let $classSelect, $sheetSelect, $dateSelect, $studentList, $actionBar, $loadingState, $markView, $historyView;
    let $statPresent, $statAbsent, $statPh, $statMtb, $statUnmarked;
    let $historyClassSelect, $historySubjectSelect, $historyStartDate, $historyEndDate, $historyContent;
    let $registerView;

    function _cacheDom() {
        $classSelect = document.getElementById('class-select');
        $sheetSelect = document.getElementById('sheet-select');
        $dateSelect = document.getElementById('date-select');
        $studentList = document.getElementById('student-list');
        $actionBar = document.getElementById('action-bar');
        $loadingState = document.getElementById('loading-state');
        $markView = document.getElementById('mark-view');
        $historyView = document.getElementById('history-view');
        $statPresent = document.getElementById('stat-present');
        $statAbsent = document.getElementById('stat-absent');
        $statPh = document.getElementById('stat-ph');
        $statMtb = document.getElementById('stat-mtb');
        $statUnmarked = document.getElementById('stat-unmarked');
        $historyClassSelect = document.getElementById('history-class-select');
        $historySubjectSelect = document.getElementById('history-subject-select');
        $registerView = document.getElementById('register-view');
        $historyStartDate = document.getElementById('history-start-date');
        $historyEndDate = document.getElementById('history-end-date');
        $historyContent = document.getElementById('history-content');
    }

    // ---------- populate dropdowns ----------
    function _populateClassDropdowns() {
        const classes = _allClasses();
        const optionsHtml = '<option value="">Select a class...</option>' +
            classes.map(c => `<option value="${_escapeHtml(c.value)}">${_escapeHtml(c.text)}</option>`).join('');
        if ($classSelect) $classSelect.innerHTML = optionsHtml;
        if ($historyClassSelect) $historyClassSelect.innerHTML = optionsHtml;
    }

    // ---------- init ----------
    async function init() {
        _cacheDom();

        // Auth gate — must be teacher or admin
        const user = dataService.getCurrentUser();
        if (!user || (user.role !== 'teacher' && user.role !== 'admin')) {
            window.location.href = '../index.html';
            return;
        }

        // Show user info in sidebar
        const nameEl = document.getElementById('user-name');
        if (nameEl) nameEl.textContent = user.full_name || user.username || 'Teacher';
        const avatarEl = document.getElementById('sidebar-avatar');
        if (avatarEl) avatarEl.textContent = (user.full_name || user.username || 'T').charAt(0).toUpperCase();
        const roleEl = document.querySelector('.sidebar-profile-role');
        if (roleEl) roleEl.textContent = user.role === 'admin' ? 'Admin' : 'Teacher';

        // Populate dropdowns
        _populateClassDropdowns();

        // Default history date range: current month
        const today = _todayISO();
        if ($historyStartDate) $historyStartDate.value = today.slice(0, 8) + '01';
        if ($historyEndDate) $historyEndDate.value = today;

        // Sheets is the landing view, not Mark. A teacher arriving here almost always
        // wants a sheet that already exists; Mark starts empty until a class, sheet and
        // date have all been picked, which made the page look like it had no data.
        // switchView('sheets') also triggers the sheets list to load itself.
        if ($loadingState) $loadingState.style.display = 'none';
        switchView('sheets');
    }

    // ---------- sheets dropdown (populated after class pick) ----------
    async function _loadSheetsForClass() {
        if (!$sheetSelect) return;
        state.sheets = [];
        state.selectedSheet = null;
        state.currentColumnKey = '';
        state.currentDate = '';

        if (!state.currentClass) {
            $sheetSelect.innerHTML = '<option value="">Pick a class first</option>';
            $sheetSelect.disabled = true;
            _populateDateSelect();
            _resetRoster();
            return;
        }

        $sheetSelect.innerHTML = '<option value="">Loading sheets…</option>';
        $sheetSelect.disabled = true;

        try {
            const user = dataService.getCurrentUser();
            const filters = { classLevel: state.currentClass };
            // Teachers see only their own sheets; admins see all.
            if (user && user.role === 'teacher') filters.teacherId = user.id;
            const sheets = await dataService.listAttendanceSheets(filters);
            state.sheets = sheets || [];

            if (!state.sheets.length) {
                $sheetSelect.innerHTML = '<option value="">No sheets for this class — create one in the Sheets tab</option>';
                $sheetSelect.disabled = true;
                _populateDateSelect();
                _resetRoster();
                return;
            }

            const opts = ['<option value="">Select a sheet…</option>'];
            state.sheets.forEach(function(s) {
                const label = _sheetLabel(s);
                opts.push('<option value="' + _escapeHtml(s.id) + '">' + _escapeHtml(label) + '</option>');
            });
            $sheetSelect.innerHTML = opts.join('');
            $sheetSelect.disabled = false;
            _populateDateSelect();
            _resetRoster();
        } catch (error) {
            console.error('[AttendanceDashboard] Sheet load error:', error);
            $sheetSelect.innerHTML = '<option value="">Failed to load sheets</option>';
            $sheetSelect.disabled = true;
        }
    }

    function _sheetLabel(s) {
        if (!s) return '';
        const days = dataService.sheetMeetingDays ? dataService.sheetMeetingDays(s) : '';
        const head = s.kind === 'form'
            ? 'Daily Register'
            : (s.subject || 'Subject') + (days ? ' (' + days + ')' : '');
        const parts = [head];
        if (s.term) parts.push(s.term);
        if (s.session) parts.push(s.session);
        return parts.join(' · ');
    }

    function _populateDateSelect() {
        if (!$dateSelect) return;
        if (!state.selectedSheet) {
            $dateSelect.innerHTML = '<option value="">Pick a sheet first</option>';
            $dateSelect.disabled = true;
            return;
        }
        const cols = Array.isArray(state.selectedSheet.columns) ? state.selectedSheet.columns : [];
        if (!cols.length) {
            $dateSelect.innerHTML = '<option value="">Sheet has no columns</option>';
            $dateSelect.disabled = true;
            return;
        }
        const today = _todayISO();
        let defaultKey = '';
        // Prefer today if it's a column, else the latest column on or before today, else first column.
        const pastOrToday = cols.filter(function(c) { return c.date && c.date <= today; });
        if (pastOrToday.length) defaultKey = pastOrToday[pastOrToday.length - 1].key;
        else defaultKey = cols[0].key;

        const opts = cols.map(function(c) {
            const label = c.date
                ? (_formatDate(c.date) + (c.label && c.label !== c.date ? ' — ' + c.label : ''))
                : (c.label || c.key);
            return '<option value="' + _escapeHtml(c.key) + '" data-date="' + _escapeHtml(c.date || '') + '"' +
                   (c.key === defaultKey ? ' selected' : '') + '>' + _escapeHtml(label) + '</option>';
        });
        $dateSelect.innerHTML = opts.join('');
        $dateSelect.disabled = false;

        // Sync state with the default selection.
        const selectedCol = cols.find(function(c) { return c.key === defaultKey; });
        state.currentColumnKey = defaultKey;
        state.currentDate = selectedCol ? (selectedCol.date || '') : '';
    }

    function _resetRoster() {
        state.students = [];
        state.attendance = {};
        _renderStudentList();
        _renderStats();
    }

    // ---------- load roster + existing marks from the selected sheet ----------
    async function _loadSheetRoster() {
        const sheet = state.selectedSheet;
        const columnKey = state.currentColumnKey;

        if (!sheet || !columnKey) {
            _resetRoster();
            return;
        }

        if ($studentList) {
            $studentList.innerHTML = '<div class="attendance-empty"><p style="color:var(--light-text);">Loading students…</p></div>';
        }

        try {
            const [roster, marks] = await Promise.all([
                dataService.getSheetRoster(sheet),
                dataService.getSheetMarks(sheet.id)
            ]);

            state.students = roster || [];

            state.attendance = {};
            (marks || []).forEach(function(m) {
                if (m.columnKey !== columnKey) return;
                state.attendance[m.studentId] = { status: m.status || '' };
            });
            state.students.forEach(function(s) {
                if (!state.attendance[s.id]) state.attendance[s.id] = { status: '' };
            });

            _renderStudentList();
            _renderStats();
        } catch (error) {
            console.error('[AttendanceDashboard] Sheet roster load error:', error);
            if ($studentList) {
                $studentList.innerHTML = '<div class="attendance-empty"><p style="font-weight:700; color:#e74c3c;">Failed to load students. Please try again.</p></div>';
            }
        }
    }

    // ---------- render student list ----------
    function _renderStudentList() {
        _renderStudentListImpl();
        _applyControlsVisibility();
    }

    function _renderStudentListImpl() {
        if (!$studentList) return;

        if (!state.currentClass) {
            $studentList.innerHTML = `
                <div class="attendance-empty">
                    <div class="attendance-empty-icon">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="48" height="48"><path d="M16 21v-2a4 4 0 00-4-4H5a4 4 0 00-4-4v2"/><circle cx="8.5" cy="7" r="4"/><polyline points="17 11 19 13 23 9"/></svg>
                    </div>
                    <p style="font-weight:700; font-size:1rem; color:var(--text-color);">Select a class to begin</p>
                    <p style="font-size:0.88rem;">Choose a class from the dropdown above to load the sheets you've created for it.</p>
                </div>`;
            if ($actionBar) $actionBar.style.display = 'none';
            return;
        }

        if (!state.selectedSheet) {
            $studentList.innerHTML = `
                <div class="attendance-empty">
                    <div class="attendance-empty-icon">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="48" height="48"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="9" y1="3" x2="9" y2="21"/></svg>
                    </div>
                    <p style="font-weight:700; font-size:1rem; color:var(--text-color);">Choose a sheet</p>
                    <p style="font-size:0.88rem;">Pick one of the sheets you've created for this class — marks saved here will populate that sheet's grid.</p>
                </div>`;
            if ($actionBar) $actionBar.style.display = 'none';
            return;
        }

        if (state.students.length === 0) {
            $studentList.innerHTML = `
                <div class="attendance-empty">
                    <div class="attendance-empty-icon">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="48" height="48"><path d="M16 21v-2a4 4 0 00-4-4H5a4 4 0 00-4-4v2"/><circle cx="8.5" cy="7" r="4"/><polyline points="17 11 19 13 23 9"/></svg>
                    </div>
                    <p style="font-weight:700; font-size:1rem; color:var(--text-color);">No students on this sheet</p>
                    <p style="font-size:0.88rem;">${state.selectedSheet.kind === 'form' ? 'No students are enrolled in this class yet.' : 'No students are registered for this subject. Add students to the sheet or have them register.'}</p>
                </div>`;
            if ($actionBar) $actionBar.style.display = 'none';
            return;
        }

        let html = '';
        state.students.forEach((student, i) => {
            const att = state.attendance[student.id] || { status: '' };

            html += `<div class="attendance-row" data-student-id="${_escapeHtml(student.id)}">
                <span class="attendance-student-index">${i + 1}</span>
                <span class="attendance-student-name">${_escapeHtml(student.name)}</span>
                <div class="status-toggle-group">
                    <button class="status-toggle status-toggle-present${att.status === 'present' ? ' active-present' : ''}" onclick="attendanceDashboard.toggleStatus('${_escapeHtml(student.id)}','present')"><span class="st-full">Present</span><span class="st-short">P</span></button>
                    <button class="status-toggle status-toggle-absent${att.status === 'absent' ? ' active-absent' : ''}" onclick="attendanceDashboard.toggleStatus('${_escapeHtml(student.id)}','absent')"><span class="st-full">Absent</span><span class="st-short">A</span></button>
                    <button class="status-toggle status-toggle-ph${att.status === 'ph' ? ' active-ph' : ''}" onclick="attendanceDashboard.toggleStatus('${_escapeHtml(student.id)}','ph')" title="Public Holiday">PH</button>
                    <button class="status-toggle status-toggle-mtb${att.status === 'mtb' ? ' active-mtb' : ''}" onclick="attendanceDashboard.toggleStatus('${_escapeHtml(student.id)}','mtb')" title="Mid-Term Break">MTB</button>
                </div>
            </div>`;
        });

        $studentList.innerHTML = html;
        if ($actionBar) $actionBar.style.display = 'flex';
    }

    // ---------- controls collapse (declutter once a roster is showing) ----------
    // Once class + sheet + date are all chosen, the selection dropdowns fold
    // away into a slim summary strip so the roster gets the whole screen.
    // Tapping "Change" on the strip re-opens the dropdowns.
    function _applyControlsVisibility() {
        const controls = $markView ? $markView.querySelector('.attendance-controls') : null;
        const summary = document.getElementById('selection-summary');
        if (!controls || !summary) return;

        const fullSelection = !!(state.currentClass && state.selectedSheet && state.currentColumnKey);
        const collapse = fullSelection && !state.controlsOpen;

        controls.style.display = collapse ? 'none' : '';
        summary.style.display = collapse ? 'flex' : 'none';

        if (collapse) {
            const classText = ($classSelect && $classSelect.selectedOptions[0])
                ? $classSelect.selectedOptions[0].text : state.currentClass;
            const sheetDays = (state.selectedSheet && dataService.sheetMeetingDays)
                ? dataService.sheetMeetingDays(state.selectedSheet) : '';
            const sheetText = state.selectedSheet
                ? (state.selectedSheet.subject || (state.selectedSheet.kind === 'form' ? 'Form register' : 'Sheet')) +
                  (sheetDays ? ' (' + sheetDays + ')' : '')
                : '';
            const dateOpt = ($dateSelect && $dateSelect.options[$dateSelect.selectedIndex]) || null;
            const dateText = dateOpt ? dateOpt.text : (state.currentDate || '');
            const titleEl = document.getElementById('sel-summary-title');
            const dateEl = document.getElementById('sel-summary-date');
            if (titleEl) titleEl.textContent = sheetText ? (classText + ' · ' + sheetText) : classText;
            if (dateEl) dateEl.textContent = dateText;
        }
    }

    // Re-open the selection dropdowns from the summary strip
    function showControls() {
        state.controlsOpen = true;
        _applyControlsVisibility();
    }

    // ---------- stats ----------
    function _renderStats() {
        let present = 0, absent = 0, ph = 0, mtb = 0, unmarked = 0;
        state.students.forEach(s => {
            const att = state.attendance[s.id];
            if (!att || !att.status) unmarked++;
            else if (att.status === 'present') present++;
            else if (att.status === 'absent') absent++;
            else if (att.status === 'ph') ph++;
            else if (att.status === 'mtb') mtb++;
        });
        if ($statPresent) $statPresent.textContent = present;
        if ($statAbsent) $statAbsent.textContent = absent;
        if ($statPh) $statPh.textContent = ph;
        if ($statMtb) $statMtb.textContent = mtb;
        if ($statUnmarked) $statUnmarked.textContent = unmarked;
    }

    // ---------- actions ----------
    function toggleStatus(studentId, status) {
        if (SUPPORTED_STATUSES.indexOf(status) === -1) return;
        if (!state.attendance[studentId]) {
            state.attendance[studentId] = { status: '' };
        }
        // Toggle off if same status clicked again
        if (state.attendance[studentId].status === status) {
            state.attendance[studentId].status = '';
        } else {
            state.attendance[studentId].status = status;
        }
        _renderStudentList();
        _renderStats();
    }

    function markAllAs(status) {
        if (SUPPORTED_STATUSES.indexOf(status) === -1) return;
        state.students.forEach(s => {
            if (!state.attendance[s.id]) {
                state.attendance[s.id] = { status: '' };
            }
            state.attendance[s.id].status = status;
        });
        _renderStudentList();
        _renderStats();
    }

    async function saveAttendance() {
        if (state.saving) return;
        if (!state.selectedSheet || !state.currentColumnKey || state.students.length === 0) {
            _showToast('Pick a class, sheet, and date before saving.', 'warning');
            return;
        }

        const user = dataService.getCurrentUser();
        if (!user) return;

        const sheet = state.selectedSheet;
        const columnKey = state.currentColumnKey;
        const date = state.currentDate;
        const markedByName = user.name || user.full_name || user.username || '';

        // Split students into writes (have a status) and clears (unmarked — only need clearing if they previously had a saved mark).
        const toMark = [];
        const toClear = [];
        state.students.forEach(s => {
            const att = state.attendance[s.id];
            if (att && att.status) {
                toMark.push({ studentId: s.id, status: att.status });
            } else {
                // Clear is only needed if there was a saved mark we know about; we'll send clears regardless — the API is a no-op on missing rows.
                toClear.push(s.id);
            }
        });

        if (toMark.length === 0) {
            _showToast('No students have been marked yet.', 'warning');
            return;
        }

        state.saving = true;
        const saveBtn = document.getElementById('save-attendance-btn') ||
            ($actionBar ? $actionBar.querySelector('.btn:last-child') : null);
        if (saveBtn) {
            saveBtn.disabled = true;
            saveBtn.textContent = 'Saving...';
        }
        const saveIconBtn = document.getElementById('save-attendance-topbar');
        if (saveIconBtn) {
            saveIconBtn.disabled = true;
            saveIconBtn.classList.add('saving');
        }

        let saved = 0;
        let failed = 0;
        const errors = [];

        try {
            const markResults = await Promise.all(toMark.map(function(item) {
                return dataService.markSheetCell({
                    sheetId: sheet.id,
                    studentId: item.studentId,
                    columnKey: columnKey,
                    date: date,
                    status: item.status,
                    markedBy: user.id,
                    markedByName: markedByName
                }).then(function() { saved++; })
                  .catch(function(err) { failed++; errors.push(err); });
            }));

            // Clears are best-effort; don't block save success on them.
            await Promise.all(toClear.map(function(sid) {
                return dataService.clearSheetCell(sheet.id, sid, columnKey).catch(function() {});
            }));

            if (failed > 0) {
                console.warn('[Attendance] Partial save failures:', errors);
                _showToast(`Saved ${saved}, failed ${failed}. Check console.`, 'warning');
            } else {
                _showToast(`Attendance saved for ${saved} student${saved !== 1 ? 's' : ''}.`, 'success');
            }
        } catch (error) {
            console.error('[Attendance] Save error:', error);
            _showToast('Failed to save attendance. Please try again.', 'error');
        } finally {
            state.saving = false;
            if (saveBtn) {
                saveBtn.disabled = false;
                saveBtn.textContent = 'Save Attendance';
            }
            if (saveIconBtn) {
                saveIconBtn.disabled = false;
                saveIconBtn.classList.remove('saving');
            }
        }
    }

    // ---------- view switching ----------
    // Label text each view's nav entries carry, in the sidebar and the bottom nav.
    const NAV_LABELS = {
        mark: ['mark attendance', 'mark'],
        history: ['history'],
        register: ['register'],
        sheets: ['sheets']
    };

    function switchView(view) {
        // Update tab active states across every view's tab strip
        document.querySelectorAll('.attendance-tab').forEach(tab => {
            tab.classList.toggle('active', tab.dataset.view === view);
        });

        var $sheetsView = document.getElementById('sheets-view');

        // Topbar save icon (mobile) only makes sense while marking
        var $topbarSave = document.getElementById('save-attendance-topbar');
        if ($topbarSave) $topbarSave.style.display = (view === 'mark') ? '' : 'none';

        if ($markView) $markView.style.display = view === 'mark' ? 'flex' : 'none';
        if ($historyView) $historyView.style.display = view === 'history' ? 'flex' : 'none';
        if ($registerView) $registerView.style.display = view === 'register' ? 'flex' : 'none';
        if ($sheetsView) $sheetsView.style.display = view === 'sheets' ? 'flex' : 'none';

        if (view === 'history') {
            // Carry the class over from Mark, then refresh the subject list for it
            if ($historyClassSelect && state.currentClass && !$historyClassSelect.value) {
                $historyClassSelect.value = state.currentClass;
            }
            onHistoryClassChange();
        } else if (view === 'register') {
            if (window.attendanceSheetsDashboard?.showRegister) {
                window.attendanceSheetsDashboard.showRegister();
            }
        } else if (view === 'sheets') {
            if (window.attendanceSheetsDashboard?.refresh) {
                window.attendanceSheetsDashboard.refresh();
            }
        }

        const labels = NAV_LABELS[view] || [];
        document.querySelectorAll('.sidebar-nav .sidebar-nav-item').forEach(item => {
            const label = item.querySelector('.sidebar-nav-label');
            if (!label) return;
            item.classList.toggle('active', labels.indexOf(label.textContent.trim().toLowerCase()) !== -1);
        });
        document.querySelectorAll('.bottom-nav .bottom-nav-item').forEach(item => {
            const label = item.querySelector('span:last-child');
            if (!label) return;
            item.classList.toggle('active', labels.indexOf(label.textContent.trim().toLowerCase()) !== -1);
        });
    }

    /**
     * Open a sheet straight into the Mark view — what a sheet card's
     * "Mark attendance" button does. Fills class → sheet → date exactly as if the
     * teacher had picked them, so they land on the Present/Absent roster.
     * The date defaults the same way the date dropdown always has: today if the
     * sheet meets today, else the most recent past session, else the first.
     */
    async function openSheetForMarking(sheet) {
        if (!sheet || !sheet.id) return;
        switchView('mark');

        state.currentClass = sheet.classLevel || '';
        if ($classSelect) {
            // A sheet's class can fall outside the configured class list (renamed
            // or retired class). Add it so the dropdown can still show it.
            const hasOption = Array.from($classSelect.options).some(o => o.value === state.currentClass);
            if (!hasOption && state.currentClass) {
                const opt = document.createElement('option');
                opt.value = state.currentClass;
                opt.textContent = state.currentClass;
                $classSelect.appendChild(opt);
            }
            $classSelect.value = state.currentClass;
        }

        await _loadSheetsForClass();

        // Admins opening another teacher's sheet, or a list fetched before the
        // sheet existed — make sure it is selectable.
        if (!state.sheets.some(s => s.id === sheet.id)) {
            state.sheets.unshift(sheet);
            if ($sheetSelect) {
                const opt = document.createElement('option');
                opt.value = sheet.id;
                opt.textContent = _sheetLabel(sheet);
                $sheetSelect.insertBefore(opt, $sheetSelect.options[1] || null);
                $sheetSelect.disabled = false;
            }
        }

        if ($sheetSelect) $sheetSelect.value = sheet.id;
        state.selectedSheet = state.sheets.find(s => s.id === sheet.id) || sheet;
        state.controlsOpen = false;
        _populateDateSelect();
        await _loadSheetRoster();
    }

    // ---------- event handlers ----------
    function onClassChange() {
        if ($classSelect) {
            state.currentClass = $classSelect.value;
        }
        state.controlsOpen = false;
        _loadSheetsForClass();
    }

    function onSheetChange() {
        if (!$sheetSelect) return;
        const sheetId = $sheetSelect.value;
        state.selectedSheet = state.sheets.find(function(s) { return s.id === sheetId; }) || null;
        state.controlsOpen = false;
        _populateDateSelect();
        _loadSheetRoster();
    }

    function onDateChange() {
        if (!$dateSelect) return;
        state.currentColumnKey = $dateSelect.value;
        const opt = $dateSelect.options[$dateSelect.selectedIndex];
        state.currentDate = opt ? (opt.getAttribute('data-date') || '') : '';
        state.controlsOpen = false;
        _loadSheetRoster();
    }

    // Teachers see their own sheets everywhere on this page; admins see all.
    function _teacherFilter() {
        const user = dataService.getCurrentUser();
        return (user && user.role === 'teacher') ? user.id : '';
    }

    async function onHistoryClassChange() {
        await _loadHistorySubjects();
        loadHistory();
    }

    // Subject filter options come from the sheets that exist for the chosen class.
    // "All subjects" is the default; the filter is optional.
    async function _loadHistorySubjects() {
        if (!$historySubjectSelect) return;
        const classLevel = $historyClassSelect ? $historyClassSelect.value : '';
        const previous = $historySubjectSelect.value;
        const allOpt = '<option value="">All subjects</option>';

        if (!classLevel) {
            $historySubjectSelect.innerHTML = allOpt;
            $historySubjectSelect.disabled = true;
            return;
        }

        let sheets = [];
        try {
            const filters = { classLevel };
            const tid = _teacherFilter();
            if (tid) filters.teacherId = tid;
            sheets = (await dataService.listAttendanceSheets(filters)) || [];
        } catch (e) {
            console.warn('[AttendanceDashboard] History subject list failed:', e);
        }

        const subjects = Array.from(new Set(
            sheets.filter(s => s.kind !== 'form' && s.subject).map(s => s.subject)
        )).sort((a, b) => a.localeCompare(b));
        const hasForm = sheets.some(s => s.kind === 'form');

        let html = allOpt + subjects.map(s =>
            `<option value="${_escapeHtml(s)}">${_escapeHtml(s)}</option>`).join('');
        if (hasForm) {
            html += `<option value="${_escapeHtml(dataService.FORM_SUBJECT_KEY)}">Form register</option>`;
        }
        $historySubjectSelect.innerHTML = html;
        $historySubjectSelect.disabled = false;
        // Keep the teacher's subject choice when it still applies to the new class
        if (previous && Array.from($historySubjectSelect.options).some(o => o.value === previous)) {
            $historySubjectSelect.value = previous;
        }
    }

    // ---------- history ----------
    let _historyRequest = 0;

    async function loadHistory() {
        const classLevel = $historyClassSelect ? $historyClassSelect.value : '';
        const subject = $historySubjectSelect ? $historySubjectSelect.value : '';
        const startDate = $historyStartDate ? $historyStartDate.value : '';
        const endDate = $historyEndDate ? $historyEndDate.value : '';

        if (!classLevel || !startDate || !endDate) {
            if ($historyContent) {
                $historyContent.innerHTML = `
                    <div class="attendance-empty">
                        <div class="attendance-empty-icon">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="48" height="48"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
                        </div>
                        <p style="font-weight:700; font-size:1rem; color:var(--text-color);">Select a class and date range</p>
                        <p style="font-size:0.88rem;">Choose a class and date range to view attendance history.</p>
                    </div>`;
            }
            return;
        }

        if (startDate > endDate) {
            if ($historyContent) {
                $historyContent.innerHTML = '<div class="attendance-empty"><p style="font-weight:700; color:var(--text-color);">The From date is after the To date</p></div>';
            }
            return;
        }

        if ($historyContent) {
            $historyContent.innerHTML = '<div class="attendance-empty"><p style="color:var(--light-text);">Loading history...</p></div>';
        }

        // Changing class, subject and dates in quick succession fires several
        // loads; only the latest one may paint.
        const requestId = ++_historyRequest;
        try {
            const summary = await dataService.getClassAttendanceSummary({
                classLevel, subject, startDate, endDate, teacherId: _teacherFilter()
            });
            if (requestId !== _historyRequest) return;
            _renderHistoryTable(summary);
        } catch (error) {
            if (requestId !== _historyRequest) return;
            console.error('[AttendanceDashboard] History load error:', error);
            if ($historyContent) {
                $historyContent.innerHTML = '<div class="attendance-empty"><p style="font-weight:700; color:#e74c3c;">Failed to load history. Please try again.</p></div>';
            }
        }
    }

    function _renderHistoryTable(summary) {
        if (!$historyContent) return;

        const students = (summary && summary.students) || [];
        if (students.length === 0) {
            $historyContent.innerHTML = `
                <div class="attendance-empty">
                    <div class="attendance-empty-icon">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" width="48" height="48"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
                    </div>
                    <p style="font-weight:700; font-size:1rem; color:var(--text-color);">No attendance records found</p>
                    <p style="font-size:0.88rem;">No attendance has been taken on this class's sheets in the selected date range.</p>
                </div>`;
            return;
        }

        let html = `<table class="attendance-history-table">
            <thead>
                <tr>
                    <th>#</th>
                    <th>Student</th>
                    <th>Present</th>
                    <th>Absent</th>
                    <th class="hist-col-break" title="Public holiday">PH</th>
                    <th class="hist-col-break" title="Mid-term break">MTB</th>
                    <th>Rate</th>
                </tr>
            </thead>
            <tbody>`;

        students.forEach((s, i) => {
            const hasRate = s.attendanceRate !== null && s.attendanceRate !== undefined;
            const rate = hasRate ? s.attendanceRate : 0;
            const rateColor = rate >= 80 ? '#27ae60' : rate >= 60 ? '#f39c12' : '#e74c3c';
            html += `<tr>
                <td>${i + 1}</td>
                <td style="font-weight:700;">${_escapeHtml(s.studentName)}</td>
                <td><span class="status-indicator present"></span> ${s.present}</td>
                <td><span class="status-indicator absent"></span> ${s.absent}</td>
                <td class="hist-col-break"><span class="status-indicator ph"></span> ${s.ph}</td>
                <td class="hist-col-break"><span class="status-indicator mtb"></span> ${s.mtb}</td>
                <td>
                    ${hasRate
                        ? `<span style="font-weight:700; color:${rateColor};">${rate}%</span>
                           <span class="attendance-rate-bar"><span class="attendance-rate-fill" style="width:${rate}%; background:${rateColor};"></span></span>`
                        : '<span style="color:var(--light-text);">—</span>'}
                </td>
            </tr>`;
        });

        html += '</tbody></table>';

        // Average over students who had at least one school day in range
        const rated = students.filter(s => s.attendanceRate !== null && s.attendanceRate !== undefined);
        const avgRate = rated.length
            ? Math.round(rated.reduce((sum, s) => sum + s.attendanceRate, 0) / rated.length)
            : null;
        const sessions = summary.sessions || 0;

        html = `<div style="margin-bottom:16px; display:flex; gap:16px; flex-wrap:wrap; align-items:center;">
            <span style="font-weight:700; font-size:0.95rem; color:var(--text-color);">${sessions} session${sessions !== 1 ? 's' : ''} recorded</span>
            <span style="font-size:0.88rem; color:var(--light-text);">${students.length} student${students.length !== 1 ? 's' : ''}</span>
            <span style="font-size:0.88rem; color:var(--light-text);">Avg. attendance: <strong>${avgRate === null ? '—' : avgRate + '%'}</strong></span>
        </div>` + html;

        $historyContent.innerHTML = html;
    }

    // ---------- toast notification ----------
    function _showToast(message, type) {
        // Remove existing toast
        const existing = document.getElementById('attendance-toast');
        if (existing) existing.remove();

        const colors = {
            success: '#27ae60',
            warning: '#f39c12',
            error: '#e74c3c'
        };

        const toast = document.createElement('div');
        toast.id = 'attendance-toast';
        toast.style.cssText = `
            position: fixed; bottom: 80px; left: 50%; transform: translateX(-50%);
            padding: 12px 24px; border-radius: 10px; font-weight: 700; font-size: 0.88rem;
            color: white; background: ${colors[type] || '#333'};
            box-shadow: 0 4px 16px rgba(0,0,0,0.2); z-index: 9999;
            animation: toast-in 0.3s ease;
        `;
        toast.textContent = message;
        document.body.appendChild(toast);

        // Add animation keyframes if not already added
        if (!document.getElementById('toast-keyframes')) {
            const style = document.createElement('style');
            style.id = 'toast-keyframes';
            style.textContent = `@keyframes toast-in { from { opacity:0; transform:translateX(-50%) translateY(10px); } to { opacity:1; transform:translateX(-50%) translateY(0); } }`;
            document.head.appendChild(style);
        }

        setTimeout(() => {
            toast.style.opacity = '0';
            toast.style.transition = 'opacity 0.3s';
            setTimeout(() => toast.remove(), 300);
        }, 3000);
    }

    // ---------- public API ----------
    var _initialized = false;
    function guardedInit() {
        if (_initialized) return;
        _initialized = true;
        init();
    }

    window.attendanceDashboard = {
        init: guardedInit,
        onClassChange,
        onSheetChange,
        onDateChange,
        onHistoryClassChange,
        toggleStatus,
        markAllAs,
        saveAttendance,
        switchView,
        openSheetForMarking,
        showControls,
        loadHistory
    };

    // Auto-init: handles both dynamic loading (readyState complete) and static loading
    if (document.readyState !== 'loading') {
        guardedInit();
    } else {
        document.addEventListener('DOMContentLoaded', guardedInit);
    }

})();
