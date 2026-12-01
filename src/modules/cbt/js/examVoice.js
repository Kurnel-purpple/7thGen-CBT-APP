/**
 * examVoice.js — Voice Entry on the create-exam page.
 *
 * Two ways to speak the answers to objective questions:
 *
 *   QuestionVoice — straight onto the question list. Say "question 1 A" and
 *                   option A of question 1 turns green, exactly as if it had
 *                   been tapped (it calls the same setCorrectOption). The list
 *                   scrolls to that question and flashes it, so the teacher
 *                   sees every answer land.
 *   AnswerKeyVoice — inside the Answer Key modal: speech fills the key box as
 *                   "2. B" lines; "Apply Answers" applies them.
 *
 * Phrases (both):
 *   "1 A", "question 1 A", "one a", "to be" (2 B), "for see" (4 C)
 *   "B" alone        → the question after the last one said
 *   "undo"           → takes back the last answer
 *   "stop" / "done"  → stops listening
 *
 * Shown only when the school has the Voice Entry module and the browser can
 * listen (see js/voiceInput.js). Only one of the two listens at a time.
 */
(function (global) {
    'use strict';

    const $ = (id) => document.getElementById(id);

    function manager() {
        // examManager is a top-level const in examManager.js: reachable by
        // name from other classic scripts, but not as window.examManager.
        // eslint-disable-next-line no-undef
        return typeof examManager !== 'undefined' ? examManager : global.examManager;
    }

    function objective() {
        const m = manager();
        return (m && typeof m._objectiveQuestions === 'function') ? m._objectiveQuestions() : [];
    }

    function shorten(text, max) {
        const t = String(text || '').replace(/\s+/g, ' ').trim();
        return t.length > max ? t.slice(0, max - 1) + '…' : t;
    }

    function escapeHtml(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    /**
     * Check a heard answer against the actual question. Returns
     * { ok:true, q, answer, index, detail } or { ok:false, message }.
     * `answer` is the key letter (A–H, or T/F for true-false); `index` is the
     * option index for multiple choice.
     */
    function check(num, letter) {
        const list = objective();
        const q = list[num - 1];
        if (!q) {
            return { ok: false, message: `There's no question ${num} — this exam has ${list.length} objective question${list.length === 1 ? '' : 's'}.` };
        }
        if (q.type === 'mcq' || q.type === 'image_mcq') {
            if (!/^[A-H]$/.test(letter)) {
                return { ok: false, message: `Question ${num} needs an option letter.` };
            }
            const idx = letter.charCodeAt(0) - 65;
            const opts = q.options || [];
            if (idx >= opts.length) {
                return { ok: false, message: `Question ${num} has only ${opts.length} options — there's no ${letter}.` };
            }
            return { ok: true, q, answer: letter, index: idx, detail: shorten(opts[idx].text, 48) };
        }
        if (q.type === 'true_false') {
            if (letter === 'T' || letter === 'A') return { ok: true, q, answer: 'T', detail: 'True' };
            if (letter === 'F' || letter === 'B') return { ok: true, q, answer: 'F', detail: 'False' };
            return { ok: false, message: `Question ${num} is True/False — say "true" or "false".` };
        }
        if (q.type === 'fill_blank') {
            return { ok: false, message: `Question ${num} is fill-in-the-blank — type that answer.` };
        }
        return { ok: false, message: `Question ${num} can't be answered by voice.` };
    }

    /** Pick the recogniser guess that makes the most sense as answers. */
    function bestReading(alternatives, lastNum) {
        let best = null;
        alternatives.forEach((text, rank) => {
            const parsed = global.VoiceInput.parseAnswerKey(text);
            let cursor = lastNum;
            let valid = 0;
            parsed.items.forEach(it => {
                if (it.command) { valid += 1; return; }
                if (!it.answer) { if (it.num >= 1 && it.num <= objective().length) valid += 1; cursor = it.num - 1; return; }
                const num = it.num !== null && it.num !== undefined ? it.num : cursor + 1;
                if (check(num, it.answer).ok) valid += 1;
                cursor = num;
            });
            const score = valid * 10 - parsed.unclear.length - rank * 0.1;
            if (!best || score > best.score) best = { text, parsed, score };
        });
        return best;
    }

    /**
     * Run one heard phrase through a target. The target supplies:
     *   lastNum, apply(num, result), undo() → num|null, stop()
     * and optionally:
     *   select(num)  — "question N" alone: the next letter goes to N
     *   advance(num) — after N is answered, decide what's selected next
     *                  (otherwise lastNum = num, i.e. the following question)
     * Returns { added:[…], problems:[…] } for feedback.
     */
    function runPhrase(alternatives, target) {
        const reading = bestReading(alternatives, target.lastNum);
        const out = { added: [], problems: [] };
        if (!reading) return out;
        const { text, parsed } = reading;

        parsed.items.forEach(item => {
            if (item.command === 'stop') { target.stop(); return; }
            if (item.command === 'undo') {
                const num = target.undo();
                if (num !== null && num !== undefined) out.added.push({ undone: num });
                else out.problems.push('Nothing to undo.');
                return;
            }
            if (!item.answer) {
                const total = objective().length;
                if (item.num < 1 || item.num > total) {
                    out.problems.push(`There's no question ${item.num} — this exam has ${total} objective question${total === 1 ? '' : 's'}.`);
                } else {
                    if (target.select) target.select(item.num); else target.lastNum = item.num - 1;
                    out.added.push({ selected: item.num });
                }
                return;
            }
            const num = item.num !== null && item.num !== undefined ? item.num : target.lastNum + 1;
            const result = check(num, item.answer);
            if (!result.ok) { out.problems.push(result.message); return; }
            target.apply(num, result);
            if (target.advance) target.advance(num); else target.lastNum = num;
            out.added.push({ num, answer: result.answer, detail: result.detail });
        });

        if (!parsed.items.length && parsed.unclear.length) {
            out.problems.push(`Didn't catch an answer in “${shorten(text, 60)}”. Try “${target.lastNum + 1} A”.`);
        }
        return out;
    }

    function feedbackHtml(out) {
        const parts = out.added.map(a => a.selected !== undefined
            ? `Question ${a.selected} selected`
            : a.undone !== undefined
            ? `Undid question ${a.undone}`
            : `<strong>${a.num}. ${a.answer}</strong>${a.detail ? ` <span class="voice-detail">${escapeHtml(a.detail)}</span>` : ''}`);
        if (out.problems.length) {
            return { html: (parts.length ? parts.join(' · ') + '<br>' : '') + out.problems.map(escapeHtml).join('<br>'), tone: 'warn' };
        }
        return parts.length ? { html: parts.join(' · '), tone: 'ok' } : null;
    }

    let activeOwner = null; // whichever controller is listening

    function stopOthers(owner) {
        if (activeOwner && activeOwner !== owner) activeOwner.stop();
    }

    async function available() {
        return !!(global.VoiceInput && global.VoiceInput.isSupported() && await global.VoiceInput.isEnabled());
    }

    // ═════════════════════════════════════════════════════════════════════
    // QuestionVoice — speak straight onto the question list
    // ═════════════════════════════════════════════════════════════════════
    const QuestionVoice = (function () {
        // cursor: the SELECTED question (1-based objective number) — a letter
        // said on its own goes here. It moves to the next question after
        // every answer, spoken or tapped. null = past the last question.
        const st = { session: null, listening: false, lastNum: 0, cursor: null, history: [] };

        const takesLetter = (q) => q && (q.type === 'mcq' || q.type === 'image_mcq' || q.type === 'true_false');

        /** The next question after N that a letter can answer, or null. */
        function nextAfter(num) {
            const list = objective();
            for (let i = num; i < list.length; i++) if (takesLetter(list[i])) return i + 1;
            return null;
        }

        /** Highlight the selected question (and keep it highlighted through re-renders). */
        function paint() {
            document.querySelectorAll('#questions-container .question-summary-card.voice-current')
                .forEach(c => c.classList.remove('voice-current'));
            if (dock) dock.setTitle(st.listening && st.cursor ? 'Question ' + st.cursor + ' · say the answer' : 'Listening');
            if (!st.listening || !st.cursor) return;
            const q = objective()[st.cursor - 1];
            const card = q && cardFor(q.id);
            if (card) card.classList.add('voice-current');
        }

        function scrollToSelected() {
            const q = st.cursor && objective()[st.cursor - 1];
            const card = q && cardFor(q.id);
            if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }

        function setCursor(n, opts) {
            const scroll = !opts || opts.scroll !== false;
            st.cursor = n;
            st.lastNum = n ? n - 1 : objective().length;
            target.lastNum = st.lastNum;
            paint();
            if (scroll) scrollToSelected();
        }

        function cardFor(qId) {
            const container = $('questions-container');
            if (!container) return null;
            return Array.from(container.querySelectorAll('.question-summary-card'))
                .find(c => String(c.dataset.id) === String(qId)) || null;
        }

        function showCard(qId, opts) {
            const card = cardFor(qId);
            if (!card) return;
            card.classList.remove('q-collapsed');
            if (!opts || opts.scroll !== false) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
            global.VoiceInput.flash(card);
        }

        function snapshot(q) {
            return {
                qId: q.id,
                correct: (q.options || []).map(o => !!o.isCorrect),
                correctAnswer: Object.prototype.hasOwnProperty.call(q, 'correctAnswer') ? q.correctAnswer : undefined
            };
        }

        function answeredCount() {
            return objective().filter(q => {
                if (q.type === 'mcq' || q.type === 'image_mcq') return (q.options || []).some(o => o.isCorrect);
                if (q.type === 'true_false') return q.correctAnswer === 'true' || q.correctAnswer === 'false' || q.correctAnswer === true || q.correctAnswer === false;
                if (q.type === 'fill_blank') return !!(q.correctAnswer && String(q.correctAnswer).trim());
                return true;
            }).length;
        }

        const target = {
            lastNum: 0,
            apply(num, result) {
                const m = manager();
                st.history.push({ num, snap: snapshot(result.q) });
                st._applying = true;
                try {
                    if (result.q.type === 'true_false') {
                        m.setCorrectTF(result.q.id, result.answer === 'T' ? 'true' : 'false');
                    } else {
                        m.setCorrectOption(result.q.id, result.index);
                    }
                } finally { st._applying = false; }
                // Flash the answered card; the view follows the selection,
                // which advance() moves on to the next question.
                showCard(result.q.id, { scroll: false });
            },
            advance(num) {
                setCursor(nextAfter(num));
            },
            select(num) {
                setCursor(num);
            },
            undo() {
                const last = st.history.pop();
                if (!last) return null;
                const m = manager();
                const q = m.questions.find(x => String(x.id) === String(last.snap.qId));
                if (q) {
                    (q.options || []).forEach((o, i) => { o.isCorrect = !!last.snap.correct[i]; });
                    if (last.snap.correctAnswer === undefined) delete q.correctAnswer;
                    else q.correctAnswer = last.snap.correctAnswer;
                    m.renderQuestions();
                    showCard(q.id, { scroll: false });
                }
                setCursor(last.num); // the undone question is selected again
                return last.num;
            },
            stop() { stop(); }
        };

        // ── Floating dock (shared: VoiceInput.createDock, css/voice.css) ─
        let dock = null;
        function ensureDock() {
            if (dock) return dock;
            dock = global.VoiceInput.createDock({
                ariaLabel: 'Voice answers',
                onMic: stop,
                buttons: [
                    {
                        id: 'voice-dock-undo', label: 'Undo', icon: 'undo',
                        onClick: () => {
                            const num = target.undo();
                            setHeard(num !== null ? { html: `Undid question ${num}`, tone: 'ok' } : { html: 'Nothing to undo.', tone: 'warn' });
                            updateProgress();
                        }
                    },
                    { id: 'voice-dock-done', label: 'Done', primary: true, onClick: stop }
                ]
            });
            return dock;
        }

        function setHeard(fb) {
            if (fb) ensureDock().setHeard(fb.html, fb.tone);
        }

        function setInterim(text) {
            ensureDock().setInterim(text);
        }

        function updateProgress() {
            const total = objective().length;
            ensureDock().setProgress(total ? `${answeredCount()} of ${total} answered` : '');
        }

        function setListeningUi(on) {
            const d = ensureDock();
            if (on) d.show(); else d.hide();
            ['voice-mark-btn', 'mab-voice'].forEach(id => {
                const b = $(id);
                if (b) b.setAttribute('aria-pressed', on ? 'true' : 'false');
            });
        }

        function handlePhrase(alternatives) {
            target.lastNum = st.cursor ? st.cursor - 1 : objective().length;
            const out = runPhrase(alternatives, target);
            st.lastNum = target.lastNum;
            if (!st.cursor && out.added.some(a => a.num)) {
                out.problems.push('That was the last question. Say "question 5" to go back to one, or "done".');
            }
            const fb = feedbackHtml(out);
            if (fb) setHeard(fb);
            updateProgress();
            paint();
        }

        /**
         * Tapping an option while listening moves the selection on too, so
         * voice and taps can be mixed; and the highlight survives the list's
         * re-renders. Wrapped once.
         */
        function hookManager() {
            const m = manager();
            if (!m || m._voiceHooked) return;
            m._voiceHooked = true;
            const indexOf = (qId) => objective().findIndex(q => String(q.id) === String(qId)) + 1;
            ['setCorrectOption', 'setCorrectTF'].forEach((fn) => {
                const original = m[fn];
                m[fn] = function (qId) {
                    const out = original.apply(this, arguments);
                    if (st.listening && !st._applying) {
                        const n = indexOf(qId);
                        if (n > 0) { setCursor(nextAfter(n)); updateProgress(); }
                    }
                    return out;
                };
            });
            const render = m.renderQuestions;
            m.renderQuestions = function () {
                const out = render.apply(this, arguments);
                paint();
                return out;
            };
        }

        /** Next unanswered objective question, so "B" alone lands sensibly. */
        function firstUnansweredBefore() {
            const list = objective();
            const idx = list.findIndex(q => {
                if (q.type === 'mcq' || q.type === 'image_mcq') return !(q.options || []).some(o => o.isCorrect);
                if (q.type === 'true_false') return !(q.correctAnswer === 'true' || q.correctAnswer === 'false');
                return false;
            });
            return idx >= 0 ? idx : list.length;
        }

        function start() {
            if (st.listening || !global.VoiceInput) return;
            if (!objective().length) {
                Utils.showToast('Add or import your questions first, then speak the answers.', 'info');
                return;
            }
            stopOthers(api);
            activeOwner = api;
            hookManager();
            st.history = [];
            st.listening = true;
            setListeningUi(true);
            // Start on the first unanswered question (or the first one).
            const first = firstUnansweredBefore();
            setCursor(first < objective().length ? first + 1 : (nextAfter(0) || 1));
            setHeard({ html: 'Say the answer for the highlighted question — “B” — and it moves on by itself. Say “question 7” to jump, “undo” to take one back.', tone: '' });
            updateProgress();
            st.session = global.VoiceInput.listen({
                onPhrase: handlePhrase,
                onInterim: setInterim,
                onStateChange: (s) => {
                    if (s === 'stopped') {
                        st.listening = false;
                        st.session = null;
                        if (activeOwner === api) activeOwner = null;
                        setListeningUi(false);
                    }
                },
                onError: (message) => {
                    // The dock is closing; tell the teacher why.
                    Utils.showToast(message, 'error');
                }
            });
        }

        function stop() {
            if (st.session) st.session.stop();
            st.session = null;
            st.listening = false;
            if (activeOwner === api) activeOwner = null;
            setListeningUi(false);
            paint(); // clears the highlight
        }

        function toggle() {
            if (st.listening) stop();
            else start();
        }

        async function init() {
            if (!(await available())) return;
            ['voice-mark-btn', 'mab-voice'].forEach(id => {
                const b = $(id);
                if (b) b.hidden = false;
            });
            document.body.classList.add('voice-entry-on');
        }

        const api = { init, start, stop, toggle, _handlePhrase: handlePhrase, _state: st };
        return api;
    })();

    // ═════════════════════════════════════════════════════════════════════
    // AnswerKeyVoice — speak into the Answer Key modal's box
    // ═════════════════════════════════════════════════════════════════════
    const AnswerKeyVoice = (function () {
        const st = { session: null, listening: false, lastNum: 0, history: [] };

        function lineNumber(line) {
            const m = String(line).match(/^\s*(?:q\s*)?(\d+)\s*[.):\-]?\s*/i);
            return m ? parseInt(m[1], 10) : null;
        }

        function readLines() {
            const input = $('answer-key-input');
            const value = input ? input.value : '';
            return value ? value.split(/\r?\n/) : [];
        }

        function writeLines(lines, focusNum) {
            const input = $('answer-key-input');
            if (!input) return;
            input.value = lines.join('\n');
            const idx = lines.findIndex(l => lineNumber(l) === focusNum);
            if (idx >= 0) {
                const lineHeight = parseFloat(getComputedStyle(input).lineHeight) || 24;
                const top = idx * lineHeight;
                if (top < input.scrollTop || top > input.scrollTop + input.clientHeight - lineHeight) {
                    input.scrollTop = Math.max(0, top - input.clientHeight / 2);
                }
            }
        }

        const target = {
            lastNum: 0,
            apply(num, result) {
                const lines = readLines().filter(l => l.trim() !== '');
                const existing = lines.findIndex(l => lineNumber(l) === num);
                const newLine = `${num}. ${result.answer}`;
                let previousLine = null;
                if (existing >= 0) {
                    previousLine = lines[existing];
                    lines[existing] = newLine;
                } else {
                    // Keep numbered lines in order so the key reads top to bottom.
                    const after = lines.findIndex(l => {
                        const n = lineNumber(l);
                        return n !== null && n > num;
                    });
                    if (after >= 0) lines.splice(after, 0, newLine);
                    else lines.push(newLine);
                }
                writeLines(lines, num);
                st.history.push({ num, previousLine });
            },
            undo() {
                const last = st.history.pop();
                if (!last) return null;
                const lines = readLines().filter(l => l.trim() !== '');
                const idx = lines.findIndex(l => lineNumber(l) === last.num);
                if (idx >= 0) {
                    if (last.previousLine === null) lines.splice(idx, 1);
                    else lines[idx] = last.previousLine;
                }
                writeLines(lines, last.num);
                target.lastNum = st.history.length ? st.history[st.history.length - 1].num : 0;
                return last.num;
            },
            stop() { stop(); }
        };

        function answeredCount() {
            const seen = new Set();
            readLines().forEach(l => {
                const n = lineNumber(l);
                if (n !== null) seen.add(n);
            });
            return seen.size;
        }

        function setFeedback(html, tone) {
            const el = $('ak-voice-heard');
            if (!el) return;
            el.innerHTML = html;
            el.dataset.tone = tone || '';
        }

        function setInterim(text) {
            const el = $('ak-voice-interim');
            if (el) el.textContent = text ? `“${text}”` : '';
        }

        function updateProgress() {
            const el = $('ak-voice-progress');
            if (!el) return;
            const total = objective().length;
            el.textContent = total ? `${Math.min(answeredCount(), total)} of ${total} in the key` : '';
        }

        function setListeningUi(listening) {
            const wrap = $('ak-voice');
            const btn = $('ak-voice-btn');
            const label = $('ak-voice-label');
            if (wrap) wrap.classList.toggle('is-listening', listening);
            if (btn) {
                btn.setAttribute('aria-pressed', listening ? 'true' : 'false');
                btn.title = listening ? 'Stop listening' : 'Speak the answers';
            }
            if (label) label.textContent = listening ? 'Listening… tap to stop' : 'Speak answers';
            if (!listening) setInterim('');
        }

        function handlePhrase(alternatives) {
            target.lastNum = st.lastNum;
            const out = runPhrase(alternatives, target);
            st.lastNum = target.lastNum;
            const fb = feedbackHtml(out);
            if (fb) setFeedback(fb.html, fb.tone);
            updateProgress();
        }

        async function onOpen() {
            stop();
            st.lastNum = 0;
            st.history = [];
            const wrap = $('ak-voice');
            if (!wrap || !global.VoiceInput) return;
            wrap.hidden = true;
            setListeningUi(false);
            setFeedback('Say the question number and the answer — “1 A, 2 B, 3 C”. Say “undo” to take back the last one.', '');
            updateProgress();
            if (await available()) wrap.hidden = false;
        }

        function onClose() {
            stop();
        }

        function start() {
            if (st.listening || !global.VoiceInput) return;
            stopOthers(api);
            activeOwner = api;
            // Carry on from the highest question already in the box.
            const nums = readLines().map(lineNumber).filter(n => n !== null);
            st.lastNum = nums.length ? Math.max(...nums) : 0;
            st.listening = true;
            setListeningUi(true);
            st.session = global.VoiceInput.listen({
                onPhrase: handlePhrase,
                onInterim: setInterim,
                onStateChange: (s) => {
                    if (s === 'stopped') {
                        st.listening = false;
                        st.session = null;
                        if (activeOwner === api) activeOwner = null;
                        setListeningUi(false);
                    }
                },
                onError: (message) => setFeedback(escapeHtml(message), 'warn')
            });
        }

        function stop() {
            if (st.session) st.session.stop();
            st.session = null;
            st.listening = false;
            if (activeOwner === api) activeOwner = null;
            setListeningUi(false);
        }

        function toggle() {
            if (st.listening) stop();
            else start();
        }

        const api = { onOpen, onClose, toggle, start, stop, _handlePhrase: handlePhrase };
        return api;
    })();

    global.QuestionVoice = QuestionVoice;
    global.AnswerKeyVoice = AnswerKeyVoice;
})(window);
