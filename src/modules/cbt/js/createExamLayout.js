/**
 * createExamLayout.js — the desktop layout of the Create Exam page.
 *
 * From 769px up the page is full screen: a full-height settings panel on
 * the left (Term, Schedule, Duration, Passing Score, and switches for
 * Scramble / Save to Question Bank / Proctoring), the top bar and question
 * builder on the right, and the actions in a floating bar at the bottom.
 * Phones and small tablets keep the original single-column form.
 *
 * Two rules keep everything else working untouched:
 *   1. The Term / Schedule / Duration / Passing Score boxes are the SAME
 *      elements on both layouts — moved into the panel on desktop, moved
 *      back to their original places below 769px.
 *   2. The radio buttons (exam-scramble-*, exam-save-to-qb-*,
 *      exam-proctoring-*) remain the stored values: saving, editing, drafts
 *      and the Question Bank round trip all read and write them. The
 *      switches only drive them, and CreateExamLayout.sync() redraws the
 *      switches whenever code sets the radios.
 */
(function (global) {
    'use strict';

    const DESKTOP = global.matchMedia('(min-width: 769px)');
    const $ = (id) => document.getElementById(id);
    const markers = new Map(); // field name → comment left where the box came from

    const HINTS = {
        warn: 'Records and warns the student, but never submits for them.',
        strict: 'A second breach, or a confirmed close, submits the exam and locks it until you grant a retake.'
    };

    // ── Moving the settings boxes ───────────────────────────────────────
    function place(desktop) {
        document.querySelectorAll('[data-ce-field]').forEach((field) => {
            const name = field.dataset.ceField;
            if (!markers.has(name)) {
                const marker = document.createComment(`ce-field:${name}`);
                field.parentNode.insertBefore(marker, field);
                markers.set(name, marker);
            }
            if (desktop) {
                const slot = document.querySelector(`.ce-slot[data-slot="${name}"]`);
                if (slot && field.parentNode !== slot) {
                    slot.appendChild(field);
                    // A collapsible guide reads best open beside the editor.
                    if (field.tagName === 'DETAILS') {
                        field.dataset.ceWasOpen = field.open ? '1' : '0';
                        field.open = true;
                    }
                }
            } else {
                const marker = markers.get(name);
                if (marker && marker.nextSibling !== field) {
                    marker.parentNode.insertBefore(field, marker.nextSibling);
                    if (field.tagName === 'DETAILS' && field.dataset.ceWasOpen !== undefined) {
                        field.open = field.dataset.ceWasOpen === '1';
                    }
                }
            }
        });
        document.body.classList.toggle('ce-desktop', desktop);
        if (desktop) alignIcons();
    }

    /** Each panel icon is as tall as its input, so it sits level with it. */
    function alignIcons() {
        document.querySelectorAll('.ce-settings .ce-field').forEach((row) => {
            const input = row.querySelector('.form-control');
            const ico = row.querySelector('.ce-ico');
            if (input && ico && input.offsetHeight) ico.style.setProperty('--ce-input-h', input.offsetHeight + 'px');
        });
    }

    // ── Switches ⇄ radios ───────────────────────────────────────────────
    function setRadio(id) {
        const radio = $(id);
        if (!radio || radio.disabled || radio.checked) return;
        radio.checked = true;
        radio.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function proctoringMode() {
        if ($('exam-proctoring-strict') && $('exam-proctoring-strict').checked) return 'strict';
        if ($('exam-proctoring-warn') && $('exam-proctoring-warn').checked) return 'warn';
        return 'off';
    }

    /** Redraw the switches from the radios (the stored values). */
    function sync() {
        const scramble = $('ce-scramble-switch');
        if (scramble) scramble.checked = !!($('exam-scramble-yes') && $('exam-scramble-yes').checked);

        // Save to Question Bank: shown only when the module is on (the page's
        // own poll shows #save-to-qb-row), locked when the questions came
        // from the bank.
        const qbRowOld = $('save-to-qb-row');
        const qbRow = $('ce-qb-row');
        const qbSwitch = $('ce-qb-switch');
        const qbYes = $('exam-save-to-qb-yes');
        if (qbRow && qbRowOld) qbRow.hidden = qbRowOld.style.display === 'none';
        if (qbSwitch && qbYes) {
            qbSwitch.checked = qbYes.checked;
            qbSwitch.disabled = qbYes.disabled;
        }
        const locked = !!(qbRowOld && qbRowOld.classList.contains('is-locked'));
        if (qbRow) qbRow.classList.toggle('is-locked', locked);
        if ($('ce-qb-note')) $('ce-qb-note').hidden = !locked;

        const mode = proctoringMode();
        const proctor = $('ce-proctor-switch');
        if (proctor) proctor.checked = mode !== 'off';
        const modeBox = $('ce-proctor-mode');
        if (modeBox) modeBox.hidden = mode === 'off';
        document.querySelectorAll('#ce-proctor-mode [data-mode]').forEach((b) => {
            b.setAttribute('aria-checked', b.dataset.mode === mode ? 'true' : 'false');
        });
        if ($('ce-proctor-hint')) $('ce-proctor-hint').textContent = HINTS[mode] || '';
    }

    function wire() {
        const scramble = $('ce-scramble-switch');
        if (scramble) scramble.addEventListener('change', () => {
            setRadio(scramble.checked ? 'exam-scramble-yes' : 'exam-scramble-no');
            sync();
        });

        const qb = $('ce-qb-switch');
        if (qb) qb.addEventListener('change', () => {
            setRadio(qb.checked ? 'exam-save-to-qb-yes' : 'exam-save-to-qb-no');
            sync();
        });

        // Proctoring: the switch is on/off; Warn | Strict appears when on.
        // Turning it on starts at Warn, the gentler level.
        const proctor = $('ce-proctor-switch');
        if (proctor) proctor.addEventListener('change', () => {
            setRadio(proctor.checked ? 'exam-proctoring-warn' : 'exam-proctoring-off');
            sync();
        });
        document.querySelectorAll('#ce-proctor-mode [data-mode]').forEach((b) => {
            b.addEventListener('click', () => {
                setRadio('exam-proctoring-' + b.dataset.mode);
                sync();
            });
        });

        // Typing on the phone layout, then widening the window, still shows
        // the right state.
        document.querySelectorAll('input[name="exam-scramble"], input[name="exam-save-to-qb"], input[name="exam-proctoring"]')
            .forEach((r) => r.addEventListener('change', sync));

        // The Question Bank row's visibility and lock are set by other code.
        const qbRowOld = $('save-to-qb-row');
        if (qbRowOld && 'MutationObserver' in global) {
            new MutationObserver(sync).observe(qbRowOld, { attributes: true, attributeFilter: ['style', 'class'] });
        }
    }

    /** Back: return to wherever the teacher came from (the old close button). */
    function back() {
        let sameOrigin = false;
        let fromBuilder = false;
        try {
            if (document.referrer) {
                const ref = new URL(document.referrer);
                sameOrigin = ref.origin === location.origin;
                // The Question Bank picker round-trips through this page; going
                // "back" there would reopen the picker, not leave the builder.
                fromBuilder = /create-exam|question-bank|questionBank|qb-picker/i.test(ref.pathname);
            }
        } catch (_) { /* malformed referrer */ }
        if (sameOrigin && !fromBuilder && global.history.length > 1) global.history.back();
        else global.location.href = 'teacher-dashboard.html';
    }

    function apply() {
        place(DESKTOP.matches);
        sync();
    }

    wire();
    apply();
    if (DESKTOP.addEventListener) DESKTOP.addEventListener('change', apply);
    else DESKTOP.addListener(apply);
    // Edit / draft / snapshot loads set the radios after this runs; examManager
    // calls sync() at those points, and this catches anything that slips by.
    global.addEventListener('load', () => {
        sync();
        if (DESKTOP.matches) alignIcons(); // fonts may have changed input heights
    });

    global.CreateExamLayout = { sync, back, _place: place };
})(window);
