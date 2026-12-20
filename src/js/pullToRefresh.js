/**
 * Refresh without reloading the page: swipe down on touch screens; with a mouse,
 * move to the top bar and a refresh button shows under it for two seconds.
 *
 * Pull down while the list under your finger is at the top: a round indicator
 * follows the finger, spins while the page's own data is being fetched, and
 * goes away when it is done. The page itself is never reloaded, so filters,
 * the open section and the scroll position stay put.
 *
 *   PullToRefresh.init({
 *       onRefresh: async () => {...},   // fetch + redraw; may return anything
 *       canRefresh: () => true,         // optional: false = ignore the gesture
 *       keepsTyping: false              // optional: true = onRefresh puts unsaved typing back
 *   });
 *
 * It costs nothing until used: no timers, and every listener is passive, so
 * scrolling never waits for it.
 *
 * Both are off while a pop-up or the menu is open, while typing or when a field
 * on screen holds something typed, and in bulk-select mode. The swipe is also
 * ignored when any scrolled area under the finger is not at its
 * top, because there a downward swipe means "scroll up".
 */
(function () {
    'use strict';

    const TRIGGER = 72;         // px of indicator travel that starts a refresh
    const MAX_TRAVEL = 110;
    const RESISTANCE = 0.5;     // the indicator moves half as far as the finger
    const MIN_SPIN_MS = 600;    // long enough to be seen on a fast connection
    const MAX_SPIN_MS = 30000;  // never leave a spinner stuck on a dead network
    const COOLDOWN_MS = 3000;   // an exam hall swiping repeatedly must not hammer the server

    const BUTTON_MS = 2000;     // how long the mouse button stays
    const BUTTON_ZONE = 76;     // px under the top bar that still count as "near"

    let opts = null;
    const typedIn = new Set();  // fields the user has typed in, see hasTyping()
    let button = null;
    let buttonTimer = null;
    let atTop = false;          // mouse is in the top area; the button shows once per visit
    let el = null;
    let ring = null;
    let status = null;
    let gesture = null;         // { x, y, locked }
    let travel = 0;
    let refreshing = false;
    let lastDone = 0;

    const CSS = `
        html, body, .main-content, .panel-left-body, .panel-center { overscroll-behavior-y: contain; }
        .ptr-indicator {
            position: fixed; left: 50%; top: 0; z-index: 95; width: 42px; height: 42px;
            margin-left: -21px; border-radius: 50%; display: grid; place-items: center;
            background: var(--card-bg, #fff); color: var(--primary-color, #1A73E8);
            border: 1px solid var(--border-color, #E0E0E0);
            box-shadow: 0 4px 14px rgba(0,0,0,0.16);
            opacity: 0; visibility: hidden; pointer-events: none; will-change: transform, opacity;
        }
        .ptr-indicator.is-settling { transition: transform 0.22s ease, opacity 0.22s ease, visibility 0.22s; }
        .ptr-indicator.is-visible { visibility: visible; }
        .ptr-indicator svg { width: 22px; height: 22px; display: block; }
        .ptr-indicator circle { stroke-dasharray: 42 57; }
        .ptr-indicator.is-spinning svg { animation: ptr-spin 0.8s linear infinite; }
        .ptr-button {
            position: fixed; z-index: 95; width: 42px; height: 42px; margin: 0 0 0 -21px; padding: 0; border-radius: 50%;
            display: grid; place-items: center; cursor: pointer;
            background: var(--card-bg, #fff); color: var(--primary-color, #1A73E8);
            border: 1px solid var(--border-color, #E0E0E0); box-shadow: 0 4px 14px rgba(0,0,0,0.16);
            opacity: 0; visibility: hidden; transform: translateY(-8px);
            transition: opacity 0.16s ease, transform 0.16s ease, visibility 0.16s;
        }
        .ptr-button.is-visible { opacity: 1; visibility: visible; transform: none; }
        .ptr-button:hover { background: var(--primary-light, #E8F0FE); }
        .ptr-button:active { transform: scale(0.96); }
        .ptr-button svg { width: 20px; height: 20px; display: block; }
        [data-theme="dark"] .ptr-button { background: var(--dm-surface-2, #22263A); box-shadow: 0 4px 16px rgba(0,0,0,0.5); }
        [data-theme="dark"] .ptr-button:hover { background: var(--dm-surface-3, #2C3150); }
        .ptr-status { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
        [data-theme="dark"] .ptr-indicator { background: var(--dm-surface-2, #22263A); box-shadow: 0 4px 16px rgba(0,0,0,0.5); }
        @keyframes ptr-spin { to { transform: rotate(360deg); } }
        @media (prefers-reduced-motion: reduce) { .ptr-indicator.is-spinning svg { animation-duration: 2.4s; } }
    `;

    function build() {
        const style = document.createElement('style');
        style.textContent = CSS;
        document.head.appendChild(style);

        el = document.createElement('div');
        el.className = 'ptr-indicator';
        el.setAttribute('aria-hidden', 'true');
        el.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><circle cx="12" cy="12" r="9"/></svg>';
        ring = el.firstChild;
        document.body.appendChild(el);

        status = document.createElement('div');
        status.className = 'ptr-status';
        status.setAttribute('role', 'status');
        document.body.appendChild(status);
    }

    function topBar() {
        const bar = document.querySelector('.topbar, .main-header, header');
        const r = bar && bar.getBoundingClientRect();
        return r && r.height ? r : null;
    }

    /** Student dashboard on desktop has no top bar: the strip above its panels. */
    function pageTop() {
        const page = document.querySelector('.app-main-wrapper, .app-main') || document.body;
        const r = page.getBoundingClientRect();
        return { left: r.left, right: r.right, width: r.width, bottom: 56 };
    }

    /** Bottom edge of the top bar, so the indicator appears from just under it. */
    function topEdge() {
        const r = topBar();
        return r ? Math.max(0, Math.min(r.bottom, 160)) : 0;
    }

    function place(px, animate) {
        travel = px;
        el.classList.toggle('is-settling', !!animate);
        el.classList.toggle('is-visible', px > 0);
        el.style.opacity = String(Math.min(1, px / (TRIGGER * 0.7)));
        el.style.transform = `translateY(${px - 50}px)`;
        if (!refreshing) ring.style.transform = `rotate(${px * 3.2}deg)`;
    }

    function popupOpen() {
        const nodes = document.querySelectorAll('.modal, [role="dialog"], [aria-modal="true"], .cs-sheet-root');
        for (const n of nodes) {
            if (n.getClientRects().length && getComputedStyle(n).visibility !== 'hidden') return true;
        }
        return false;
    }

    /** Something the user typed that a redraw could wipe. Search boxes don't count. */
    function hasTyping() {
        for (const f of typedIn) {
            if (!f.isConnected || f.value === f.defaultValue) { typedIn.delete(f); continue; }
            if (f.getClientRects().length) return true;
        }
        return false;
    }

    function onTyped(e) {
        const f = e.target;
        if (!f.matches || !f.matches('textarea, input:not([type=checkbox]):not([type=radio]):not([type=file])')) return;
        if (/search|filter/i.test([f.type, f.id, f.className, f.name, f.placeholder].join(' '))) return;
        typedIn.add(f);
    }

    /** Reasons not to refresh at all, however it was asked for. */
    function busy() {
        if (refreshing || !opts) return true;
        if (Date.now() - lastDone < COOLDOWN_MS) return true;
        if (document.body.classList.contains('exam-bulk-mode')) return true;
        const a = document.activeElement;
        if (a && a.matches && a.matches('input, textarea, [contenteditable="true"]')) return true;
        if (document.querySelector('.app-sidebar.mobile-open')) return true;
        if (popupOpen()) return true;
        if (!opts.keepsTyping && hasTyping()) return true;
        return !!(opts.canRefresh && !opts.canRefresh());
    }

    function blocked(target) {
        if (!(target instanceof Element)) return true;
        if (target.closest('.app-sidebar, .sidebar-overlay, .modal, .bottom-nav, .mobile-bottom-nav, input, textarea, select, [contenteditable="true"], canvas')) return true;
        // Anything already scrolled under the finger: this swipe is a scroll.
        for (let n = target; n && n !== document.documentElement; n = n.parentElement) {
            if (n.scrollTop > 0) return true;
        }
        if ((document.scrollingElement || document.documentElement).scrollTop > 0) return true;
        return busy();
    }

    // ---- mouse: a button under the top bar ----

    function hideButton() {
        clearTimeout(buttonTimer);
        button.classList.remove('is-visible');
    }

    function hideSoon() {
        clearTimeout(buttonTimer);
        // Never take it away from under the pointer.
        buttonTimer = setTimeout(() => { if (button.matches(':hover')) hideSoon(); else hideButton(); }, BUTTON_MS);
    }

    function onMouse(e) {
        if (e.pointerType !== 'mouse') return;
        if (!atTop && e.clientY > 160) return;      // the usual case, kept cheap
        const bar = topBar() || pageTop();
        const inside = e.clientX >= bar.left && e.clientX <= bar.right;
        if (atTop) {
            if (inside && e.clientY <= bar.bottom + BUTTON_ZONE) return;
            atTop = false;
            hideButton();
            return;
        }
        if (!inside || e.clientY > bar.bottom || e.buttons) return;
        atTop = true;
        if (busy()) return;
        button.style.left = (bar.left + bar.width / 2) + 'px';
        button.style.top = (topEdge() + TRIGGER - 50) + 'px';       // where the spinner rests
        button.classList.add('is-visible');
        hideSoon();
    }

    function onButton() {
        hideButton();
        button.blur();
        if (busy()) return;         // something was opened or typed meanwhile
        el.style.top = topEdge() + 'px';
        el.style.left = button.style.left;
        run();
    }

    function onStart(e) {
        gesture = null;
        if (e.touches.length !== 1 || blocked(e.target)) return;
        gesture = { x: e.touches[0].clientX, y: e.touches[0].clientY, locked: false };
    }

    function onMove(e) {
        if (!gesture) return;
        if (e.touches.length !== 1) { cancel(); return; }
        const dx = e.touches[0].clientX - gesture.x;
        const dy = e.touches[0].clientY - gesture.y;
        if (!gesture.locked) {
            if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
            // Sideways swipes and upward scrolls are not ours.
            if (dy <= 0 || Math.abs(dx) > dy * 0.7) { gesture = null; return; }
            gesture.locked = true;
            gesture.y += 10;
            el.style.top = topEdge() + 'px';
            el.style.left = '';
        }
        place(Math.max(0, Math.min(MAX_TRAVEL, (dy - 10) * RESISTANCE)), false);
    }

    function cancel() {
        gesture = null;
        if (!refreshing && travel > 0) place(0, true);
    }

    function onEnd() {
        if (!gesture) return;
        const go = gesture.locked && travel >= TRIGGER;
        gesture = null;
        if (go) run();
        else if (travel > 0) place(0, true);
    }

    async function run() {
        if (refreshing) return;
        if (!navigator.onLine) {
            place(0, true);
            if (window.Utils && Utils.showToast) Utils.showToast('You are offline. Connect to the internet to refresh.', 'warning');
            return;
        }
        refreshing = true;
        ring.style.transform = '';
        place(TRIGGER, true);
        el.classList.add('is-spinning');
        status.textContent = 'Refreshing';
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        let ok = true;
        try {
            await Promise.all([
                Promise.race([
                    Promise.resolve().then(() => opts.onRefresh()),
                    wait(MAX_SPIN_MS).then(() => { throw new Error('refresh timed out'); })
                ]),
                wait(MIN_SPIN_MS)
            ]);
        } catch (error) {
            ok = false;
            console.warn('[PullToRefresh]', error);
        }
        refreshing = false;
        lastDone = Date.now();
        status.textContent = ok ? 'Up to date' : 'Could not refresh';
        place(0, true);
        setTimeout(() => { if (!refreshing) el.classList.remove('is-spinning'); }, 240);
        if (!ok && window.Utils && Utils.showToast) {
            Utils.showToast('Could not refresh. Check your connection and try again.', 'warning');
        }
    }

    window.PullToRefresh = {
        init(options) {
            const first = !opts;
            opts = options;
            if (!first) return;
            build();
            button = document.createElement('button');
            button.type = 'button';
            button.className = 'ptr-button';
            button.title = 'Refresh';
            button.setAttribute('aria-label', 'Refresh');
            button.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/><polyline points="21 3 21 8 16 8"/></svg>';
            button.addEventListener('click', onButton);
            document.body.appendChild(button);
            document.addEventListener('input', onTyped, { passive: true, capture: true });
            document.addEventListener('pointermove', onMouse, { passive: true });
            // The mouse left the window, usually over the top edge.
            document.documentElement.addEventListener('mouseleave', () => { atTop = false; hideButton(); });
            if (!('ontouchstart' in window) && !navigator.maxTouchPoints) return;
            document.addEventListener('touchstart', onStart, { passive: true });
            document.addEventListener('touchmove', onMove, { passive: true });
            document.addEventListener('touchend', onEnd, { passive: true });
            document.addEventListener('touchcancel', cancel, { passive: true });
        }
    };
})();
