/**
 * Student progress chart — one student, term by term.
 *
 *   line  = average score % (the term's average across subjects)
 *   bars  = attendance % for the same term, drawn faintly behind
 *
 * Both are percentages, so they share ONE 0–100 axis (no dual axis). The
 * average is a line because it is the trend being read; attendance is bars so
 * it reads as context, and the two differ by mark shape as well as colour.
 * Class position goes in the tooltip and the table, not on the plot: it is a
 * rank with its own scale and would need a second axis.
 *
 * Plain inline SVG, no library. Re-renders on resize and theme change.
 */

(function (global) {
    'use strict';

    const NS = 'http://www.w3.org/2000/svg';
    const SHORT_TERM = { '1st Term': '1st', '2nd Term': '2nd', '3rd Term': '3rd' };

    function el(name, attrs, parent) {
        const node = document.createElementNS(NS, name);
        Object.keys(attrs || {}).forEach((k) => node.setAttribute(k, attrs[k]));
        if (parent) parent.appendChild(node);
        return node;
    }

    function esc(v) {
        return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function shortSession(s) {
        const m = /^(\d{4})\/(\d{4})$/.exec(s || '');
        return m ? m[1].slice(2) + '/' + m[2].slice(2) : (s || '');
    }

    function ordinal(n) {
        const v = n % 100;
        if (v >= 11 && v <= 13) return n + 'th';
        return n + ({ 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th');
    }

    /** Top-rounded bar anchored to the baseline (4px data-end radius). */
    function barPath(x, y, w, h) {
        const r = Math.min(4, w / 2, h);
        return 'M' + x + ',' + (y + h) + 'V' + (y + r) + 'Q' + x + ',' + y + ' ' + (x + r) + ',' + y +
            'H' + (x + w - r) + 'Q' + (x + w) + ',' + y + ' ' + (x + w) + ',' + (y + r) + 'V' + (y + h) + 'Z';
    }

    function render(container, rows) {
        container.innerHTML = '';
        const data = (rows || []).filter((r) => r.averageScore != null || r.attendanceRate != null);
        if (!data.length) {
            container.innerHTML = '<div class="sr-chart-empty">No term results yet. Once this student has a report card, or you add a past term, their progress shows here.</div>';
            return;
        }

        const hasAttendance = data.some((r) => r.attendanceRate != null);
        const legend = document.createElement('div');
        legend.className = 'sr-chart-legend';
        legend.innerHTML =
            '<span class="sr-legend-item"><span class="sr-legend-line" aria-hidden="true"></span>Average score</span>' +
            (hasAttendance ? '<span class="sr-legend-item"><span class="sr-legend-bar" aria-hidden="true"></span>Attendance</span>' : '');
        container.appendChild(legend);

        const wrap = document.createElement('div');
        wrap.className = 'sr-chart-plot';
        container.appendChild(wrap);

        const width = Math.max(300, wrap.clientWidth || container.clientWidth || 640);
        const height = 240;
        const m = { top: 22, right: 18, bottom: 44, left: 40 };
        const pw = width - m.left - m.right;
        const ph = height - m.top - m.bottom;
        const band = pw / data.length;
        const xc = (i) => m.left + band * i + band / 2;
        const y = (v) => m.top + ph - (Math.max(0, Math.min(100, v)) / 100) * ph;

        const svg = el('svg', {
            viewBox: '0 0 ' + width + ' ' + height, width: '100%', height: height,
            role: 'img', class: 'sr-chart-svg',
            'aria-label': 'Average score and attendance by term. The table below lists every value.'
        }, wrap);

        // Recessive grid + y labels
        [0, 25, 50, 75, 100].forEach((t) => {
            el('line', { x1: m.left, x2: width - m.right, y1: y(t), y2: y(t), class: t === 0 ? 'sr-axis' : 'sr-grid' }, svg);
            const label = el('text', { x: m.left - 8, y: y(t) + 4, class: 'sr-tick', 'text-anchor': 'end' }, svg);
            label.textContent = t + '%';
        });

        // X labels: term on line one; session under the first term of each session
        const step = data.length > 12 ? Math.ceil(data.length / 12) : 1;
        data.forEach((r, i) => {
            if (i % step !== 0 && i !== data.length - 1) return;
            const t1 = el('text', { x: xc(i), y: height - m.bottom + 18, class: 'sr-tick', 'text-anchor': 'middle' }, svg);
            t1.textContent = SHORT_TERM[r.term] || r.term;
            const first = i === 0 || data[i - 1].session !== r.session;
            if (first) {
                const t2 = el('text', { x: xc(i), y: height - m.bottom + 34, class: 'sr-tick sr-tick-strong', 'text-anchor': 'middle' }, svg);
                t2.textContent = shortSession(r.session);
            }
        });

        // Attendance bars (behind)
        const bw = Math.max(6, Math.min(28, band * 0.42));
        data.forEach((r, i) => {
            if (r.attendanceRate == null) return;
            const top = y(r.attendanceRate);
            const h = y(0) - top;
            if (h <= 0) return;
            el('path', { d: barPath(xc(i) - bw / 2, top, bw, h), class: 'sr-bar' }, svg);
        });

        // Average line: break it where a term has no average
        let d = '';
        let pen = false;
        data.forEach((r, i) => {
            if (r.averageScore == null) { pen = false; return; }
            d += (pen ? 'L' : 'M') + xc(i).toFixed(1) + ',' + y(r.averageScore).toFixed(1);
            pen = true;
        });
        if (d) el('path', { d, class: 'sr-line' }, svg);

        const pts = data.map((r, i) => ({ r, i })).filter((p) => p.r.averageScore != null);
        pts.forEach(({ r, i }) => {
            el('circle', { cx: xc(i), cy: y(r.averageScore), r: 4.5, class: 'sr-dot' + (r.source === 'manual' ? ' is-manual' : '') }, svg);
        });

        // Selective direct labels: first and latest average only
        const labelled = pts.length > 1 ? [pts[0], pts[pts.length - 1]] : pts;
        labelled.forEach(({ r, i }) => {
            const t = el('text', { x: xc(i), y: y(r.averageScore) - 11, class: 'sr-value', 'text-anchor': 'middle' }, svg);
            t.textContent = (Math.round(r.averageScore * 10) / 10) + '%';
        });

        // Hover / focus layer
        const tip = document.createElement('div');
        tip.className = 'sr-tooltip';
        tip.hidden = true;
        wrap.appendChild(tip);
        const cross = el('line', { x1: 0, x2: 0, y1: m.top, y2: m.top + ph, class: 'sr-crosshair', visibility: 'hidden' }, svg);

        data.forEach((r, i) => {
            const hit = el('rect', {
                x: m.left + band * i, y: m.top, width: band, height: ph, class: 'sr-hit', tabindex: '0',
                'aria-label': r.term + ' ' + r.session
            }, svg);
            const show = () => {
                cross.setAttribute('x1', xc(i)); cross.setAttribute('x2', xc(i));
                cross.setAttribute('visibility', 'visible');
                const lines = [];
                if (r.averageScore != null) lines.push('<div class="sr-tip-row"><span class="sr-legend-line"></span>Average <strong>' + (Math.round(r.averageScore * 10) / 10) + '%</strong></div>');
                if (r.classPosition) lines.push('<div class="sr-tip-row sr-tip-plain">Position <strong>' + ordinal(r.classPosition) + (r.classSize ? ' of ' + r.classSize : '') + '</strong></div>');
                if (r.attendanceRate != null) lines.push('<div class="sr-tip-row"><span class="sr-legend-bar"></span>Attendance <strong>' + (Math.round(r.attendanceRate * 10) / 10) + '%</strong></div>');
                tip.innerHTML = '<div class="sr-tip-head">' + esc(r.term) + ' · ' + esc(r.session || 'Session not set') + (r.classLevel ? ' · ' + esc(r.classLevel) : '') + '</div>' + lines.join('') +
                    (r.source === 'manual' ? '<div class="sr-tip-note">Entered by hand</div>' : '');
                tip.hidden = false;
                const left = (xc(i) / width) * wrap.clientWidth;
                tip.style.left = Math.min(Math.max(left, 90), wrap.clientWidth - 90) + 'px';
            };
            const hide = () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); };
            hit.addEventListener('pointerenter', show);
            hit.addEventListener('pointerleave', hide);
            hit.addEventListener('focus', show);
            hit.addEventListener('blur', hide);
            hit.addEventListener('click', show); // touch
        });
    }

    /** Draw and keep it sized to its container. Returns a teardown function. */
    function mount(container, rows) {
        render(container, rows);
        let frame = 0;
        let lastWidth = container.clientWidth;
        const redraw = (force) => {
            if (force !== true && container.clientWidth === lastWidth) return;
            lastWidth = container.clientWidth;
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(() => render(container, rows));
        };
        const onTheme = () => redraw(true);
        const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(redraw) : null;
        if (ro) ro.observe(container);
        global.addEventListener('themechange', onTheme);
        return () => { if (ro) ro.disconnect(); global.removeEventListener('themechange', onTheme); };
    }

    global.StudentProgressChart = { mount, render, ordinal };
})(window);
