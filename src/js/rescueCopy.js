/**
 * Rescue copy on the Master Admin page: a restorable zip of the whole server.
 * The rules (who, password, disk room, students in exams) are enforced in
 * pocketbase_setup/pb_hooks/rescue_copy.pb.js; this file is only the screen.
 *
 * Making the copy can take minutes on a big server. If the answer is lost on
 * the way (a dropped line or a proxy giving up), the page keeps asking the
 * server until the new copy shows up.
 */
(function (global) {
    'use strict';

    const $ = (id) => document.getElementById(id);
    const size = (bytes) => (bytes >= 1073741824 ? `${(bytes / 1073741824).toFixed(1)} GB`
        : bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);
    const mb = (n) => (n >= 1024 ? `${(n / 1024).toFixed(1)} GB` : `${n} MB`);
    const when = (iso) => {
        const d = new Date(iso);
        return isNaN(d.getTime()) ? '' : d.toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    };

    const rescueCopy = {
        state: null,
        mode: 'make',
        busy: false,

        async init() {
            if (!$('ma-rescue')) return;
            $('ma-rescue-make').addEventListener('click', () => this.openConfirm('make'));
            $('ma-rescue-get').addEventListener('click', () => this.openConfirm('link'));
            $('ma-rescue-form').addEventListener('submit', (event) => this.submit(event));
            document.querySelectorAll('[data-ma-close-rescue]').forEach((el) => {
                el.addEventListener('click', () => this.closeConfirm());
            });
            document.addEventListener('keydown', (event) => {
                if (event.key === 'Escape' && !$('ma-rescue-modal').hidden) this.closeConfirm();
            });
            await this.load();
        },

        send(body, timeoutMs) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs || 20000);
            return global.dataService.pb.send('/api/cbt/admin/rescue', {
                method: 'POST', body, requestKey: null, signal: controller.signal
            }).finally(() => clearTimeout(timer));
        },

        async load() {
            try {
                this.state = await this.send({ action: 'status' }, 60000);
                this.render();
                if (!this.busy) this.note('');
            } catch (error) {
                this.state = null;
                this.render();
                this.note(error?.status === 404
                    ? 'The server needs its latest update before this works.'
                    : 'Could not read the server. Check your connection and reload.', 'error');
            }
        },

        render() {
            const s = this.state;
            const last = s && s.latest;
            $('ma-rescue-meta').textContent = !s ? '' : last ? `Last made ${when(last.made)}, ${size(last.size)}` : 'None made yet';
            $('ma-rescue-make').disabled = this.busy || !s;
            $('ma-rescue-get').disabled = this.busy || !last;
        },

        note(message, type) {
            $('ma-rescue-note').textContent = message || '';
            $('ma-rescue-note').className = `hw-status ${type || ''}`;
        },

        async openConfirm(mode) {
            if (this.busy) return;
            this.mode = mode;
            try {
                this.state = await this.send({ action: 'status' }, 60000);
                this.render();
            } catch (error) {
                this.note('Could not reach the server. Nothing was changed.', 'error');
                return;
            }
            const s = this.state;
            const making = mode === 'make';
            $('ma-rescue-title').textContent = making ? 'Make a rescue copy' : 'Download the rescue copy';
            $('ma-rescue-lead').textContent = making
                ? `It copies every school's data and files (about ${mb(s.data_mb)}). While it is being made, nothing anyone saves goes through. That is usually a few seconds to a few minutes. The copy replaces the one made before.`
                : `The copy made ${when(s.latest.made)} (${size(s.latest.size)}).`;
            const warnings = [];
            if (making && s.in_exam) {
                warnings.push(`${s.in_exam === 1 ? '1 student was' : `${s.in_exam} students were`} active in an exam in the last 15 minutes. Their answers would wait until the copy is done. It is better to make it later.`);
            }
            if (making && s.free_mb !== null && s.free_mb < s.data_mb * 1.1 + 50) {
                warnings.push(`The server's disk has only ${mb(s.free_mb)} free, which is not enough for the copy.`);
            }
            $('ma-rescue-warnings').innerHTML = warnings.map((w) => `<p>${w}</p>`).join('');
            $('ma-rescue-warnings').hidden = !warnings.length;
            $('ma-rescue-anyway-row').hidden = !(making && s.in_exam);
            $('ma-rescue-anyway').checked = false;
            $('ma-rescue-password').value = '';
            $('ma-rescue-error').textContent = '';
            $('ma-rescue-submit').textContent = making ? 'Make and download' : 'Download';
            $('ma-rescue-submit').disabled = false;
            $('ma-rescue-modal').hidden = false;
            $('ma-rescue-password').focus();
        },

        closeConfirm() {
            if (this.busy) return;
            $('ma-rescue-modal').hidden = true;
            $('ma-rescue-password').value = '';
        },

        download(ticket) {
            const a = document.createElement('a');
            a.href = `${global.dataService.pb.baseUrl.replace(/\/+$/, '')}/api/cbt/admin/rescue/download?ticket=${encodeURIComponent(ticket)}`;
            a.rel = 'noopener';
            document.body.appendChild(a);
            a.click();
            a.remove();
        },

        async submit(event) {
            event.preventDefault();
            if (this.busy) return;
            const password = $('ma-rescue-password').value;
            if (!password) { $('ma-rescue-error').textContent = 'Type your password.'; return; }
            const making = this.mode === 'make';
            const before = this.state?.latest?.name || '';
            this.busy = true;
            $('ma-rescue-submit').disabled = true;
            $('ma-rescue-submit').textContent = making ? 'Making the copy...' : 'Getting the link...';
            $('ma-rescue-error').textContent = '';
            this.render();

            let answer = null;
            let refused = null;
            try {
                answer = await this.send({ action: making ? 'make' : 'link', password, anyway: $('ma-rescue-anyway').checked },
                    making ? 30 * 60 * 1000 : 30000);
            } catch (error) {
                if (error?.status && error.status < 500) refused = error;
                else if (!making) refused = error;
            }
            $('ma-rescue-password').value = '';
            $('ma-rescue-submit').disabled = false;
            $('ma-rescue-submit').textContent = making ? 'Make and download' : 'Download';

            if (refused) {
                this.busy = false;
                this.render();
                $('ma-rescue-error').textContent = (refused.status && refused.status < 500 && (refused.response?.message || refused.message)) ||
                    'Could not reach the server. Try again.';
                $('ma-rescue-password').focus();
                return;
            }

            $('ma-rescue-modal').hidden = true;
            if (answer) {
                this.busy = false;
                this.state = { ...this.state, latest: answer.latest };
                this.render();
                this.download(answer.ticket);
                this.note(`${answer.latest.name} (${size(answer.latest.size)}) is downloading. Keep it somewhere safe and private.`, 'success');
                return;
            }
            await this.watch(before);
        },

        /** The answer to "make" was lost: wait for the new copy to appear. */
        async watch(before) {
            this.note('Making the copy. This page will say when it is ready.', 'working');
            const started = Date.now();
            while (Date.now() - started < 30 * 60 * 1000) {
                await new Promise((resolve) => setTimeout(resolve, 5000));
                try {
                    const s = await this.send({ action: 'status' }, 20000);
                    if (s.latest && s.latest.name !== before) {
                        this.state = s;
                        this.busy = false;
                        this.render();
                        this.note(`The copy is ready (${size(s.latest.size)}). Click "Download last copy" to save it.`, 'success');
                        return;
                    }
                } catch (error) { /* still busy, or the line is down */ }
            }
            this.busy = false;
            await this.load();
            this.note('No new copy appeared after 30 minutes. Reload the page and try again.', 'error');
        }
    };

    global.rescueCopy = rescueCopy;
})(window);
