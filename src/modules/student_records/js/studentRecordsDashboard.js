/**
 * Student Records — admin page.
 *
 * Three views, chosen by the URL hash so the phone's Back button works:
 *   #/                 list of every student on file
 *   #/student/<id>     the student's file: progress, details, documents
 *   #/new, #/edit/<id> the registration-form entry page
 *
 * Data: studentRecordsDataService.js. Chart: studentRecordsChart.js.
 */

(function (global) {
    'use strict';

    // ---------------------------------------------------------------- helpers

    function esc(v) {
        return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }
    function fmtDate(v) {
        if (!v) return '';
        const d = new Date(String(v).slice(0, 10) + 'T00:00:00');
        return isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
    }
    function age(dob) {
        if (!dob) return '';
        const d = new Date(dob + 'T00:00:00');
        if (isNaN(d.getTime())) return '';
        const now = new Date();
        let a = now.getFullYear() - d.getFullYear();
        if (now.getMonth() < d.getMonth() || (now.getMonth() === d.getMonth() && now.getDate() < d.getDate())) a -= 1;
        return a >= 0 ? a + ' yrs' : '';
    }
    function initials(r) {
        return ((r.first_name || '').charAt(0) + (r.surname || '').charAt(0)).toUpperCase() || '?';
    }
    function pct(v) { return v == null ? '—' : (Math.round(v * 10) / 10) + '%'; }
    function ds() { return global.dataService; }

    const ICON = {
        back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>',
        plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="16"/><line x1="8" y1="12" x2="16" y2="12"/></svg>',
        users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 00-3-3.87"/><path d="M16 3.13a4 4 0 010 7.75"/></svg>',
        refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15"/></svg>',
        edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>',
        result: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
        chart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>',
        print: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="6 9 6 2 18 2 18 9"/><path d="M6 18H4a2 2 0 01-2-2v-5a2 2 0 012-2h16a2 2 0 012 2v5a2 2 0 01-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>',
        history: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><polyline points="3 3 3 8 8 8"/><polyline points="12 7 12 12 15 14"/></svg>',
        save: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M19 21H5a2 2 0 01-2-2V5a2 2 0 012-2h11l5 5v11a2 2 0 01-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>',
        saveAdd: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M16 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="8.5" cy="7" r="4"/><line x1="20" y1="8" x2="20" y2="14"/><line x1="23" y1="11" x2="17" y2="11"/></svg>',
        trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>',
        phone: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 16.92v3a2 2 0 01-2.18 2 19.79 19.79 0 01-8.63-3.07 19.5 19.5 0 01-6-6 19.79 19.79 0 01-3.07-8.67A2 2 0 014.11 2h3a2 2 0 012 1.72c.13.96.36 1.9.7 2.81a2 2 0 01-.45 2.11L8.09 9.91a16 16 0 006 6l1.27-1.27a2 2 0 012.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0122 16.92z"/></svg>',
        file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
        x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>'
    };

    const STATUS = {
        active: { label: 'Active', tone: 'good' },
        suspended: { label: 'Suspended', tone: 'warn' },
        graduated: { label: 'Graduated', tone: 'info' },
        withdrawn: { label: 'Withdrawn', tone: 'muted' },
        transferred: { label: 'Transferred out', tone: 'muted' }
    };
    const STATUS_GROUP = {
        active: ['active', 'suspended'],
        graduated: ['graduated'],
        left: ['withdrawn', 'transferred'],
        all: null
    };

    function classOptions() {
        try {
            const list = global.academicEntities?.getAllClasses?.() || [];
            if (list.length) return list.map((c) => ({ value: c.value, label: c.label || c.value }));
        } catch (_) { /* fall through */ }
        return ['Grade 4', 'Grade 5&6', 'JSS1', 'JSS2', 'JSS3', 'SS1', 'SS2', 'SS3'].map((v) => ({ value: v, label: v }));
    }

    // The paper registration form, section by section. `wide` = full row.
    const FORM = [
        {
            id: 'bio', title: 'Student', fields: [
                { name: 'surname', label: 'Surname', required: true },
                { name: 'first_name', label: 'First name', required: true },
                { name: 'other_names', label: 'Other names' },
                { name: 'gender', label: 'Gender', type: 'select', options: [['male', 'Male'], ['female', 'Female']] },
                { name: 'date_of_birth', label: 'Date of birth', type: 'date' },
                { name: 'nationality', label: 'Nationality', placeholder: 'Nigerian' },
                { name: 'state_of_origin', label: 'State of origin' },
                { name: 'lga', label: 'LGA' },
                { name: 'religion', label: 'Religion', type: 'select', options: [['Christianity', 'Christianity'], ['Islam', 'Islam'], ['Other', 'Other']] },
                { name: 'home_address', label: 'Home address', type: 'textarea', wide: true }
            ]
        },
        {
            id: 'admission', title: 'Admission', fields: [
                { name: 'admission_number', label: 'Admission number' },
                { name: 'date_admitted', label: 'Date admitted', type: 'date' },
                { name: 'class_admitted', label: 'Class admitted into', type: 'class' },
                { name: 'current_class', label: 'Current class', type: 'class' },
                { name: 'previous_school', label: 'Previous school' },
                { name: 'previous_class', label: 'Last class there' }
            ]
        },
        {
            id: 'parents', title: 'Parents & guardian', fields: [
                { name: 'father_name', label: "Father's name" },
                { name: 'father_phone', label: "Father's phone", type: 'tel' },
                { name: 'father_email', label: "Father's email", type: 'email' },
                { name: 'father_occupation', label: "Father's occupation" },
                { name: 'mother_name', label: "Mother's name" },
                { name: 'mother_phone', label: "Mother's phone", type: 'tel' },
                { name: 'mother_email', label: "Mother's email", type: 'email' },
                { name: 'mother_occupation', label: "Mother's occupation" },
                { name: 'guardian_name', label: 'Guardian / emergency contact' },
                { name: 'guardian_relationship', label: 'Relationship to student' },
                { name: 'guardian_phone', label: "Guardian's phone", type: 'tel' },
                { name: 'fee_payer', label: 'Who pays the fees', type: 'select', options: [['father', 'Father'], ['mother', 'Mother'], ['guardian', 'Guardian'], ['other', 'Other']] },
                { name: 'guardian_address', label: "Guardian's address", type: 'textarea', wide: true }
            ]
        },
        {
            id: 'medical', title: 'Medical', fields: [
                { name: 'blood_group', label: 'Blood group', type: 'select', options: ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'].map((v) => [v, v]) },
                { name: 'genotype', label: 'Genotype', type: 'select', options: ['AA', 'AS', 'AC', 'SS', 'SC', 'CC'].map((v) => [v, v]) },
                { name: 'allergies', label: 'Allergies', type: 'textarea' },
                { name: 'medical_conditions', label: 'Conditions or disabilities', type: 'textarea' },
                { name: 'doctor_contact', label: 'Doctor or hospital contact', wide: true }
            ]
        },
        {
            id: 'status', title: 'Status & app account', fields: [
                { name: 'status', label: 'Status', type: 'select', options: Object.keys(STATUS).map((k) => [k, STATUS[k].label]), noBlank: true },
                { name: 'status_date', label: 'Status date', type: 'date' },
                { name: 'status_note', label: 'Status note', placeholder: 'e.g. Transferred to Kings College', wide: true },
                { name: 'user', label: 'Linked app account', type: 'account', wide: true },
                { name: 'notes', label: 'Other notes', type: 'textarea', wide: true }
            ]
        }
    ];

    // ----------------------------------------------------------------- state

    const S = {
        records: [],
        accounts: null,          // school student accounts, loaded on demand
        group: 'active',
        cls: '',
        q: '',
        teardown: null,          // chart cleanup
        formDirty: false,
        current: null            // record shown in the file view
    };

    // ------------------------------------------------------------- page bits

    function view() { return document.getElementById('sr-view'); }

    function setActions(items) {
        const bar = document.getElementById('sr-actions');
        if (!bar) return;
        bar.innerHTML = items.map((it, i) =>
            '<button type="button" class="bottom-nav-item' + (it.primary ? ' sr-bar-primary' : '') + (it.desktopOnly ? ' bn-desktop-only' : '') +
            '" data-i="' + i + '" aria-label="' + esc(it.label) + '">' + it.icon + '<span>' + esc(it.label) + '</span></button>'
        ).join('');
        bar.querySelectorAll('[data-i]').forEach((btn) => {
            btn.addEventListener('click', () => items[Number(btn.dataset.i)].run());
        });
    }

    function goBack() {
        if (global.history.length > 1) global.history.back();
        else location.hash = '#/';
    }

    function updateStats() {
        const n = (keys) => S.records.filter((r) => keys.includes(r.status)).length;
        const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
        set('sr-stat-active', n(STATUS_GROUP.active));
        set('sr-stat-graduated', n(STATUS_GROUP.graduated));
        set('sr-stat-left', n(STATUS_GROUP.left));
    }

    // ---------------------------------------------------------------- modal

    function openModal(title, html, onMount) {
        const modal = document.getElementById('sr-modal');
        document.getElementById('sr-modal-title').textContent = title;
        const body = document.getElementById('sr-modal-body');
        body.innerHTML = html;
        modal.hidden = false;
        document.body.classList.add('sr-modal-open');
        if (onMount) onMount(body);
        const first = body.querySelector('input, select, textarea, button');
        if (first) setTimeout(() => first.focus(), 30);
    }
    function closeModal() {
        const modal = document.getElementById('sr-modal');
        if (modal) modal.hidden = true;
        document.body.classList.remove('sr-modal-open');
    }

    // ================================================================= LIST

    function filtered() {
        const keys = STATUS_GROUP[S.group];
        const q = S.q.trim().toLowerCase();
        const digits = q.replace(/\D/g, '');
        return S.records.filter((r) => {
            if (keys && !keys.includes(r.status)) return false;
            if (S.cls && r.current_class !== S.cls) return false;
            if (!q) return true;
            const hay = (r.fullName + ' ' + (r.admission_number || '')).toLowerCase();
            if (hay.includes(q)) return true;
            if (digits.length >= 4) {
                return [r.father_phone, r.mother_phone, r.guardian_phone].some((p) => String(p || '').replace(/\D/g, '').includes(digits));
            }
            return false;
        });
    }

    function showList() {
        teardownChart();
        document.title = 'Student Records';
        const counts = {};
        Object.keys(STATUS_GROUP).forEach((g) => {
            const keys = STATUS_GROUP[g];
            counts[g] = keys ? S.records.filter((r) => keys.includes(r.status)).length : S.records.length;
        });
        const classes = classOptions();
        const usedClasses = new Set(S.records.map((r) => r.current_class).filter(Boolean));
        const classList = classes.filter((c) => usedClasses.has(c.value));
        usedClasses.forEach((v) => { if (!classList.some((c) => c.value === v)) classList.push({ value: v, label: v }); });

        view().innerHTML = `
            <header class="sr-page-head">
                <span class="sr-eyebrow">Administration</span>
                <h1 class="sr-page-title">Student Records</h1>
                <p class="sr-page-sub">The school's file on every student: what's on the registration form, their parents, medical notes and documents, and how they have done term by term.</p>
            </header>

            <div class="sr-toolbar">
                <div class="sr-tabs" role="tablist" aria-label="Filter by status">
                    ${[['active', 'Active'], ['graduated', 'Graduated'], ['left', 'Left'], ['all', 'All']].map(([g, label]) =>
                        `<button type="button" role="tab" class="sr-tab${S.group === g ? ' active' : ''}" data-group="${g}" aria-selected="${S.group === g}">${label} <span class="sr-tab-count">${counts[g]}</span></button>`).join('')}
                </div>
                <div class="sr-list-search">
                    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="8"/><path d="M21 21l-4.35-4.35"/></svg>
                    <input type="search" id="sr-search-inline" placeholder="Name, admission no. or phone" aria-label="Search students" autocomplete="off" value="${esc(S.q || '')}">
                </div>
                <select class="sr-select" id="sr-class-filter" aria-label="Filter by class">
                    <option value="">All classes</option>
                    ${classList.map((c) => `<option value="${esc(c.value)}"${S.cls === c.value ? ' selected' : ''}>${esc(c.label)}</option>`).join('')}
                </select>
            </div>

            <div id="sr-accounts-hint"></div>

            <section class="sr-section">
                <div class="sr-section-head">
                    <span class="sr-section-title">Students</span>
                    <span class="sr-section-meta" id="sr-list-meta"></span>
                </div>
                <div id="sr-list"></div>
            </section>`;

        view().querySelectorAll('[data-group]').forEach((b) => b.addEventListener('click', () => { S.group = b.dataset.group; showList(); }));
        document.getElementById('sr-class-filter').addEventListener('change', (e) => { S.cls = e.target.value; renderRows(); });
        // Phones hide the topbar search, so the list carries its own; the two stay in step.
        const inline = document.getElementById('sr-search-inline');
        inline.addEventListener('input', () => {
            S.q = inline.value;
            const top = document.getElementById('sr-search');
            if (top) top.value = inline.value;
            renderRows();
        });
        renderRows();
        renderAccountsHint();

        setActions([
            { label: 'Back', icon: ICON.back, run: () => Utils.goBack() },
            { label: 'Add Student', icon: ICON.plus, run: () => { location.hash = '#/new'; }, primary: true },
            { label: 'From App Accounts', icon: ICON.users, run: openCreateFromAccounts },
            { label: 'Refresh', icon: ICON.refresh, run: () => reload(true) }
        ]);
    }

    function renderRows() {
        const list = filtered();
        const meta = document.getElementById('sr-list-meta');
        if (meta) meta.textContent = list.length + ' student' + (list.length === 1 ? '' : 's');
        const box = document.getElementById('sr-list');
        if (!box) return;

        if (!S.records.length) {
            box.innerHTML = `
                <div class="sr-empty">
                    <h3>No student records yet</h3>
                    <p>Add each student from their registration form, or start with every student who already has an account on the app and fill in the rest later.</p>
                    <div class="sr-empty-actions">
                        <button type="button" class="sr-btn primary" onclick="location.hash='#/new'">${ICON.plus} Add Student</button>
                        <button type="button" class="sr-btn secondary" data-act="from-accounts">${ICON.users} From App Accounts</button>
                    </div>
                </div>`;
            box.querySelector('[data-act="from-accounts"]').addEventListener('click', openCreateFromAccounts);
            return;
        }
        if (!list.length) {
            box.innerHTML = '<div class="sr-empty sr-empty-small"><p>No students match. Try another tab, class or search.</p></div>';
            return;
        }

        box.innerHTML = `
            <div class="sr-table" role="table" aria-label="Students">
                <div class="sr-tr sr-th" role="row">
                    <span role="columnheader">Name</span>
                    <span role="columnheader">Class</span>
                    <span role="columnheader">Admission no.</span>
                    <span role="columnheader">Status</span>
                    <span role="columnheader" class="sr-col-actions">Actions</span>
                </div>
                ${list.map((r) => {
                    const st = STATUS[r.status] || STATUS.active;
                    return `
                    <div class="sr-tr sr-row" role="row" tabindex="0" data-id="${esc(r.id)}">
                        <span class="sr-cell-name" role="cell">
                            <span class="sr-avatar" data-photo="${r.photo ? esc(r.id) : ''}">${esc(initials(r))}</span>
                            <span class="sr-name-text"><strong>${esc(r.fullName)}</strong>${r.user ? '' : '<small class="sr-unlinked">No app account linked</small>'}</span>
                        </span>
                        <span role="cell" class="sr-cell-class">${esc(r.current_class || '—')}</span>
                        <span role="cell" class="sr-cell-adm">${esc(r.admission_number || '—')}</span>
                        <span role="cell" class="sr-cell-status"><span class="sr-badge ${st.tone}">${st.label}</span></span>
                        <span role="cell" class="sr-col-actions">
                            <button type="button" class="sr-icon-btn" data-act="result" title="Generate result" aria-label="Generate result for ${esc(r.fullName)}">${ICON.result}</button>
                            <button type="button" class="sr-icon-btn" data-act="progress" title="Progress chart" aria-label="Progress chart for ${esc(r.fullName)}">${ICON.chart}</button>
                        </span>
                    </div>`;
                }).join('')}
            </div>`;

        box.querySelectorAll('.sr-row').forEach((row) => {
            const id = row.dataset.id;
            row.addEventListener('click', (e) => {
                const act = e.target.closest('[data-act]');
                if (act && act.dataset.act === 'result') { e.stopPropagation(); openGenerateResult(S.records.find((r) => r.id === id)); return; }
                location.hash = '#/student/' + id;
            });
            row.addEventListener('keydown', (e) => { if (e.key === 'Enter') location.hash = '#/student/' + id; });
        });
        loadAvatars(box);
    }

    async function loadAvatars(root) {
        const nodes = Array.from(root.querySelectorAll('[data-photo]')).filter((n) => n.dataset.photo);
        if (!nodes.length) return;
        let token = '';
        try { token = await ds().getStudentRecordFileToken(); } catch (_) { return; }
        nodes.forEach((n) => {
            const rec = S.records.find((r) => r.id === n.dataset.photo) || (S.current && S.current.id === n.dataset.photo ? S.current : null);
            if (!rec || !rec.photo) return;
            const img = new Image();
            img.alt = '';
            img.onload = () => { n.textContent = ''; n.appendChild(img); };
            img.src = ds().studentRecordFileUrl(rec, rec.photo, token, '160x160');
        });
    }

    async function renderAccountsHint() {
        const box = document.getElementById('sr-accounts-hint');
        if (!box) return;
        try {
            const missing = await accountsWithoutRecord();
            if (!missing.length || !document.getElementById('sr-accounts-hint')) return;
            box.innerHTML = `
                <div class="sr-hint">
                    <span>${ICON.users}</span>
                    <p><strong>${missing.length} student${missing.length === 1 ? '' : 's'} on the app ${missing.length === 1 ? 'has' : 'have'} no record yet.</strong> Create their records in one go, then add details from each paper form.</p>
                    <button type="button" class="ghost-cta" style="--cta-color: var(--primary);">Create records</button>
                </div>`;
            box.querySelector('button').addEventListener('click', openCreateFromAccounts);
        } catch (_) { /* hint is optional */ }
    }

    async function loadAccounts(force) {
        if (!S.accounts || force) S.accounts = await ds().listSchoolStudentAccounts();
        return S.accounts;
    }
    async function accountsWithoutRecord() {
        const accounts = await loadAccounts();
        const linked = new Set(S.records.map((r) => r.user).filter(Boolean));
        return accounts.filter((a) => !linked.has(a.userId));
    }

    async function openCreateFromAccounts() {
        let missing = [];
        try { missing = await accountsWithoutRecord(); } catch (err) {
            Utils.showAlert('Could not load accounts', err.message || 'Please try again.');
            return;
        }
        if (!missing.length) {
            openModal('Create from app accounts', '<p class="sr-modal-text">Every student account on the app already has a record. New students who sign up later will show here.</p><div class="sr-modal-actions"><button type="button" class="sr-btn primary" data-close>OK</button></div>',
                (body) => body.querySelector('[data-close]').addEventListener('click', closeModal));
            return;
        }
        const preview = missing.slice(0, 8).map((a) => `<li><span>${esc(a.name)}</span><span class="sr-muted">${esc(a.classLevel || 'No class')}${a.formerStudent ? ' · former' : ''}</span></li>`).join('');
        openModal('Create from app accounts', `
            <p class="sr-modal-text">This creates a record for each of the <strong>${missing.length}</strong> student${missing.length === 1 ? '' : 's'} who ${missing.length === 1 ? 'has' : 'have'} an app account but no record yet, with their name and class filled in and the account linked. Their progress chart works straight away; the rest of the form can be filled in later.</p>
            <ul class="sr-preview-list">${preview}${missing.length > 8 ? `<li class="sr-muted">…and ${missing.length - 8} more</li>` : ''}</ul>
            <div class="sr-progress" hidden><div class="sr-progress-bar"><span></span></div><span class="sr-progress-text"></span></div>
            <div class="sr-modal-actions">
                <button type="button" class="sr-btn secondary" data-close>Cancel</button>
                <button type="button" class="sr-btn primary" data-go>Create ${missing.length} record${missing.length === 1 ? '' : 's'}</button>
            </div>`, (body) => {
            body.querySelector('[data-close]').addEventListener('click', closeModal);
            body.querySelector('[data-go]').addEventListener('click', async (e) => {
                e.target.disabled = true;
                body.querySelector('[data-close]').disabled = true;
                const prog = body.querySelector('.sr-progress');
                prog.hidden = false;
                const res = await ds().createRecordsFromAccounts(missing, (done, total) => {
                    prog.querySelector('span span, .sr-progress-bar span').style.width = Math.round(done / total * 100) + '%';
                    prog.querySelector('.sr-progress-text').textContent = done + ' of ' + total;
                });
                closeModal();
                await reload(true);
                if (res.failed.length) {
                    Utils.showAlert('Some records were not created', res.made + ' created.\n\nNot created:\n' + res.failed.slice(0, 8).join('\n'));
                } else {
                    Utils.showToast(res.made + ' record' + (res.made === 1 ? '' : 's') + ' created', 'success');
                }
            });
        });
    }

    // =========================================================== STUDENT FILE

    function teardownChart() {
        if (S.teardown) { S.teardown(); S.teardown = null; }
    }

    async function showFile(id, tab) {
        teardownChart();
        tab = tab || 'progress';
        view().innerHTML = '<div class="sr-loading">Opening student file…</div>';
        let rec;
        try { rec = await ds().getStudentRecord(id); } catch (err) {
            view().innerHTML = '<div class="sr-empty"><h3>Record not found</h3><p>It may have been deleted, or it belongs to another school.</p></div>';
            setActions([{ label: 'Back', icon: ICON.back, run: goBack }]);
            return;
        }
        S.current = rec;
        document.title = rec.fullName + ' · Student Records';
        const st = STATUS[rec.status] || STATUS.active;

        const facts = [
            rec.current_class && ['Class', rec.current_class],
            rec.admission_number && ['Admission no.', rec.admission_number],
            rec.date_admitted && ['Admitted', fmtDate(rec.date_admitted)],
            rec.date_of_birth && ['Age', age(rec.date_of_birth)]
        ].filter(Boolean);

        view().innerHTML = `
            <header class="sr-file-head">
                <span class="sr-avatar sr-avatar-lg" data-photo="${rec.photo ? esc(rec.id) : ''}">${esc(initials(rec))}</span>
                <div class="sr-file-id">
                    <span class="sr-eyebrow">Student file</span>
                    <h1 class="sr-page-title">${esc(rec.fullName)}</h1>
                    <div class="sr-file-facts">
                        <span class="sr-badge ${st.tone}">${st.label}</span>
                        ${facts.map(([k, v]) => `<span><span class="sr-muted">${esc(k)}</span> ${esc(v)}</span>`).join('')}
                    </div>
                </div>
            </header>
            ${rec.user ? '' : '<div class="sr-hint sr-hint-warn"><span>' + ICON.users + '</span><p><strong>No app account linked.</strong> Results, attendance and fees come from the student\'s app account. Link one under <em>Edit → Status &amp; app account</em>, or add past terms by hand.</p></div>'}
            <div class="sr-tabs sr-file-tabs" role="tablist">
                ${[['progress', 'Progress'], ['details', 'Details'], ['documents', 'Documents']].map(([t, label]) =>
                    `<button type="button" role="tab" class="sr-tab${tab === t ? ' active' : ''}" data-tab="${t}" aria-selected="${tab === t}">${label}</button>`).join('')}
            </div>
            <div id="sr-file-body"></div>`;

        view().querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => {
            history.replaceState(null, '', '#/student/' + rec.id + (b.dataset.tab === 'progress' ? '' : '/' + b.dataset.tab));
            showFile(rec.id, b.dataset.tab);
        }));
        loadAvatars(view());

        setActions([
            { label: 'Back', icon: ICON.back, run: goBack },
            { label: 'Edit', icon: ICON.edit, run: () => { location.hash = '#/edit/' + rec.id; } },
            { label: 'Generate Result', icon: ICON.result, run: () => openGenerateResult(rec), primary: true },
            { label: 'Progress Report', icon: ICON.print, run: () => printProgress(rec) },
            { label: 'Add Past Term', icon: ICON.history, run: () => openPastTerm(rec), desktopOnly: true }
        ]);

        const body = document.getElementById('sr-file-body');
        if (tab === 'details') renderDetails(body, rec);
        else if (tab === 'documents') renderDocuments(body, rec);
        else await renderProgress(body, rec);
    }

    async function renderProgress(body, rec) {
        body.innerHTML = '<div class="sr-loading">Gathering results, attendance and fees…</div>';
        let timeline;
        try { timeline = await ds().getStudentTimeline(rec); } catch (err) {
            body.innerHTML = '<div class="sr-empty sr-empty-small"><p>Could not load this student\'s results: ' + esc(err.message || 'unknown error') + '</p></div>';
            return;
        }
        if (!S.current || S.current.id !== rec.id) return; // navigated away
        S.timeline = timeline.rows;
        const rows = timeline.rows;
        const scored = rows.filter((r) => r.averageScore != null);
        const latest = scored[scored.length - 1];
        const prev = scored[scored.length - 2];
        const change = latest && prev ? Math.round((latest.averageScore - prev.averageScore) * 10) / 10 : null;
        const att = rows.filter((r) => r.attendanceRate != null);
        const latestAtt = att[att.length - 1];

        body.innerHTML = `
            <div class="sr-stats">
                <div class="sr-stat"><span class="sr-stat-label">Latest average</span><strong class="sr-stat-value">${latest ? pct(latest.averageScore) : '—'}</strong>
                    <span class="sr-stat-sub">${latest ? esc(latest.term + ', ' + (latest.session || '')) : 'No results yet'}${change != null ? ` · <span class="${change >= 0 ? 'sr-up' : 'sr-down'}">${change >= 0 ? '▲' : '▼'} ${Math.abs(change)} pts</span>` : ''}</span></div>
                <div class="sr-stat"><span class="sr-stat-label">Latest position</span><strong class="sr-stat-value">${latest && latest.classPosition ? StudentProgressChart.ordinal(latest.classPosition) : '—'}</strong>
                    <span class="sr-stat-sub">${latest && latest.classSize ? 'of ' + latest.classSize + ' in ' + esc(latest.classLevel || 'class') : '&nbsp;'}</span></div>
                <div class="sr-stat"><span class="sr-stat-label">Attendance</span><strong class="sr-stat-value">${latestAtt ? pct(latestAtt.attendanceRate) : '—'}</strong>
                    <span class="sr-stat-sub">${latestAtt ? esc(latestAtt.term + ', ' + (latestAtt.session || '')) : 'Not recorded'}</span></div>
                <div class="sr-stat"><span class="sr-stat-label">Terms on record</span><strong class="sr-stat-value">${rows.length}</strong>
                    <span class="sr-stat-sub">${rows.length ? esc((rows[0].session || '') + ' – ' + (rows[rows.length - 1].session || '')) : '&nbsp;'}</span></div>
            </div>

            <section class="sr-section">
                <div class="sr-section-head"><span class="sr-section-title">Progress since admission</span></div>
                <div class="sr-chart" id="sr-chart"></div>
            </section>

            <section class="sr-section">
                <div class="sr-section-head">
                    <span class="sr-section-title">Term by term</span>
                    <button type="button" class="ghost-cta" data-act="add-past" style="--cta-color: var(--primary);">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="16"/><line x1="8" y1="12" x2="16" y2="12"/></svg>
                        Add past term
                    </button>
                </div>
                ${termTable(rows)}
                <p class="sr-footnote">Results and attendance come from Report Cards and the attendance registers${timeline.sources.fees ? ', fees from Fee Payments' : ''}. Terms marked <span class="sr-chip">typed in</span> were entered by hand from older paper results.</p>
            </section>`;

        S.teardown = StudentProgressChart.mount(document.getElementById('sr-chart'), rows);
        body.querySelector('[data-act="add-past"]').addEventListener('click', () => openPastTerm(rec));
        body.querySelectorAll('[data-edit-past]').forEach((b) => b.addEventListener('click', () => {
            const row = rows.find((r) => r.manualId === b.dataset.editPast);
            openPastTerm(rec, row);
        }));
        body.querySelectorAll('[data-del-past]').forEach((b) => b.addEventListener('click', async () => {
            const ok = await Utils.showConfirm('Delete this past term?', 'The typed-in result for this term will be removed from the student\'s file.');
            if (!ok) return;
            try { await ds().deleteStudentTermHistory(b.dataset.delPast); showFile(rec.id); } catch (err) { Utils.showAlert('Could not delete', err.message || 'Please try again.'); }
        }));
        body.querySelectorAll('[data-open-card]').forEach((b) => b.addEventListener('click', () => {
            global.open('report-card-print.html?id=' + encodeURIComponent(b.dataset.openCard), '_blank', 'noopener');
        }));
    }

    function feeCell(f) {
        if (!f) return '<span class="sr-muted">—</span>';
        if (f.confirmed) return '<span class="sr-badge good">Paid' + (f.pending ? ' · ' + f.pending + ' pending' : '') + '</span>';
        if (f.pending) return '<span class="sr-badge warn">Pending</span>';
        return '<span class="sr-badge danger">Rejected</span>';
    }

    function termTable(rows) {
        if (!rows.length) {
            return '<div class="sr-empty sr-empty-small"><p>No terms yet. Report cards will appear here once they are generated, and you can add older terms by hand.</p></div>';
        }
        return `
            <div class="sr-table sr-terms" role="table" aria-label="Results by term">
                <div class="sr-tr sr-th" role="row">
                    <span role="columnheader">Term</span>
                    <span role="columnheader">Class</span>
                    <span role="columnheader" class="num">Average</span>
                    <span role="columnheader" class="num">Total</span>
                    <span role="columnheader" class="num">Position</span>
                    <span role="columnheader" class="num">Attendance</span>
                    <span role="columnheader">Fees</span>
                    <span role="columnheader" class="sr-col-actions">Result</span>
                </div>
                ${rows.slice().reverse().map((r) => `
                <div class="sr-tr" role="row">
                    <span role="cell" class="sr-term-name"><strong>${esc(r.term)}</strong> <span class="sr-muted">${esc(r.session || 'Session not set')}</span>${r.source === 'manual' ? ' <span class="sr-chip">typed in</span>' : ''}</span>
                    <span role="cell" data-label="Class">${esc(r.classLevel || '—')}</span>
                    <span role="cell" class="num" data-label="Average"><strong>${pct(r.averageScore)}</strong></span>
                    <span role="cell" class="num" data-label="Total">${r.totalScore ? esc(r.totalScore) : '—'}</span>
                    <span role="cell" class="num" data-label="Position">${r.classPosition ? StudentProgressChart.ordinal(r.classPosition) + (r.classSize ? ' / ' + r.classSize : '') : '—'}</span>
                    <span role="cell" class="num" data-label="Attendance">${pct(r.attendanceRate)}</span>
                    <span role="cell" data-label="Fees">${feeCell(r.fees)}</span>
                    <span role="cell" class="sr-col-actions">
                        ${r.reportCardId ? `<button type="button" class="ghost-cta" data-open-card="${esc(r.reportCardId)}" style="--cta-color: var(--primary);">${ICON.result} View</button>` : ''}
                        ${r.source === 'manual' ? `<button type="button" class="sr-icon-btn" data-edit-past="${esc(r.manualId)}" title="Edit typed-in term" aria-label="Edit">${ICON.edit}</button><button type="button" class="sr-icon-btn danger" data-del-past="${esc(r.manualId)}" title="Delete typed-in term" aria-label="Delete">${ICON.trash}</button>` : ''}
                    </span>
                </div>`).join('')}
            </div>`;
    }

    function renderDetails(body, rec) {
        const show = (v) => v ? esc(v) : '<span class="sr-muted">—</span>';
        const val = (f) => {
            const v = rec[f.name];
            if (f.type === 'date') return show(fmtDate(v));
            if (f.type === 'select') { const o = (f.options || []).find((x) => x[0] === v); return show(o ? o[1] : v); }
            if (f.type === 'tel' && v) return `<a class="sr-tel" href="tel:${esc(String(v).replace(/[^\d+]/g, ''))}">${ICON.phone}${esc(v)}</a>`;
            if (f.type === 'email' && v) return `<a href="mailto:${esc(v)}">${esc(v)}</a>`;
            if (f.type === 'account') {
                if (!v) return show('');
                const acc = (S.accounts || []).find((a) => a.userId === v);
                return acc ? esc(acc.name) + ' <span class="sr-muted">(' + esc(acc.classLevel || 'no class') + ')</span>' : 'Linked';
            }
            return show(v);
        };
        body.innerHTML = FORM.map((sec) => `
            <section class="sr-section">
                <div class="sr-section-head"><span class="sr-section-title">${esc(sec.title)}</span></div>
                <dl class="sr-dl">
                    ${sec.fields.map((f) => `<div class="${f.wide ? 'wide' : ''}"><dt>${esc(f.label)}</dt><dd>${f.name === 'status' ? esc((STATUS[rec.status] || {}).label || rec.status) : val(f)}</dd></div>`).join('')}
                </dl>
            </section>`).join('') +
            `<p class="sr-footnote">Record created${rec.created_by_name ? ' by ' + esc(rec.created_by_name) : ''} on ${esc(fmtDate(rec.created))}; last changed ${esc(fmtDate(rec.updated))}.</p>`;
        if (rec.user && !S.accounts) loadAccounts().then(() => { if (S.current && S.current.id === rec.id) renderDetails(body, rec); }).catch(() => {});
    }

    async function renderDocuments(body, rec) {
        if (!rec.documents.length) {
            body.innerHTML = '<div class="sr-empty sr-empty-small"><p>No documents yet. Scan or photograph the registration form, birth certificate or transfer letter and add them under <em>Edit → Photo &amp; documents</em>.</p></div>';
            return;
        }
        body.innerHTML = '<div class="sr-loading">Loading documents…</div>';
        let token = '';
        try { token = await ds().getStudentRecordFileToken(); } catch (_) { /* links will fail visibly */ }
        body.innerHTML = `<div class="sr-doc-grid">${rec.documents.map((name) => {
            const isPdf = /\.pdf$/i.test(name);
            const url = ds().studentRecordFileUrl(rec, name, token);
            const thumb = isPdf ? '' : ds().studentRecordFileUrl(rec, name, token, '400x0');
            return `<a class="sr-doc" href="${esc(url)}" target="_blank" rel="noopener">
                ${isPdf ? `<span class="sr-doc-icon">${ICON.file}<em>PDF</em></span>` : `<img src="${esc(thumb)}" alt="" loading="lazy">`}
                <span class="sr-doc-name">${esc(name.replace(/_[a-z0-9]{10}(\.[a-z0-9]+)$/i, '$1'))}</span>
            </a>`;
        }).join('')}</div>`;
    }

    // ------------------------------------------------- Generate Result modal

    async function openGenerateResult(rec) {
        if (!rec) return;
        openModal('Generate result · ' + rec.fullName, '<div class="sr-loading">Finding this student\'s results…</div>');
        let rows = [];
        try { rows = (await ds().getStudentTimeline(rec)).rows; } catch (_) { rows = []; }
        const withCards = rows.filter((r) => r.reportCardId).reverse();
        const typed = rows.filter((r) => r.source === 'manual' && !r.reportCardId);
        const body = document.getElementById('sr-modal-body');
        if (!withCards.length) {
            body.innerHTML = `
                <p class="sr-modal-text">${rec.user ? 'There are no report cards for this student yet.' : 'This record isn\'t linked to an app account, so it has no report cards.'} Report cards are generated for a whole class in <strong>Report Cards</strong>; once one exists for this student, it can be printed from here.</p>
                ${typed.length ? '<p class="sr-modal-text sr-muted">Typed-in past terms are shown on the Progress tab and in the Progress Report, but have no printable result sheet.</p>' : ''}
                <div class="sr-modal-actions">
                    <button type="button" class="sr-btn secondary" data-close>Close</button>
                    <a class="sr-btn primary" href="report-cards.html">Open Report Cards</a>
                </div>`;
        } else {
            body.innerHTML = `
                <p class="sr-modal-text">Choose the term. The result opens as the school's report card, ready to print or save as PDF.</p>
                <label class="sr-label" for="sr-gen-term">Term</label>
                <select class="sr-input" id="sr-gen-term">
                    ${withCards.map((r) => `<option value="${esc(r.reportCardId)}">${esc(r.term + ', ' + (r.session || 'session not set') + (r.classLevel ? ' · ' + r.classLevel : '') + (r.reportCardStatus && r.reportCardStatus !== 'published' ? ' (draft)' : ''))}</option>`).join('')}
                </select>
                <div class="sr-modal-actions">
                    <button type="button" class="sr-btn secondary" data-act="view">View</button>
                    <button type="button" class="sr-btn primary" data-act="print">${ICON.print} Print result</button>
                </div>`;
            const pick = () => encodeURIComponent(body.querySelector('#sr-gen-term').value);
            body.querySelector('[data-act="view"]').addEventListener('click', () => { global.open('report-card-print.html?id=' + pick(), '_blank', 'noopener'); closeModal(); });
            body.querySelector('[data-act="print"]').addEventListener('click', () => { global.open('report-card-print.html?id=' + pick() + '&print=1', '_blank', 'noopener'); closeModal(); });
        }
        const close = body.querySelector('[data-close]');
        if (close) close.addEventListener('click', closeModal);
    }

    // ------------------------------------------------------ Progress Report

    function printProgress(rec) {
        const go = () => {
            document.body.classList.add('sr-printing');
            // Paper is white: print in the light theme whatever the screen uses.
            const theme = document.documentElement.getAttribute('data-theme');
            document.documentElement.setAttribute('data-theme', 'light');
            const title = document.title;
            document.title = rec.fullName + ' — Progress Report';
            const done = () => {
                document.body.classList.remove('sr-printing');
                document.documentElement.setAttribute('data-theme', theme || 'light');
                document.title = title;
                global.removeEventListener('afterprint', done);
            };
            global.addEventListener('afterprint', done);
            setTimeout(() => global.print(), 150);
        };
        if (!document.getElementById('sr-chart')) {
            history.replaceState(null, '', '#/student/' + rec.id);
            showFile(rec.id, 'progress').then(() => setTimeout(go, 300));
        } else {
            go();
        }
    }

    // ------------------------------------------------------- Past term modal

    function openPastTerm(rec, row) {
        row = row || {};
        const classes = classOptions();
        const session = row.session || '';
        openModal(row.manualId ? 'Edit past term' : 'Add a past term', `
            <p class="sr-modal-text">For terms before the school used the app. Copy the figures from the old report card; leave anything you don't have blank.</p>
            <form class="sr-form-grid sr-form-compact" id="sr-past-form">
                <label class="sr-field"><span class="sr-label">Session</span><input class="sr-input" name="session" required placeholder="e.g. 2022/2023" value="${esc(session)}" pattern="\\d{4}\\s*(\\/|-)\\s*\\d{2,4}" title="Like 2022/2023"></label>
                <label class="sr-field"><span class="sr-label">Term</span><select class="sr-input" name="term" required>${ds().STUDENT_TERMS.map((t) => `<option${row.term === t ? ' selected' : ''}>${t}</option>`).join('')}</select></label>
                <label class="sr-field"><span class="sr-label">Class</span><select class="sr-input" name="classLevel"><option value="">—</option>${classes.map((c) => `<option value="${esc(c.value)}"${row.classLevel === c.value ? ' selected' : ''}>${esc(c.label)}</option>`).join('')}</select></label>
                <label class="sr-field"><span class="sr-label">Average (%)</span><input class="sr-input" name="averageScore" type="number" min="0" max="100" step="0.1" required value="${row.averageScore ?? ''}"></label>
                <label class="sr-field"><span class="sr-label">Total score</span><input class="sr-input" name="totalScore" type="number" min="0" step="0.1" value="${row.totalScore ?? ''}"></label>
                <label class="sr-field"><span class="sr-label">Attendance (%)</span><input class="sr-input" name="attendanceRate" type="number" min="0" max="100" step="0.1" value="${row.attendanceRate ?? ''}"></label>
                <label class="sr-field"><span class="sr-label">Position</span><input class="sr-input" name="classPosition" type="number" min="1" step="1" value="${row.classPosition ?? ''}"></label>
                <label class="sr-field"><span class="sr-label">Out of (class size)</span><input class="sr-input" name="classSize" type="number" min="1" step="1" value="${row.classSize ?? ''}"></label>
                <label class="sr-field wide"><span class="sr-label">Remarks</span><input class="sr-input" name="remarks" maxlength="500" value="${esc(row.remarks || '')}"></label>
                <div class="sr-form-error wide" role="alert" hidden></div>
                <div class="sr-modal-actions wide">
                    <button type="button" class="sr-btn secondary" data-close>Cancel</button>
                    <button type="submit" class="sr-btn primary">Save term</button>
                </div>
            </form>`, (body) => {
            body.querySelector('[data-close]').addEventListener('click', closeModal);
            body.querySelector('form').addEventListener('submit', async (e) => {
                e.preventDefault();
                const f = e.target;
                const err = f.querySelector('.sr-form-error');
                const data = Object.fromEntries(new FormData(f).entries());
                data.id = row.manualId || '';
                const btn = f.querySelector('[type="submit"]');
                btn.disabled = true;
                try {
                    await ds().saveStudentTermHistory(rec.id, data);
                    closeModal();
                    Utils.showToast('Past term saved', 'success');
                    showFile(rec.id, 'progress');
                } catch (ex) {
                    err.textContent = ex.message || 'Could not save. Please try again.';
                    err.hidden = false;
                    btn.disabled = false;
                }
            });
        });
    }

    // ================================================================== FORM

    async function showForm(id) {
        teardownChart();
        S.formDirty = false;
        let rec = null;
        if (id) {
            view().innerHTML = '<div class="sr-loading">Opening record…</div>';
            try { rec = await ds().getStudentRecord(id); } catch (err) {
                view().innerHTML = '<div class="sr-empty"><h3>Record not found</h3></div>';
                setActions([{ label: 'Back', icon: ICON.back, run: goBack }]);
                return;
            }
        }
        S.current = rec;
        document.title = (rec ? 'Edit ' + rec.fullName : 'Add Student') + ' · Student Records';
        const v = rec || { status: 'active', nationality: 'Nigerian' };
        const classes = classOptions();

        let accounts = [];
        try { accounts = await loadAccounts(); } catch (_) { accounts = []; }
        const taken = new Set(S.records.filter((r) => r.user && (!rec || r.id !== rec.id)).map((r) => r.user));
        const freeAccounts = accounts.filter((a) => !taken.has(a.userId));

        const field = (f) => {
            const val = v[f.name] == null ? '' : v[f.name];
            const req = f.required ? ' required' : '';
            let control;
            if (f.type === 'select') {
                control = `<select class="sr-input" name="${f.name}"${req}>${f.noBlank ? '' : '<option value="">—</option>'}${f.options.map(([o, l]) => `<option value="${esc(o)}"${val === o ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
            } else if (f.type === 'class') {
                const opts = classes.slice();
                if (val && !opts.some((c) => c.value === val)) opts.push({ value: val, label: val });
                control = `<select class="sr-input" name="${f.name}"><option value="">—</option>${opts.map((c) => `<option value="${esc(c.value)}"${val === c.value ? ' selected' : ''}>${esc(c.label)}</option>`).join('')}</select>`;
            } else if (f.type === 'account') {
                control = `<select class="sr-input" name="user"><option value="">Not linked</option>${freeAccounts.map((a) => `<option value="${esc(a.userId)}"${val === a.userId ? ' selected' : ''}>${esc(a.name)}${a.classLevel ? ' · ' + esc(a.classLevel) : ''}${a.formerStudent ? ' (former)' : ''}</option>`).join('')}</select>
                    <small class="sr-help">Linking connects this record to the student's report cards, attendance and fee payments.</small>`;
            } else if (f.type === 'textarea') {
                control = `<textarea class="sr-input" name="${f.name}" rows="2">${esc(val)}</textarea>`;
            } else {
                control = `<input class="sr-input" name="${f.name}" type="${f.type || 'text'}" value="${esc(val)}"${f.placeholder ? ` placeholder="${esc(f.placeholder)}"` : ''}${req}>`;
            }
            return `<label class="sr-field${f.wide ? ' wide' : ''}"><span class="sr-label">${esc(f.label)}${f.required ? ' <em>*</em>' : ''}</span>${control}</label>`;
        };

        view().innerHTML = `
            <header class="sr-page-head">
                <span class="sr-eyebrow">${rec ? 'Edit record' : 'New record'}</span>
                <h1 class="sr-page-title">${rec ? esc(rec.fullName) : 'Add Student'}</h1>
                <p class="sr-page-sub">Copy the details from the registration form, in the same order. Only the name is required; anything else can be added later.</p>
            </header>
            <nav class="sr-form-jump" aria-label="Form sections">
                ${FORM.map((s) => `<a href="#sec-${s.id}" data-jump="sec-${s.id}">${esc(s.title)}</a>`).join('')}<a href="#sec-files" data-jump="sec-files">Photo &amp; documents</a>
            </nav>
            <form id="sr-form" novalidate>
                ${FORM.map((s) => `
                <section class="sr-section" id="sec-${s.id}">
                    <div class="sr-section-head"><span class="sr-section-title">${esc(s.title)}</span></div>
                    <div class="sr-form-grid">${s.fields.map(field).join('')}</div>
                </section>`).join('')}
                <section class="sr-section" id="sec-files">
                    <div class="sr-section-head"><span class="sr-section-title">Photo &amp; documents</span></div>
                    <div class="sr-form-grid">
                        <div class="sr-field">
                            <span class="sr-label">Passport photo</span>
                            <div class="sr-photo-pick">
                                <span class="sr-avatar sr-avatar-lg" id="sr-photo-preview" data-photo="${rec && rec.photo ? esc(rec.id) : ''}">${rec ? esc(initials(rec)) : '?'}</span>
                                <div>
                                    <label class="ghost-cta" style="--cta-color: var(--primary);">
                                        <input type="file" accept="image/jpeg,image/png,image/webp" id="sr-photo-input" hidden>
                                        ${ICON.plus} ${rec && rec.photo ? 'Change photo' : 'Add photo'}
                                    </label>
                                    ${rec && rec.photo ? `<button type="button" class="ghost-cta" id="sr-photo-remove" style="--cta-color:#EA4335;">${ICON.trash} Remove</button>` : ''}
                                </div>
                            </div>
                        </div>
                        <div class="sr-field">
                            <span class="sr-label">Documents <small class="sr-muted">(registration form, birth certificate, transfer letter… images or PDF, up to 10)</small></span>
                            <ul class="sr-doc-list" id="sr-doc-list">
                                ${(rec ? rec.documents : []).map((n) => `<li><label><input type="checkbox" data-remove-doc="${esc(n)}"> <span>${esc(n.replace(/_[a-z0-9]{10}(\.[a-z0-9]+)$/i, '$1'))}</span></label><small class="sr-muted">tick to remove</small></li>`).join('')}
                            </ul>
                            <label class="ghost-cta" style="--cta-color: var(--text-secondary);">
                                <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" multiple id="sr-doc-input" hidden>
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/></svg>
                                Add documents
                            </label>
                        </div>
                    </div>
                </section>
                <div class="sr-form-error" role="alert" hidden></div>
                ${rec ? `<div class="sr-danger-zone"><button type="button" class="ghost-cta" id="sr-delete" style="--cta-color:#EA4335;">${ICON.trash} Delete this record</button></div>` : ''}
            </form>`;

        const form = document.getElementById('sr-form');
        const files = { photo: undefined, documents: [] };
        form.addEventListener('input', () => { S.formDirty = true; });
        form.addEventListener('change', () => { S.formDirty = true; });
        view().querySelectorAll('[data-jump]').forEach((a) => a.addEventListener('click', (e) => {
            e.preventDefault();
            document.getElementById(a.dataset.jump)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }));
        loadAvatars(view());

        document.getElementById('sr-photo-input').addEventListener('change', (e) => {
            const file = e.target.files[0];
            if (!file) return;
            if (file.size > 3 * 1024 * 1024) { Utils.showAlert('Photo too large', 'Please choose a photo under 3 MB.'); e.target.value = ''; return; }
            files.photo = file;
            const prev = document.getElementById('sr-photo-preview');
            const img = new Image();
            img.alt = '';
            img.src = URL.createObjectURL(file);
            prev.textContent = '';
            prev.appendChild(img);
        });
        document.getElementById('sr-photo-remove')?.addEventListener('click', () => {
            files.photo = null;
            S.formDirty = true;
            const prev = document.getElementById('sr-photo-preview');
            prev.textContent = rec ? initials(rec) : '?';
        });
        document.getElementById('sr-doc-input').addEventListener('change', (e) => {
            const list = document.getElementById('sr-doc-list');
            Array.from(e.target.files).forEach((file) => {
                if (file.size > 8 * 1024 * 1024) { Utils.showToast(file.name + ' is over 8 MB and was skipped', 'error'); return; }
                files.documents.push(file);
                const li = document.createElement('li');
                li.className = 'is-new';
                li.innerHTML = '<span>' + esc(file.name) + '</span><small class="sr-muted">will be added</small>';
                list.appendChild(li);
            });
            e.target.value = '';
        });
        document.getElementById('sr-delete')?.addEventListener('click', async () => {
            const ok = await Utils.showConfirm('Delete ' + rec.fullName + '\'s record?',
                'The record, photo, documents and typed-in past terms will be deleted. Report cards, attendance and fee payments stay in their own modules. This can\'t be undone.');
            if (!ok) return;
            try {
                await ds().deleteStudentRecord(rec.id);
                S.formDirty = false;
                await reload(true, true);
                Utils.showToast('Record deleted', 'success');
                location.hash = '#/';
            } catch (err) { Utils.showAlert('Could not delete', err.message || 'Please try again.'); }
        });

        const save = async (addAnother) => {
            const err = form.querySelector('.sr-form-error');
            err.hidden = true;
            const data = {};
            ds().STUDENT_RECORD_FIELDS.forEach((name) => {
                const input = form.elements[name];
                if (input) data[name] = String(input.value || '').trim();
            });
            if (!data.surname && !data.first_name) {
                err.textContent = 'Enter at least the student\'s surname or first name.';
                err.hidden = false;
                form.elements.surname.focus();
                return;
            }
            const removeDocuments = Array.from(form.querySelectorAll('[data-remove-doc]:checked')).map((c) => c.dataset.removeDoc);
            const keep = (rec ? rec.documents.length : 0) - removeDocuments.length;
            if (keep + files.documents.length > 10) {
                err.textContent = 'A record can hold up to 10 documents. Remove some before adding more.';
                err.hidden = false;
                return;
            }
            setBusy(true);
            try {
                const saved = await ds().saveStudentRecord(rec ? rec.id : null, data, { photo: files.photo, documents: files.documents, removeDocuments });
                S.formDirty = false;
                await reload(true, true);
                Utils.showToast((rec ? 'Changes saved for ' : 'Record created for ') + saved.fullName, 'success');
                if (addAnother) {
                    if (location.hash === '#/new') showForm(null); else location.hash = '#/new';
                    view().scrollIntoView?.({ block: 'start' });
                    document.getElementById('sr-main')?.scrollTo?.(0, 0);
                } else {
                    location.hash = '#/student/' + saved.id;
                }
            } catch (ex) {
                const fields = ex?.response?.data || {};
                err.textContent = (ex?.response?.message && !Object.keys(fields).length ? ex.response.message : '') ||
                    (Object.keys(fields).length ? 'Please check: ' + Object.keys(fields).map((k) => k.replace(/_/g, ' ')).join(', ') + '.' : '') ||
                    ex.message || 'Could not save. Please try again.';
                err.hidden = false;
                err.scrollIntoView({ behavior: 'smooth', block: 'center' });
            } finally {
                setBusy(false);
            }
        };
        const setBusy = (busy) => document.querySelectorAll('#sr-actions button').forEach((b) => { b.disabled = busy; });

        const actions = [
            { label: 'Cancel', icon: ICON.back, run: async () => {
                if (S.formDirty && !(await Utils.showConfirm('Leave without saving?', 'What you have typed on this form will be lost.'))) return;
                S.formDirty = false;
                goBack();
            } }
        ];
        if (!rec) actions.push({ label: 'Save & Add Another', icon: ICON.saveAdd, run: () => save(true) });
        actions.push({ label: rec ? 'Save Changes' : 'Save Student', icon: ICON.save, run: () => save(false), primary: true });
        setActions(actions);
    }

    // ================================================================ ROUTER

    async function route() {
        closeModal();
        const hash = location.hash || '#/';
        let m;
        if ((m = /^#\/student\/([^/]+)(?:\/(details|documents))?$/.exec(hash))) return showFile(m[1], m[2] || 'progress');
        if (hash === '#/new') return showForm(null);
        if ((m = /^#\/edit\/([^/]+)$/.exec(hash))) return showForm(m[1]);
        return showList();
    }

    async function reload(force, quiet) {
        try {
            S.records = await ds().listStudentRecords();
            updateStats();
            if (force) S.accounts = null;
            if (!quiet && (!location.hash || location.hash === '#/')) showList();
        } catch (err) {
            view().innerHTML = '<div class="sr-empty"><h3>Could not load student records</h3><p>' + esc(err.message || 'Please check your connection and try again.') + '</p></div>';
        }
    }

    const studentRecords = {
        async init() {
            const user = ds()?.getCurrentUser?.();
            if (!user) { global.location.href = '../index.html'; return; }
            if (user.role !== 'admin' && user.role !== 'super_admin') { global.location.href = Utils.getDashboardUrl ? Utils.getDashboardUrl() : '../index.html'; return; }

            const nameEl = document.getElementById('user-name');
            const avatarEl = document.getElementById('sidebar-avatar');
            if (nameEl) nameEl.textContent = user.name || 'Admin';
            if (avatarEl) avatarEl.textContent = (user.name || 'A').charAt(0).toUpperCase();
            document.getElementById('sr-logout-btn')?.addEventListener('click', () => {
                if (global.auth?.logout) global.auth.logout(); else global.location.href = '../index.html';
            });

            const search = document.getElementById('sr-search');
            search?.addEventListener('input', () => {
                S.q = search.value;
                const inline = document.getElementById('sr-search-inline');
                if (inline) inline.value = search.value;
                if (location.hash && location.hash !== '#/') { location.hash = '#/'; return; }
                renderRows();
            });

            document.getElementById('sr-modal-close')?.addEventListener('click', closeModal);
            document.getElementById('sr-modal')?.addEventListener('mousedown', (e) => { if (e.target.id === 'sr-modal') closeModal(); });
            document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

            global.addEventListener('beforeunload', (e) => {
                if (S.formDirty) { e.preventDefault(); e.returnValue = ''; }
            });
            global.addEventListener('hashchange', async () => {
                // Back on the form after choosing to stay: it is still on
                // screen with its typing, so don't redraw it.
                if (S.ignoreNextHash) { S.ignoreNextHash = false; return; }
                // Leaving an edited form by the phone's Back button
                if (S.formDirty && !/^#\/(new|edit\/)/.test(location.hash)) {
                    const stay = !(await Utils.showConfirm('Leave without saving?', 'What you have typed on this form will be lost.'));
                    if (stay) { S.ignoreNextHash = true; history.forward(); return; }
                    S.formDirty = false;
                }
                route();
            });

            await reload(false, true);
            route();
        },
        refresh: () => reload(true)
    };

    global.studentRecords = studentRecords;
})(window);
