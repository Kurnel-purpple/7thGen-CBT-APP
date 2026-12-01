/**
 * datePicker.js — the app's own calendar for date fields.
 *
 * Like customSelect.js: every <input type="date"> / "datetime-local" keeps
 * its place, look and behaviour; only what OPENS changes. Instead of the
 * browser's calendar, the app shows its own — under the field on laptops, a
 * bottom sheet on phones — with Today / Clear, min/max respected, and (for
 * date-and-time fields) hour, minute and AM/PM lists.
 *
 * The native input stays the source of truth: choosing sets input.value
 * (YYYY-MM-DD or YYYY-MM-DDTHH:MM) and fires `input` and `change`.
 * Typing a date with the keyboard still works as before.
 *
 * Skipped: disabled / read-only fields, anything marked data-native (e.g.
 * the create-exam schedule, which the design rules keep as-is), and the
 * exam-taking page.
 *
 * Loaded on every page by utils.js. Styles: css/custom-select.css.
 */
(function () {
    'use strict';
    if (window.__datePickerLoaded) return;
    window.__datePickerLoaded = true;
    if (/take-exam\.html/i.test(location.pathname)) return;

    const MOBILE_MAX = 768;
    const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const DAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
    const CHEVRON_L = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg>';
    const CHEVRON_R = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>';

    const pad = (n) => String(n).padStart(2, '0');
    const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

    function eligible(el) {
        if (!el || el.tagName !== 'INPUT') return false;
        const type = (el.getAttribute('type') || '').toLowerCase();
        if (type !== 'date' && type !== 'datetime-local') return false;
        if (el.disabled || el.readOnly) return false;
        if (el.hasAttribute('data-native') || el.closest('[data-native-selects]')) return false;
        return true;
    }

    const isMobile = () => window.innerWidth < MOBILE_MAX;

    function escapeHtml(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function titleFor(input) {
        const aria = input.getAttribute('aria-label');
        if (aria) return aria;
        if (input.id) {
            const lbl = document.querySelector(`label[for="${CSS.escape(input.id)}"]`);
            if (lbl && lbl.textContent.trim()) return lbl.textContent.trim();
        }
        const group = input.closest('label, .form-group, [class*="form-group"], [class*="field"]');
        const lbl = group && (group.tagName === 'LABEL' ? group : group.querySelector('label'));
        if (lbl && lbl.textContent.trim()) return lbl.textContent.trim().split('\n')[0].trim();
        return input.type === 'datetime-local' ? 'Choose a date and time' : 'Choose a date';
    }

    /** "2026-11-28" or "2026-11-28T14:30" → { date: Date at local midnight, h, m } */
    function parse(value) {
        const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/.exec(value || '');
        if (!m) return null;
        const date = new Date(+m[1], +m[2] - 1, +m[3]);
        return { date, h: m[4] !== undefined ? +m[4] : null, m: m[5] !== undefined ? +m[5] : null };
    }

    let current = null;

    function close({ refocus = true } = {}) {
        if (!current) return;
        const { input, root, cleanup } = current;
        current = null;
        cleanup();
        root.classList.add('cs-closing');
        setTimeout(() => root.remove(), 180);
        if (refocus) { try { input.focus({ preventScroll: true }); } catch (_) { input.focus(); } }
    }

    function commit(value) {
        if (!current) return;
        const input = current.input;
        const changed = input.value !== value;
        close();
        if (!changed) return;
        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function open(input) {
        if (current) close({ refocus: false });
        const withTime = input.type === 'datetime-local';
        const parsed = parse(input.value);
        const min = parse(input.min);
        const max = parse(input.max);
        const today = new Date(); today.setHours(0, 0, 0, 0);
        const mobile = isMobile();

        // Selected date and time, and the month on show.
        const st = {
            sel: parsed ? parsed.date : null,
            view: new Date((parsed ? parsed.date : today).getFullYear(), (parsed ? parsed.date : today).getMonth(), 1),
            h: parsed && parsed.h !== null ? parsed.h : 8,
            m: parsed && parsed.m !== null ? parsed.m : 0,
            focus: parsed ? parsed.date : today
        };

        const title = titleFor(input);
        const root = document.createElement('div');
        root.className = 'cs-root dp-root ' + (mobile ? 'cs-sheet-root' : 'cs-pop-root');
        root.innerHTML = `
            ${mobile ? '<div class="cs-scrim"></div>' : ''}
            <div class="cs-panel dp-panel" role="dialog" aria-label="${escapeHtml(title)}">
                ${mobile ? `<div class="cs-handle" aria-hidden="true"></div><div class="cs-title">${escapeHtml(title)}</div>` : ''}
                <div class="dp-head">
                    <button type="button" class="dp-nav" data-nav="-1" aria-label="Previous month">${CHEVRON_L}</button>
                    <div class="dp-month" aria-live="polite"></div>
                    <button type="button" class="dp-nav" data-nav="1" aria-label="Next month">${CHEVRON_R}</button>
                </div>
                <div class="dp-week">${DAYS.map(d => `<span>${d}</span>`).join('')}</div>
                <div class="dp-grid" role="grid"></div>
                ${withTime ? `
                <div class="dp-time">
                    <div class="dp-time-label">Time</div>
                    <div class="dp-time-cols">
                        <div class="dp-col" data-col="h" role="listbox" aria-label="Hour"></div>
                        <div class="dp-col" data-col="m" role="listbox" aria-label="Minute"></div>
                        <div class="dp-col dp-ampm" data-col="ap" role="listbox" aria-label="AM or PM"></div>
                    </div>
                </div>` : ''}
                <div class="dp-foot">
                    ${input.required ? '<span></span>' : '<button type="button" class="dp-link" data-act="clear">Clear</button>'}
                    <div class="dp-foot-right">
                        <button type="button" class="dp-link" data-act="today">${withTime ? 'Now' : 'Today'}</button>
                        ${withTime ? '<button type="button" class="dp-done" data-act="done">Done</button>' : ''}
                    </div>
                </div>
            </div>`;
        document.body.appendChild(root);
        const panel = root.querySelector('.dp-panel');
        const grid = root.querySelector('.dp-grid');
        const monthEl = root.querySelector('.dp-month');

        const inRange = (d) => (!min || d >= min.date) && (!max || d <= max.date);
        const same = (a, b) => a && b && a.getTime() === b.getTime();

        function renderMonth() {
            const y = st.view.getFullYear();
            const mo = st.view.getMonth();
            monthEl.textContent = `${MONTHS[mo]} ${y}`;
            const first = new Date(y, mo, 1);
            const offset = (first.getDay() + 6) % 7; // Monday first
            const start = new Date(y, mo, 1 - offset);
            let html = '';
            for (let i = 0; i < 42; i++) {
                const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
                const cls = ['dp-day'];
                if (d.getMonth() !== mo) cls.push('dp-out');
                if (same(d, today)) cls.push('dp-today');
                if (same(d, st.sel)) cls.push('dp-sel');
                if (same(d, st.focus)) cls.push('dp-focus');
                const ok = inRange(d);
                html += `<button type="button" class="${cls.join(' ')}" data-date="${ymd(d)}" ${ok ? '' : 'disabled'} tabindex="${same(d, st.focus) ? 0 : -1}" aria-selected="${same(d, st.sel) ? 'true' : 'false'}" aria-label="${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}">${d.getDate()}</button>`;
            }
            grid.innerHTML = html;
            // No navigating to months entirely outside min/max.
            const prevEnd = new Date(y, mo, 0);
            const nextStart = new Date(y, mo + 1, 1);
            root.querySelector('[data-nav="-1"]').disabled = !!(min && prevEnd < min.date);
            root.querySelector('[data-nav="1"]').disabled = !!(max && nextStart > max.date);
        }

        // ── Time lists (12-hour, minutes in 5s plus the current minute) ──
        function renderTime() {
            if (!withTime) return;
            const h12 = ((st.h + 11) % 12) + 1;
            const pm = st.h >= 12;
            const minutes = [];
            for (let i = 0; i < 60; i += 5) minutes.push(i);
            if (!minutes.includes(st.m)) { minutes.push(st.m); minutes.sort((a, b) => a - b); }
            const col = (name, values, isSel, label) => {
                const el = root.querySelector(`[data-col="${name}"]`);
                el.innerHTML = values.map(v => `<button type="button" class="dp-chip${isSel(v) ? ' dp-chip-sel' : ''}" data-v="${v}" role="option" aria-selected="${isSel(v)}">${label(v)}</button>`).join('');
                const s = el.querySelector('.dp-chip-sel');
                if (s) el.scrollTop = s.offsetTop - el.clientHeight / 2 + s.offsetHeight / 2;
            };
            col('h', [12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], v => v === h12, v => String(v));
            col('m', minutes, v => v === st.m, v => pad(v));
            col('ap', ['AM', 'PM'], v => (v === 'PM') === pm, v => v);
        }

        function value() {
            const d = st.sel;
            if (!d) return '';
            return withTime ? `${ymd(d)}T${pad(st.h)}:${pad(st.m)}` : ymd(d);
        }

        function pick(dateStr) {
            const p = parse(dateStr);
            if (!p || !inRange(p.date)) return;
            st.sel = p.date;
            st.focus = p.date;
            if (!withTime) { commit(value()); return; }
            if (p.date.getMonth() !== st.view.getMonth()) st.view = new Date(p.date.getFullYear(), p.date.getMonth(), 1);
            renderMonth();
        }

        function moveFocus(days) {
            const f = new Date(st.focus.getFullYear(), st.focus.getMonth(), st.focus.getDate() + days);
            st.focus = f;
            if (f.getMonth() !== st.view.getMonth() || f.getFullYear() !== st.view.getFullYear()) {
                st.view = new Date(f.getFullYear(), f.getMonth(), 1);
            }
            renderMonth();
            const btn = grid.querySelector('.dp-focus');
            if (btn) btn.focus();
        }

        root.addEventListener('click', (e) => {
            const nav = e.target.closest('[data-nav]');
            if (nav && !nav.disabled) {
                st.view = new Date(st.view.getFullYear(), st.view.getMonth() + Number(nav.dataset.nav), 1);
                renderMonth();
                return;
            }
            const day = e.target.closest('.dp-day');
            if (day && !day.disabled) { pick(day.dataset.date); return; }
            const chip = e.target.closest('.dp-chip');
            if (chip) {
                const colName = chip.parentElement.dataset.col;
                const v = chip.dataset.v;
                if (colName === 'h') { const pm = st.h >= 12; st.h = (Number(v) % 12) + (pm ? 12 : 0); }
                if (colName === 'm') st.m = Number(v);
                if (colName === 'ap') { const h12 = st.h % 12; st.h = h12 + (v === 'PM' ? 12 : 0); }
                if (!st.sel) { st.sel = inRange(today) ? today : (min ? min.date : today); renderMonth(); }
                renderTime();
                return;
            }
            const act = e.target.closest('[data-act]');
            if (!act) return;
            if (act.dataset.act === 'clear') commit('');
            if (act.dataset.act === 'done') commit(value());
            if (act.dataset.act === 'today') {
                if (withTime) {
                    const now = new Date();
                    st.h = now.getHours();
                    st.m = now.getMinutes();
                    st.sel = today;
                    st.view = new Date(today.getFullYear(), today.getMonth(), 1);
                    if (!inRange(today)) return;
                    commit(value());
                } else if (inRange(today)) {
                    pick(ymd(today));
                }
            }
        });

        const onKey = (e) => {
            if (!current) return;
            if (e.key === 'Escape') { e.preventDefault(); close(); return; }
            if (!grid.contains(document.activeElement)) return;
            const keys = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
            if (keys[e.key] !== undefined) { e.preventDefault(); moveFocus(keys[e.key]); }
            else if (e.key === 'PageUp' || e.key === 'PageDown') {
                e.preventDefault();
                const step = e.key === 'PageUp' ? -1 : 1;
                st.focus = new Date(st.focus.getFullYear(), st.focus.getMonth() + step, Math.min(st.focus.getDate(), 28));
                st.view = new Date(st.focus.getFullYear(), st.focus.getMonth(), 1);
                renderMonth();
                const btn = grid.querySelector('.dp-focus');
                if (btn) btn.focus();
            } else if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                pick(ymd(st.focus));
            }
        };
        const onDocDown = (e) => {
            if (!current || panel.contains(e.target) || e.target === input) return;
            close({ refocus: false });
        };
        const onViewport = (e) => {
            if (!current || mobile) return;
            if (e && e.type === 'scroll' && panel.contains(e.target)) return;
            close({ refocus: false });
        };
        document.addEventListener('keydown', onKey, true);
        document.addEventListener('mousedown', onDocDown, true);
        document.addEventListener('touchstart', onDocDown, true);
        window.addEventListener('resize', onViewport);
        window.addEventListener('scroll', onViewport, true);
        if (mobile) {
            document.documentElement.classList.add('cs-sheet-open');
            root.querySelector('.cs-scrim').addEventListener('click', () => close({ refocus: false }));
        }

        current = {
            input, root,
            cleanup() {
                document.removeEventListener('keydown', onKey, true);
                document.removeEventListener('mousedown', onDocDown, true);
                document.removeEventListener('touchstart', onDocDown, true);
                window.removeEventListener('resize', onViewport);
                window.removeEventListener('scroll', onViewport, true);
                document.documentElement.classList.remove('cs-sheet-open');
            }
        };

        renderMonth();
        renderTime();
        if (!mobile) position(input, panel);
        const f = grid.querySelector('.dp-focus') || grid.querySelector('.dp-day:not([disabled])');
        if (f) f.focus({ preventScroll: true });
    }

    function position(input, panel) {
        const r = input.getBoundingClientRect();
        const gap = 6;
        const margin = 8;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const w = panel.offsetWidth;
        const h = panel.offsetHeight;
        const left = Math.min(Math.max(margin, r.left), vw - w - margin);
        let top = r.bottom + gap;
        if (top + h > vh - margin && r.top - gap - h >= margin) {
            top = r.top - gap - h;
            panel.classList.add('cs-up');
        }
        panel.style.left = left + 'px';
        panel.style.top = Math.max(margin, top) + 'px';
    }

    // ── Intercepting the browser's calendar ─────────────────────────────
    document.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        const input = e.target;
        if (!eligible(input)) return;
        e.preventDefault();
        if (current && current.input === input) { close(); return; }
        try { input.focus({ preventScroll: true }); } catch (_) { input.focus(); }
        open(input);
    }, true);
    // Chrome opens its calendar from the click on the field's icon.
    document.addEventListener('click', (e) => {
        if (eligible(e.target)) e.preventDefault();
    }, true);

    let touch = null;
    document.addEventListener('touchstart', (e) => {
        touch = eligible(e.target) && e.touches.length === 1
            ? { input: e.target, x: e.touches[0].clientX, y: e.touches[0].clientY }
            : null;
    }, { capture: true, passive: true });
    document.addEventListener('touchend', (e) => {
        if (!touch) return;
        const t = e.changedTouches[0];
        const input = touch.input;
        const moved = Math.abs(t.clientX - touch.x) > 10 || Math.abs(t.clientY - touch.y) > 10;
        touch = null;
        if (moved || !eligible(input)) return;
        e.preventDefault();
        open(input);
    }, { capture: true, passive: false });

    document.addEventListener('keydown', (e) => {
        if (current) return;
        if (!eligible(e.target)) return;
        const opens = e.key === ' ' || e.key === 'F4' || (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp'));
        if (!opens) return;
        e.preventDefault();
        open(e.target);
    }, true);

    window.DatePicker = { open, close, _eligible: eligible };
})();
