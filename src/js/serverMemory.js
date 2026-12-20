/**
 * Server memory picker on the Master Admin page.
 * The rules (who, password, sizes) are enforced in
 * pocketbase_setup/pb_hooks/server_memory.pb.js; this file is only the screen.
 *
 * Changing memory restarts the server, so after a change the page asks the
 * server every few seconds until a freshly started one answers.
 */
(function (global) {
    'use strict';

    const HINTS = { 256: 'Holidays', 512: 'Quiet weeks', 1024: 'Normal term', 2048: 'Exam season' };
    const POLL_MS = 3000;
    const GIVE_UP_MS = 5 * 60 * 1000;

    const $ = (id) => document.getElementById(id);
    const label = (mb) => (mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`);

    const serverMemory = {
        state: null,
        picked: 0,
        busy: false,

        async init() {
            if (!$('ma-memory')) return;
            $('ma-memory-change').addEventListener('click', () => this.openConfirm());
            $('ma-memory-form').addEventListener('submit', (event) => this.submit(event));
            document.querySelectorAll('[data-ma-close-memory]').forEach((el) => {
                el.addEventListener('click', () => this.closeConfirm());
            });
            document.addEventListener('keydown', (event) => {
                if (event.key === 'Escape' && !$('ma-memory-modal').hidden) this.closeConfirm();
            });
            const link = $('ma-memory-link');
            if (link) {
                link.addEventListener('click', (event) => {
                    event.preventDefault();
                    if (global.closeSidebarMobile) global.closeSidebarMobile();
                    $('ma-memory').scrollIntoView({ behavior: 'smooth', block: 'start' });
                });
            }
            await this.load();
        },

        send(body, timeoutMs) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs || 15000);
            return global.dataService.pb.send('/api/cbt/admin/server-memory', {
                method: 'POST', body, requestKey: null, signal: controller.signal
            }).finally(() => clearTimeout(timer));
        },

        async load() {
            try {
                this.state = await this.send({ action: 'status' });
                this.picked = this.state.running_mb;
                this.render();
                this.note(this.state.configured ? '' : 'The Fly key has not been added to the server yet, so the size cannot be changed from here.');
            } catch (error) {
                this.state = null;
                this.render();
                this.note(error?.status === 404
                    ? 'The server needs its latest update before this works.'
                    : 'Could not read the server\'s memory. Check your connection and reload.', 'error');
            }
        },

        render() {
            const s = this.state;
            $('ma-memory-meta').textContent = !s ? '' : [
                s.running_mb ? `Running on ${label(s.running_mb)}` : 'Current size unknown',
                s.in_use_mb ? `${s.in_use_mb} MB in use` : ''
            ].filter(Boolean).join(', ');

            const locked = this.busy || !s || !s.configured;
            $('ma-memory-options').innerHTML = (s ? s.sizes : []).map((mb) => `
                <label class="ma-memory-option">
                    <input type="radio" name="ma-memory-size" value="${mb}" ${mb === this.picked ? 'checked' : ''} ${locked ? 'disabled' : ''}>
                    <span class="ma-memory-size">${label(mb)}</span>
                    <span class="ma-memory-hint">${mb === s.running_mb ? 'In use now' : HINTS[mb] || ''}</span>
                </label>`).join('');
            $('ma-memory-options').querySelectorAll('input').forEach((input) => {
                input.addEventListener('change', () => {
                    this.picked = Number(input.value);
                    this.updateButton();
                });
            });
            this.updateButton();
        },

        updateButton() {
            const s = this.state;
            const changed = !!s && this.picked && this.picked !== s.running_mb;
            $('ma-memory-change').disabled = this.busy || !s || !s.configured || !changed;
        },

        note(message, type) {
            $('ma-memory-note').textContent = message || '';
            $('ma-memory-note').className = `hw-status ${type || ''}`;
        },

        async openConfirm() {
            // Fresh numbers: the page may have been open since before an exam began.
            const picked = this.picked;
            $('ma-memory-change').disabled = true;
            try {
                this.state = await this.send({ action: 'status' });
            } catch (error) {
                this.updateButton();
                this.note('Could not reach the server. Nothing was changed.', 'error');
                return;
            }
            this.picked = picked;
            this.render();
            const s = this.state;
            if (picked === s.running_mb) return;

            $('ma-memory-title').textContent = `${s.running_mb ? label(s.running_mb) + ' to ' : 'Change to '}${label(picked)}`;
            const warnings = [];
            if (s.in_exam) {
                warnings.push(`${s.in_exam === 1 ? '1 student was' : `${s.in_exam} students were`} active in an exam in the last 15 minutes. It is safer to wait until they finish.`);
            }
            if (s.in_use_mb > picked) {
                warnings.push(`The server is using ${s.in_use_mb} MB now, which is more than ${label(picked)}. It may run slowly or stop.`);
            }
            $('ma-memory-warnings').innerHTML = warnings.map((w) => `<p>${w}</p>`).join('');
            $('ma-memory-warnings').hidden = !warnings.length;
            $('ma-memory-password').value = '';
            $('ma-memory-error').textContent = '';
            $('ma-memory-submit').textContent = `Restart with ${label(picked)}`;
            $('ma-memory-modal').hidden = false;
            $('ma-memory-password').focus();
        },

        closeConfirm() {
            if (this.busy) return;
            $('ma-memory-modal').hidden = true;
            $('ma-memory-password').value = '';
        },

        async submit(event) {
            event.preventDefault();
            if (this.busy) return;
            const password = $('ma-memory-password').value;
            if (!password) {
                $('ma-memory-error').textContent = 'Type your password.';
                return;
            }
            const size = this.picked;
            const oldBoot = this.state.boot;
            this.busy = true;
            $('ma-memory-submit').disabled = true;
            $('ma-memory-submit').textContent = 'Asking Fly...';
            $('ma-memory-error').textContent = '';

            let refused = null;
            try {
                await this.send({ action: 'set', size, password }, 100000);
            } catch (error) {
                // No status: the line dropped, which is also what it looks like when
                // Fly restarts the server before the answer gets back. Keep watching.
                if (error?.status) refused = error;
            }
            $('ma-memory-password').value = '';
            $('ma-memory-submit').disabled = false;
            $('ma-memory-submit').textContent = `Restart with ${label(size)}`;

            // A gateway error is Fly's own "server is down" page, not a refusal.
            if (refused && refused.status < 500) {
                this.busy = false;
                $('ma-memory-error').textContent = refused.response?.message || refused.message || 'The change was refused.';
                $('ma-memory-password').focus();
                return;
            }

            $('ma-memory-modal').hidden = true;
            this.render();
            await this.watch(oldBoot, size);
        },

        async watch(oldBoot, size) {
            const started = Date.now();
            this.note(`Restarting with ${label(size)}. The app is offline for every school until it is back.`, 'working');
            let back = null;
            while (Date.now() - started < GIVE_UP_MS) {
                await new Promise((resolve) => setTimeout(resolve, POLL_MS));
                try {
                    const answer = await this.send({ action: 'ping' }, 8000);
                    if (answer.boot !== oldBoot) { back = answer; break; }
                } catch (error) { /* still down */ }
            }
            this.busy = false;
            if (!back) {
                await this.load();
                this.note(`The server has not restarted after 5 minutes. Check it on fly.io, or run: fly scale memory ${size} -a gen7-cbt-app`, 'error');
                return;
            }
            await this.load();
            if (!this.state) return;
            if (this.state.running_mb === size) this.note(`Done. The server is back, running on ${label(size)}.`, 'success');
            else this.note(`The server restarted but is running on ${label(this.state.running_mb)}, not ${label(size)}. Try again.`, 'error');
        }
    };

    global.serverMemory = serverMemory;
})(window);
