/**
 * customSelect.js — the app's own dropdown list.
 *
 * Every <select> keeps its place, its styling and all its existing
 * behaviour. What changes is the moment it OPENS: instead of the browser's
 * list (the phone's scroll wheel, the plain desktop menu), the app shows its
 * own — a bottom sheet with large rows on phones, a menu under the field on
 * laptops — in the app's colours and dark mode.
 *
 * How it stays safe:
 *   - The native <select> stays in the page and remains the source of truth.
 *     Choosing an option sets select.value and fires the same `input` and
 *     `change` events the browser would, so every existing handler runs.
 *   - Options are read fresh each time the list opens, so dynamically filled
 *     dropdowns need nothing special.
 *   - Skipped: <select multiple>, list boxes (size > 1), disabled selects,
 *     anything marked data-native, and the whole exam-taking page.
 *
 * Loaded on every page by utils.js. Styles: css/custom-select.css.
 */
(function () {
    'use strict';
    if (window.__customSelectLoaded) return;
    window.__customSelectLoaded = true;

    // Never interfere with a student sitting an exam.
    if (/take-exam\.html/i.test(location.pathname)) return;

    const MOBILE_MAX = 768;
    const SEARCH_THRESHOLD = 10;
    const CHECK_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';
    const SEARCH_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>';

    function eligible(el) {
        if (!el || el.tagName !== 'SELECT') return false;
        if (el.multiple || el.size > 1 || el.disabled) return false;
        if (el.hasAttribute('data-native') || el.closest('[data-native-selects]')) return false;
        return true;
    }

    const isMobile = () => window.innerWidth < MOBILE_MAX;

    function escapeHtml(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    /** A readable title for the sheet: the field's label, if it has one. */
    function titleFor(select) {
        const aria = select.getAttribute('aria-label');
        if (aria) return aria;
        if (select.id) {
            const lbl = document.querySelector(`label[for="${CSS.escape(select.id)}"]`);
            if (lbl && lbl.textContent.trim()) return lbl.textContent.trim();
        }
        const wrapping = select.closest('label');
        if (wrapping) {
            const clone = wrapping.cloneNode(true);
            clone.querySelectorAll('select').forEach(s => s.remove());
            if (clone.textContent.trim()) return clone.textContent.trim();
        }
        const group = select.closest('.form-group, [class*="form-group"], [class*="field"]');
        const lbl = group && group.querySelector('label');
        if (lbl && lbl.textContent.trim()) return lbl.textContent.trim();
        if (select.title) return select.title;
        const first = select.options[0];
        if (first && first.value === '' && first.textContent.trim()) return first.textContent.trim();
        return 'Choose an option';
    }

    /** Options as plain data, with their optgroup labels. */
    function readOptions(select) {
        const out = [];
        Array.from(select.children).forEach(child => {
            if (child.tagName === 'OPTGROUP') {
                const label = child.label || '';
                Array.from(child.children).forEach(o => {
                    if (o.tagName === 'OPTION') out.push(optionData(o, label, child.disabled));
                });
            } else if (child.tagName === 'OPTION') {
                out.push(optionData(child, '', false));
            }
        });
        return out;
    }

    function optionData(o, group, groupDisabled) {
        return {
            el: o,
            value: o.value,
            text: (o.label || o.textContent || '').trim(),
            disabled: o.disabled || groupDisabled,
            hidden: o.hidden || o.style.display === 'none',
            selected: o.selected,
            group
        };
    }

    // ── The open list ───────────────────────────────────────────────────
    let current = null; // { select, root, list, items, active, search, cleanup }

    function close({ refocus = true } = {}) {
        if (!current) return;
        const { select, root, cleanup } = current;
        current = null;
        cleanup();
        root.classList.add('cs-closing');
        setTimeout(() => root.remove(), 180);
        if (refocus) {
            try { select.focus({ preventScroll: true }); } catch (_) { select.focus(); }
        }
    }

    function choose(item) {
        if (!current || !item || item.disabled) return;
        const select = current.select;
        close();
        if (select.value === item.value && item.el.selected) return;
        item.el.selected = true;
        select.dispatchEvent(new Event('input', { bubbles: true }));
        select.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function setActive(idx, { scroll = true } = {}) {
        if (!current) return;
        const visible = current.items.filter(it => !it.filtered && !it.disabled);
        if (!visible.length) return;
        const clamped = Math.max(0, Math.min(idx, visible.length - 1));
        current.items.forEach(it => it.row && it.row.classList.remove('cs-active'));
        const it = visible[clamped];
        it.row.classList.add('cs-active');
        current.active = clamped;
        current.list.setAttribute('aria-activedescendant', it.row.id);
        if (scroll) it.row.scrollIntoView({ block: 'nearest' });
    }

    function applyFilter(q) {
        if (!current) return;
        const needle = q.trim().toLowerCase();
        let shown = 0;
        current.items.forEach(it => {
            it.filtered = !!needle && !it.text.toLowerCase().includes(needle);
            it.row.hidden = it.filtered;
            if (!it.filtered) shown++;
        });
        // Hide group headings with nothing under them.
        current.root.querySelectorAll('.cs-group').forEach(h => {
            const g = h.dataset.group;
            h.hidden = !current.items.some(it => it.group === g && !it.filtered);
        });
        const empty = current.root.querySelector('.cs-empty');
        if (empty) empty.hidden = shown > 0;
        setActive(0, { scroll: false });
    }

    function open(select) {
        if (current) close({ refocus: false });
        const options = readOptions(select).filter(o => !o.hidden);
        if (!options.length) return;

        const mobile = isMobile();
        const title = titleFor(select);
        const withSearch = options.length > SEARCH_THRESHOLD;
        const uid = 'cs-' + Math.random().toString(36).slice(2, 8);

        const root = document.createElement('div');
        root.className = 'cs-root ' + (mobile ? 'cs-sheet-root' : 'cs-pop-root');
        root.innerHTML = `
            ${mobile ? '<div class="cs-scrim"></div>' : ''}
            <div class="cs-panel" role="dialog" aria-label="${escapeHtml(title)}">
                ${mobile ? `<div class="cs-handle" aria-hidden="true"></div><div class="cs-title">${escapeHtml(title)}</div>` : ''}
                ${withSearch ? `<label class="cs-search">${SEARCH_SVG}<input type="text" placeholder="Search…" autocomplete="off" spellcheck="false" aria-label="Search ${escapeHtml(title)}"></label>` : ''}
                <div class="cs-list" role="listbox" tabindex="-1" aria-label="${escapeHtml(title)}"></div>
                <div class="cs-empty" hidden>No matches</div>
            </div>`;

        const list = root.querySelector('.cs-list');
        const items = [];
        let lastGroup = null;
        options.forEach((o, i) => {
            if (o.group && o.group !== lastGroup) {
                const h = document.createElement('div');
                h.className = 'cs-group';
                h.dataset.group = o.group;
                h.textContent = o.group;
                list.appendChild(h);
            }
            lastGroup = o.group;
            const row = document.createElement('div');
            row.className = 'cs-option' + (o.selected ? ' cs-selected' : '') + (o.disabled ? ' cs-disabled' : '') + (o.value === '' ? ' cs-placeholder' : '');
            row.id = `${uid}-${i}`;
            row.setAttribute('role', 'option');
            row.setAttribute('aria-selected', o.selected ? 'true' : 'false');
            if (o.disabled) row.setAttribute('aria-disabled', 'true');
            row.innerHTML = `<span class="cs-text">${escapeHtml(o.text || ' ')}</span><span class="cs-check">${o.selected ? CHECK_SVG : ''}</span>`;
            const item = Object.assign({}, o, { row, filtered: false });
            row.addEventListener('click', (e) => { e.preventDefault(); choose(item); });
            row.addEventListener('mousemove', () => {
                if (!current || item.disabled) return;
                const visible = current.items.filter(it => !it.filtered && !it.disabled);
                const idx = visible.indexOf(item);
                if (idx >= 0 && idx !== current.active) setActive(idx, { scroll: false });
            });
            items.push(item);
            list.appendChild(row);
        });

        document.body.appendChild(root);
        const panel = root.querySelector('.cs-panel');
        if (!mobile) position(select, panel);

        const onKey = (e) => {
            if (!current) return;
            const visible = current.items.filter(it => !it.filtered && !it.disabled);
            if (e.key === 'Escape') { e.preventDefault(); close(); }
            else if (e.key === 'ArrowDown') { e.preventDefault(); setActive(current.active + 1); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(current.active - 1); }
            else if (e.key === 'Home') { e.preventDefault(); setActive(0); }
            else if (e.key === 'End') { e.preventDefault(); setActive(visible.length - 1); }
            else if (e.key === 'Enter') { e.preventDefault(); choose(visible[current.active]); }
            else if (e.key === 'Tab') { close(); }
            else if (!withSearch && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
                // Type-ahead: jump to the next option starting with that letter.
                const k = e.key.toLowerCase();
                const start = current.active + 1;
                const order = visible.slice(start).concat(visible.slice(0, start));
                const hit = order.find(it => it.text.toLowerCase().startsWith(k));
                if (hit) setActive(visible.indexOf(hit));
            }
        };
        const onDocDown = (e) => {
            if (!current) return;
            if (panel.contains(e.target)) return;
            if (e.target === select) return;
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

        current = {
            select, root, list, items, active: 0,
            cleanup() {
                document.removeEventListener('keydown', onKey, true);
                document.removeEventListener('mousedown', onDocDown, true);
                document.removeEventListener('touchstart', onDocDown, true);
                window.removeEventListener('resize', onViewport);
                window.removeEventListener('scroll', onViewport, true);
                document.documentElement.classList.remove('cs-sheet-open');
            }
        };

        if (mobile) {
            document.documentElement.classList.add('cs-sheet-open');
            root.querySelector('.cs-scrim').addEventListener('click', () => close({ refocus: false }));
        }

        const search = root.querySelector('.cs-search input');
        if (search) search.addEventListener('input', () => applyFilter(search.value));

        // Start on the selected option.
        const enabled = items.filter(it => !it.disabled);
        const sel = enabled.findIndex(it => it.selected);
        setActive(sel >= 0 ? sel : 0, { scroll: false });
        const selRow = sel >= 0 ? enabled[sel].row : null;
        if (selRow) {
            // Centre the current choice in long lists.
            list.scrollTop = Math.max(0, selRow.offsetTop - list.clientHeight / 2 + selRow.offsetHeight / 2);
        }
        // On laptops focus the search box; on phones don't, so the keyboard
        // doesn't cover the list until the teacher chooses to search.
        if (search && !mobile) search.focus();
        else list.focus({ preventScroll: true });
    }

    /** Place the desktop menu under (or above) the field, inside the viewport. */
    function position(select, panel) {
        const r = select.getBoundingClientRect();
        const gap = 6;
        const margin = 8;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const width = Math.min(Math.max(r.width, 200), 420, vw - margin * 2);
        panel.style.width = width + 'px';
        let left = Math.min(Math.max(margin, r.left), vw - width - margin);
        const below = vh - r.bottom - gap - margin;
        const above = r.top - gap - margin;
        const natural = Math.min(panel.scrollHeight, 340);
        let top;
        let maxH;
        if (below >= Math.min(natural, 220) || below >= above) {
            top = r.bottom + gap;
            maxH = below;
        } else {
            maxH = above;
            top = r.top - gap - Math.min(natural, maxH);
            panel.classList.add('cs-up');
        }
        panel.style.left = left + 'px';
        panel.style.top = top + 'px';
        panel.style.maxHeight = Math.max(160, Math.min(340, maxH)) + 'px';
    }

    // ── Intercepting the browser's list ─────────────────────────────────
    // Mouse: stop the native list on mousedown and open ours instead.
    document.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        const select = e.target.closest ? e.target.closest('select') : null;
        if (!eligible(select)) return;
        e.preventDefault();
        if (current && current.select === select) { close(); return; }
        try { select.focus({ preventScroll: true }); } catch (_) { select.focus(); }
        open(select);
    }, true);

    // Touch: a tap (not a scroll that started on the field) opens ours.
    let touch = null;
    document.addEventListener('touchstart', (e) => {
        const select = e.target.closest ? e.target.closest('select') : null;
        touch = eligible(select) && e.touches.length === 1
            ? { select, x: e.touches[0].clientX, y: e.touches[0].clientY }
            : null;
    }, { capture: true, passive: true });
    document.addEventListener('touchend', (e) => {
        if (!touch) return;
        const t = e.changedTouches[0];
        const select = touch.select;
        const moved = Math.abs(t.clientX - touch.x) > 10 || Math.abs(t.clientY - touch.y) > 10;
        touch = null;
        if (moved || !eligible(select)) return;
        e.preventDefault(); // cancels the synthetic click/focus that opens the native picker
        open(select);
    }, { capture: true, passive: false });

    // Keyboard: the keys that would open the native list open ours.
    document.addEventListener('keydown', (e) => {
        if (current) return;
        const select = e.target;
        if (!eligible(select)) return;
        const opens = e.key === ' ' || e.key === 'Enter' || e.key === 'F4' || (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp'));
        if (!opens) return;
        e.preventDefault();
        open(select);
    }, true);

    window.CustomSelect = { open, close, _eligible: eligible };
})();
