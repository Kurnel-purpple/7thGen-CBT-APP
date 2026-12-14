/**
 * Exam Controller Module
 */

const takeExam = {
    _escapeHtml(str) {
        if (!str) return '';
        return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
    },
    exam: null,
    user: null,
    currentQuestionIndex: 0,
    answers: {}, // { questionId: selectedOptionId }
    flagged: {}, // { questionId: boolean }
    timer: null,
    _reopenedForExtension: false, // V2H: true if student re-enters after extension on completed exam
    _splitImageModeActive: false,
    _activeSplitImageQuestionIndex: null,

    // Seeded random shuffle for consistent scrambling per student
    scrambleArray: (array, seed) => {
        // Simple hash function to convert string seed to number
        const hashSeed = (str) => {
            let hash = 0;
            for (let i = 0; i < str.length; i++) {
                const char = str.charCodeAt(i);
                hash = ((hash << 5) - hash) + char;
                hash = hash & hash; // Convert to 32bit integer
            }
            return Math.abs(hash);
        };

        // Seeded random number generator (Mulberry32)
        const seededRandom = (seed) => {
            return () => {
                let t = seed += 0x6D2B79F5;
                t = Math.imul(t ^ t >>> 15, t | 1);
                t ^= t + Math.imul(t ^ t >>> 7, t | 61);
                return ((t ^ t >>> 14) >>> 0) / 4294967296;
            };
        };

        const random = seededRandom(hashSeed(String(seed)));
        const shuffled = [...array];

        // Fisher-Yates shuffle with seeded random
        for (let i = shuffled.length - 1; i > 0; i--) {
            const j = Math.floor(random() * (i + 1));
            [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
        }

        return shuffled;
    },

    getPrimaryQuestionImage: (question) => {
        if (question?.mediaAttachments?.[0]?.dataUrl) {
            return question.mediaAttachments[0].dataUrl;
        }
        return question?.image || null;
    },

    getQuestionImageAssets: (question) => {
        const assets = [];
        const seen = new Set();
        const pushAsset = (src, label) => {
            if (!src || seen.has(src)) return;
            seen.add(src);
            assets.push({
                src,
                label: label || 'Question Image'
            });
        };

        const primaryImage = takeExam.getPrimaryQuestionImage(question);
        if (primaryImage) {
            pushAsset(primaryImage, 'Reference Image');
        }

        if (Array.isArray(question?.mediaAttachments)) {
            question.mediaAttachments.forEach((media, index) => {
                if (media?.dataUrl) {
                    pushAsset(media.dataUrl, media.name || `Attachment ${index + 1}`);
                }
            });
        }

        if (question?.canvasImage) {
            pushAsset(question.canvasImage, 'Question Illustration');
        }

        return assets;
    },

    /**
     * Where "leave the exam" goes. Admission candidates are not students and
     * have no dashboard — they get a confirmation page that shows no score and
     * chases any unsent submission.
     */
    _exitUrl: () => (takeExam.isAdmission ? 'admission-complete.html' : 'student-dashboard.html'),

    init: async () => {
        console.log('🚀 Exam Controller v3.1 Loaded');
        // Auth Check
        const user = dataService.getCurrentUser();
        // "applicant" is a prospective student sitting an entrance exam. Same
        // engine, same offline guarantees — see src/modules/admissions/.
        if (!user || (user.role !== 'student' && user.role !== 'applicant')) {
            window.location.href = '../index.html';
            return;
        }
        takeExam.user = user;
        takeExam.isAdmission = user.role === 'applicant';
        document.getElementById('student-name').textContent = user.name;

        // Get Exam ID
        const params = new URLSearchParams(window.location.search);
        const examId = params.get('id');
        takeExam.mode = params.get('mode') || 'normal'; // 'normal' or 'resolve'
        takeExam.resultId = params.get('resultId');

        if (!examId) {
            takeExam.showAlert('Error', 'No exam was selected. Please go back and choose an exam to take.', () => window.location.href = takeExam._exitUrl());
            return;
        }

        // Already submitted on this computer, still waiting to upload: send it
        // instead of reopening the paper. Reopening is what used to load the
        // server's incomplete copy and lose answers.
        if (!takeExam.isAdmission && takeExam.mode !== 'resolve' &&
            await takeExam._handleQueuedSubmission(examId, user.id)) {
            return;
        }

        try {
            let exam = null;
            let isUsingCache = false;
            const useIndexedDB = window.idb && window.idb.isIndexedDBAvailable();

            if (takeExam.isAdmission) {
                // Admission candidates have no read access to `exams` at all,
                // so getExamById would only 403. Their paper was pre-cached by
                // the entry page before the timer started; the endpoint is the
                // fallback for a reload that lost local storage.
                takeExam.admissionContext = window.admissionsService?.getCandidateContext?.() || null;

                if (useIndexedDB) {
                    try {
                        exam = await window.idb.getExam(examId);
                    } catch (e) {
                        console.warn('Could not read cached admission exam:', e);
                    }
                }
                if (!exam) {
                    const cache = JSON.parse(localStorage.getItem('cbt_exam_cache') || '{}');
                    if (cache[examId]) exam = cache[examId];
                }
                if (!exam) {
                    const payload = await dataService.fetchAdmissionExam();
                    exam = dataService._mapExam(payload.exam);
                    exam.theoryInstructions = payload.exam.theory_instructions || '';
                    takeExam.admissionContext = {
                        ...(takeExam.admissionContext || {}),
                        startedAt: payload.candidate.startedAt,
                        candidateId: payload.candidate.candidateId,
                        fullName: payload.candidate.fullName,
                        examId: exam.id,
                        duration: exam.duration
                    };
                    window.admissionsService?.saveCandidateContext?.(takeExam.admissionContext);
                    if (useIndexedDB) {
                        try { await window.idb.saveExam(exam); } catch (e) { /* best effort */ }
                    }
                }

                // Only /redeem stamps started_at. Without it this attempt never
                // passed the window / released / device gates.
                if (!takeExam.admissionContext?.startedAt) {
                    takeExam.showAlert(
                        'Not Started',
                        'This test has not been started properly. Please enter your Access Code again.',
                        () => window.location.href = 'admission.html'
                    );
                    return;
                }
            } else {
                try {
                    exam = await dataService.getExamById(examId);

                    // Cache successful fetch to IndexedDB
                    if (exam && useIndexedDB) {
                        try {
                            await window.idb.saveExam(exam);
                        } catch (e) {
                            console.warn('Could not cache exam to IndexedDB:', e);
                        }
                    }
                } catch (fetchErr) {
                    console.warn('⚠️ Failed to fetch exam from server:', fetchErr.message);

                    // Try IndexedDB cache first (more storage capacity)
                    if (useIndexedDB) {
                        try {
                            exam = await window.idb.getExam(examId);
                            if (exam) {
                                isUsingCache = true;
                                console.log('📦 Using exam from IndexedDB cache');
                            }
                        } catch (idbErr) {
                            console.warn('Could not load from IndexedDB:', idbErr);
                        }
                    }

                    // Fallback to localStorage
                    if (!exam) {
                        const cache = JSON.parse(localStorage.getItem('cbt_exam_cache') || '{}');
                        if (cache[examId]) {
                            exam = cache[examId];
                            isUsingCache = true;
                            console.log('📦 Using exam from localStorage cache');
                        }
                    }
                }
            }

            if (!exam) throw new Error('Exam not found. Please check your network connection.');

            // V2C: Exam Snapshot Freezing — use frozen snapshot if resuming an attempt
            const snapshotKey = `attempt_snapshot_${examId}_${user.id}`;
            let isResumingSnapshot = false;
            if (window.idb && window.idb.isIndexedDBAvailable()) {
                try {
                    const snapshot = await window.idb.getDashboardCache(snapshotKey);
                    if (snapshot && snapshot.data) {
                        const snapshotExam = takeExam._normalizeExam(snapshot.data);
                        if (snapshotExam.questions.length > 0) {
                            console.log('[TakeExam] Resuming from frozen exam snapshot');
                            exam = snapshotExam;
                            isResumingSnapshot = true;
                        } else {
                            // Invalid snapshot (e.g. summary with questions:null was cached)
                            console.warn('[TakeExam] Invalid snapshot detected, discarding and refetching');
                            await window.idb.saveDashboardCache(snapshotKey, null);
                        }
                    }
                    // Freeze if no valid snapshot was loaded
                    if (!snapshot || !snapshot.data || !Array.isArray(snapshot.data?.questions) || snapshot.data.questions.length === 0) {
                        exam = takeExam._normalizeExam(exam);
                        if (exam.questions.length > 0) {
                            await window.idb.saveDashboardCache(snapshotKey, exam);
                            console.log('[TakeExam] Exam snapshot frozen for this attempt');
                        }
                    }
                } catch (e) {
                    console.warn('Snapshot save/load failed:', e);
                }
            }

            // Final normalization — ensures questions is always an array
            exam = takeExam._normalizeExam(exam);
            takeExam.exam = exam;

            // Show notice if using cached data
            if (isUsingCache) {
                takeExam.showNotice('⚠️ Offline mode: Using cached exam data. Your answers will be saved locally and synced when online.', 'warning');
            }

            // V2D: Check exam accessibility using trusted server time
            // IMPORTANT: Skip schedule check if resuming from snapshot (V2C: don't re-lock mid-attempt)
            if (exam.status === 'archived') {
                takeExam.showAlert('Archived', 'This exam has been archived and is no longer available.', () => window.location.href = takeExam._exitUrl());
                return;
            }

            const availability = dataService.resolveExamAvailability(exam);
            if (!availability.available && availability.reason === 'admin_locked') {
                takeExam.showAlert('Exam Unavailable', 'This exam has been temporarily locked by the school administrator.', () => window.location.href = takeExam._exitUrl());
                return;
            }

            if (!isResumingSnapshot) {
                if (!availability.available && availability.reason !== 'inactive') {
                    if (availability.reason === 'no_trusted_time_future_locked') {
                        takeExam.showAlert('Cannot Verify Time', 'Cannot verify exam start time right now. Please reconnect and try again.', () => window.location.href = takeExam._exitUrl());
                        return;
                    }
                    if (availability.reason === 'scheduled_future') {
                        const options = { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' };
                        const scheduledStr = availability.scheduledAt.toLocaleDateString('en-US', options);
                        takeExam.showAlert('Not Yet Available', `This exam is not yet available. It will be accessible on ${scheduledStr}.`, () => window.location.href = takeExam._exitUrl());
                        return;
                    }
                }
            }

            // Scramble sub-questions for image_multi (picture comprehension) questions
            // This must happen BEFORE the scrambleQuestions check so it applies regardless
            if (exam.scrambleQuestions) {
                exam.questions.forEach(q => {
                    if (q.type === 'image_multi' && q.subQuestions && q.subQuestions.length > 1) {
                        q.subQuestions = takeExam.scrambleArray([...q.subQuestions], user.id + q.id);
                    }
                });
            }

            if (takeExam.mode === 'resolve') {
                if (!takeExam.resultId) throw new Error('No Result ID for Resolution Mode');
                // Fetch existing result
                // We use getResults but filter for client side (Optimization: need getResultById)
                const results = await dataService.getResults({ studentId: user.id });
                const result = results.find(r => r.id === takeExam.resultId);
                if (!result) throw new Error('Result not found');

                // Identify Resolved Flags
                const flags = result.flags || {};
                const now = new Date();
                const resolvedFlags = Object.entries(flags)
                    .filter(([k, v]) => v && typeof v === 'object' && v.status === 'resolved' && new Date(v.deadline) > now); // Only active deadlines

                if (resolvedFlags.length === 0) {
                    takeExam.showAlert('No Issues', 'No active resolved flags to review.', () => window.location.href = takeExam._exitUrl());
                    return;
                }

                takeExam.resolvedFlags = resolvedFlags; // [[qId, val], ...]
                takeExam.resolvedDeadline = new Date(Math.min(...resolvedFlags.map(f => new Date(f[1].deadline))));

                // Load existing answers
                takeExam.answers = result.answers || {};
                takeExam.flagged = result.flags || {};

                // Limit Questions to only flagged ones
                const qIdsToCheck = new Set(resolvedFlags.map(f => f[0]));
                // We will hide others but keep indexes consistent or just filter? 
                // Better to filter `takeExam.exam.questions` for rendering, 
                // invalidating original indexes. But `selectAnswer` relies on ID mostly.
                // palette relies on index.
                // Let's filter the view but map currentQuestionIndex to the subset.
                takeExam.subsetQuestions = takeExam.exam.questions.filter(q => qIdsToCheck.has(q.id));

                document.getElementById('exam-title').textContent = `Review: ${exam.title}`;
            } else {
                await takeExam.loadProgress(); // Restore auto-saves

                // Apply question scrambling if enabled
                // Only scramble objective questions, keep theory questions at the end
                if (exam.scrambleQuestions) {
                    console.log('🔀 Scrambling questions for student:', user.id);
                    const objectiveQuestions = exam.questions.filter(q => q.type !== 'theory');
                    const theoryQuestions = exam.questions.filter(q => q.type === 'theory');

                    const scrambledObjective = takeExam.scrambleArray(
                        [...objectiveQuestions],
                        user.id
                    );

                    // Combine scrambled objective questions with theory questions at the end
                    takeExam.exam.questions = [...scrambledObjective, ...theoryQuestions];
                }
            }

            // Proctoring gate. Runs before anything is drawn, so a locked attempt
            // never shows the student the paper again. startExamSession opens the
            // attempt row AND reports its state, so this costs no extra request.
            if (takeExam.mode !== 'resolve') {
                const session = await dataService.startExamSession(examId, user.id, user.name);
                if (await takeExam._blockIfBreached(session)) return;
                // Fresh attempt but this device restored answers: if a teacher
                // rejected the last submission, those answers belong to it and
                // the student starts from scratch. One request, and only in this
                // rare case (a normal submit already clears the saved answers).
                if (session && session.existed === false && Object.keys(takeExam.answers || {}).length) {
                    await takeExam._dropRejectedProgress();
                }
            }

            // The admin's school-wide proctoring switch overrides the exam's own
            // setting while it is on (Settings > Exam Security).
            await takeExam._applySchoolProctoring();

            takeExam.renderHeader();
            takeExam.setupPalette();
            // V2E: Now that palette buttons exist, mark restored answered/flagged questions
            if (takeExam.mode !== 'resolve') {
                takeExam.exam.questions.forEach((q, i) => takeExam.updatePaletteBtn(i));
            }
            takeExam.renderAllQuestions();
            // Start code (Exam Security): asked every time the paper opens,
            // and the timer only starts once it is accepted.
            await takeExam._requireStartCode();
            takeExam.startTimer();
            takeExam._startProctoring();
            takeExam._startHallCheck();

            // Listeners
            document.getElementById('submit-btn').onclick = takeExam.showSubmitModal;

            // Setup network monitoring for exam session
            takeExam.setupNetworkMonitoring();

            // Setup periodic auto-save (every 30 seconds)
            takeExam.autoSaveInterval = setInterval(() => {
                takeExam._isAutoSave = true;
                takeExam.saveProgress().finally(() => { takeExam._isAutoSave = false; });
                console.log('💾 Auto-saved progress');
            }, 30000);

        } catch (err) {
            console.error(err);
            const msg = (err.message || '').toLowerCase();
            if (msg.includes('fetch') || msg.includes('network') || msg.includes('timeout')) {
                takeExam.showAlert('Connection Error', 'Unable to load the exam. Please check your internet connection and try again.', () => window.location.href = takeExam._exitUrl());
            } else if (msg.includes('not found') || msg.includes('404')) {
                takeExam.showAlert('Exam Not Found', 'This exam could not be found. It may have been removed by your teacher.', () => window.location.href = takeExam._exitUrl());
            } else {
                takeExam.showAlert('Error', 'Something went wrong while loading the exam. Please try again.\n\nDetails: ' + err.message, () => window.location.href = takeExam._exitUrl());
            }
        }
    },

    renderHeader: () => {
        if (takeExam.mode === 'resolve') {
            document.getElementById('exam-title').textContent = `Resolution Review: ${takeExam.exam.title}`;
        } else {
            document.getElementById('exam-title').textContent = takeExam.exam.title;
        }
        document.getElementById('exam-subject').textContent = takeExam.exam.subject;
    },

    setSplitImageMode: (enabled) => {
        const container = document.querySelector('.exam-container');
        const panel = document.getElementById('exam-image-panel');
        if (!container || !panel) return;

        container.classList.toggle('split-image-mode', enabled);
        panel.hidden = !enabled;
        takeExam._splitImageModeActive = enabled;
        if (!enabled) {
            takeExam._activeSplitImageQuestionIndex = null;
        }
    },

    closeSplitImagePanel: () => {
        const panel = document.getElementById('exam-image-panel');
        if (panel) {
            panel.innerHTML = `
                <div class="exam-image-panel-inner">
                    <div class="exam-image-panel-empty">
                        <h3>Reference Image</h3>
                        <p>Click any question image when you want to view it in split screen.</p>
                    </div>
                </div>
            `;
        }
        takeExam.setSplitImageMode(false);
    },

    openSplitImagePanel: (index = takeExam.currentQuestionIndex, preferredSrc = null) => {
        const panel = document.getElementById('exam-image-panel');
        if (!panel) return;

        const card = document.getElementById(`q-card-${index}`);
        if (!card) {
            takeExam.closeSplitImagePanel();
            return;
        }

        const encodedAssets = card.dataset.imageAssets;
        if (!encodedAssets) {
            takeExam.closeSplitImagePanel();
            return;
        }

        let assets = [];
        try {
            assets = JSON.parse(decodeURIComponent(encodedAssets));
        } catch (e) {
            console.warn('[TakeExam] Could not parse question image assets:', e);
            takeExam.closeSplitImagePanel();
            return;
        }

        if (!Array.isArray(assets) || assets.length === 0) {
            takeExam.closeSplitImagePanel();
            return;
        }

        if (preferredSrc) {
            const preferredIndex = assets.findIndex(asset => asset.src === preferredSrc);
            if (preferredIndex > 0) {
                const [preferredAsset] = assets.splice(preferredIndex, 1);
                assets.unshift(preferredAsset);
            }
        }

        const questionNumber = card.dataset.questionNumber || `${index + 1}`;
        const inner = document.createElement('div');
        inner.className = 'exam-image-panel-inner';
        const header = document.createElement('div');
        header.className = 'exam-image-panel-header';
        const headerRow = document.createElement('div');
        headerRow.className = 'exam-image-panel-header-row';
        const leftDiv = document.createElement('div');
        const kicker = document.createElement('span');
        kicker.className = 'exam-image-panel-kicker';
        kicker.textContent = `Question ${questionNumber}`;
        leftDiv.appendChild(kicker);
        const h3 = document.createElement('h3');
        h3.textContent = `Reference Image${assets.length > 1 ? 's' : ''}`;
        leftDiv.appendChild(h3);
        headerRow.appendChild(leftDiv);
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'exam-image-panel-close';
        closeBtn.setAttribute('aria-label', 'Close split image view');
        closeBtn.textContent = '×';
        closeBtn.addEventListener('click', takeExam.closeSplitImagePanel);
        headerRow.appendChild(closeBtn);
        header.appendChild(headerRow);
        inner.appendChild(header);
        const stack = document.createElement('div');
        stack.className = 'exam-image-stack';
        assets.forEach((asset, assetIndex) => {
            const frame = document.createElement('div');
            frame.className = 'exam-image-frame';
            const img = document.createElement('img');
            img.src = typeof asset.src === 'string' ? asset.src : '';
            img.alt = typeof asset.label === 'string' ? asset.label : `Question ${questionNumber} image ${assetIndex + 1}`;
            frame.appendChild(img);
            const footer = document.createElement('div');
            footer.className = 'exam-image-frame-footer';
            const span = document.createElement('span');
            span.textContent = typeof asset.label === 'string' ? asset.label : `Image ${assetIndex + 1}`;
            footer.appendChild(span);
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'exam-image-panel-btn';
            btn.textContent = 'Open Full Screen';
            btn.addEventListener('click', () => takeExam.showImageLightbox(typeof asset.src === 'string' ? asset.src : ''));
            footer.appendChild(btn);
            frame.appendChild(footer);
            stack.appendChild(frame);
        });
        inner.appendChild(stack);
        panel.innerHTML = '';
        panel.appendChild(inner);

        takeExam._activeSplitImageQuestionIndex = index;
        takeExam.setSplitImageMode(true);
    },

    setupPalette: () => {
        const grid = document.getElementById('question-palette');
        const questions = (takeExam.mode === 'resolve' ? takeExam.subsetQuestions : takeExam.exam.questions) || [];

        // Separate objective and theory questions
        const objectiveQuestions = questions.filter(q => q.type !== 'theory');
        const theoryQuestions = questions.filter(q => q.type === 'theory');
        const sortedQuestions = [...objectiveQuestions, ...theoryQuestions];

        let html = '';

        // Add objective questions section
        if (objectiveQuestions.length > 0) {
            html += sortedQuestions.slice(0, objectiveQuestions.length).map((q, i) => {
                return `
                <button class="palette-btn" id="palette-btn-${i}" onclick="takeExam.scrollToQuestion(${i})">
                    ${i + 1}
                </button>
            `;
            }).join('');
        }

        // Add theory questions section with visual separator
        if (theoryQuestions.length > 0) {
            if (objectiveQuestions.length > 0) {
                html += `<div style="grid-column: 1 / -1; height: 1px; background: var(--border-color); margin: 10px 0;"></div>`;
                html += `<div style="grid-column: 1 / -1; font-size: 0.75rem; color: var(--light-text); margin-bottom: 5px; font-weight: 600;">THEORY</div>`;
            }
            html += sortedQuestions.slice(objectiveQuestions.length).map((q, i) => {
                const actualIndex = objectiveQuestions.length + i;
                return `
                <button class="palette-btn palette-btn-theory" id="palette-btn-${actualIndex}" onclick="takeExam.scrollToQuestion(${actualIndex})" style="background: var(--accent-color); opacity: 0.3;">
                    ${actualIndex + 1}
                </button>
            `;
            }).join('');
        }

        grid.innerHTML = html;
    },

    startTimer: () => {
        if (takeExam.mode === 'resolve') {
            // Timer till deadline
            const now = Date.now();
            const remainMs = takeExam.resolvedDeadline - now;
            const durationMin = remainMs / (1000 * 60);

            if (durationMin <= 0) {
                takeExam.showAlert('Time Expired', 'Review time expired.', () => window.location.href = takeExam._exitUrl());
                return;
            }

            takeExam.timer = new Timer(durationMin, (timeStr, remaining) => {
                const el = document.getElementById('timer');
                el.textContent = '⏱ ' + timeStr;
                el.style.color = 'red';
            }, () => {
                takeExam.showNotice('Time is up for review! Submitting updates.', 'warning');
                takeExam.submit();
            });
            takeExam.timer.start();
            return;
        }

        // Admission candidates run on WALL CLOCK from the server-stamped start,
        // not on time-in-app. Resuming after a dropout is allowed, but the
        // disconnect burns the candidate's own exam time — so going offline
        // deliberately gains nothing, while a brief network blip doesn't
        // destroy a legitimate attempt. Extensions don't apply to entrance
        // exams, so this path skips them entirely.
        if (takeExam.isAdmission && takeExam.admissionContext?.startedAt) {
            const remainingMs = window.admissionsService.getRemainingMs(
                takeExam.admissionContext.startedAt,
                takeExam.exam.duration
            );

            if (remainingMs !== null && remainingMs <= 0) {
                takeExam.showNotice('Your time has already expired. Submitting your answers.', 'warning');
                takeExam.submit();
                return;
            }

            takeExam.timer = new Timer(remainingMs / 60000, (timeStr, remaining) => {
                const el = document.getElementById('timer');
                el.textContent = timeStr;
                if (remaining < 300) el.classList.add('timer-warning');
            }, () => {
                takeExam.showNotice('Time is up! Submitting your exam automatically.', 'warning');
                takeExam.submit();
            });
            takeExam.timer.start();
            return;
        }

        let duration = takeExam.exam.duration;
        let extraMinutes = 0;

        // Check for global extension
        if (takeExam.exam.globalExtension) {
            const ext = takeExam.exam.globalExtension;
            if (ext.addedMinutes) {
                extraMinutes = Math.max(extraMinutes, ext.addedMinutes);
            } else if (ext.multiplier) {
                extraMinutes = Math.max(extraMinutes, Math.round(duration * (ext.multiplier - 1)));
            }
        }

        // Check for individual extension
        if (takeExam.exam.extensions && takeExam.exam.extensions[takeExam.user.id]) {
            const ext = takeExam.exam.extensions[takeExam.user.id];
            if (ext.addedMinutes) {
                extraMinutes = Math.max(extraMinutes, ext.addedMinutes);
            } else if (ext.multiplier) {
                extraMinutes = Math.max(extraMinutes, Math.round(duration * (ext.multiplier - 1)));
            }
        }

        // V2H: If student is re-entering after a completed submission was reopened via extension,
        // they already used their full original time — only give them the extension minutes
        if (takeExam._reopenedForExtension && extraMinutes > 0) {
            console.log(`[Extension] Reopened exam — timer set to extension only: ${extraMinutes} min (original ${duration} min already used)`);
            duration = extraMinutes;
        } else {
            duration += extraMinutes;
        }

        takeExam.timer = new Timer(duration, (timeStr, remaining) => {
            const el = document.getElementById('timer');
            el.textContent = timeStr;
            if (remaining < 300) {
                el.classList.add('timer-warning');
            }
        }, () => {
            takeExam.showNotice('Time is up! Submitting your exam automatically.', 'warning');
            takeExam.submit();
        });

        // A retake granted after a proctoring breach resumes the clock where the
        // breach stopped it, plus whatever extra time the teacher attached.
        // Without this the branch above hands back the full original duration,
        // which would turn the penalty into a free second sitting.
        const resume = Number(takeExam._resumeSeconds);
        if (Number.isFinite(resume) && resume > 0) {
            takeExam.timer.setRemaining(resume + (extraMinutes * 60));
            console.log(`[Extension] Retake resuming with ${resume}s left + ${extraMinutes}min granted`);
        }

        takeExam.timer.start();
    },

    renderAllQuestions: () => {
        const container = document.getElementById('question-area');
        const questions = takeExam.mode === 'resolve' ? takeExam.subsetQuestions : takeExam.exam.questions;
        const restoredCount = Object.keys(takeExam.answers || {}).length;
        if (restoredCount > 0) {
            console.log(`[RenderQuestion] rendering ${questions.length} questions with ${restoredCount} restored selections`);
        }

        // Separate objective and theory questions
        const objectiveQuestions = questions.filter(q => q.type !== 'theory');
        const theoryQuestions = questions.filter(q => q.type === 'theory');
        const sortedQuestions = [...objectiveQuestions, ...theoryQuestions];

        let htmlContent = '';

        // Show general exam instructions if set by teacher
        if (takeExam.exam.instructions && takeExam.exam.instructions.trim()) {
            const escapedInstructions = takeExam.exam.instructions
                .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
                .replace(/\n/g, '<br>');
            htmlContent += `
                <div style="margin: 0 0 20px 0; padding: 15px 20px; background: var(--inner-bg); border-left: 4px solid var(--primary-color); border-radius: 4px;">
                    <h4 style="margin: 0 0 8px 0; font-size: 0.9rem; color: var(--primary-color); font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px;">General Instructions</h4>
                    <p style="margin: 0; font-size: 0.9rem; color: var(--text-color); line-height: 1.6;">${escapedInstructions}</p>
                </div>
            `;
        }

        // Add section header for objective questions if there are theory questions
        if (objectiveQuestions.length > 0 && theoryQuestions.length > 0) {
            htmlContent += `
                <div style="margin: 0 0 20px 0; padding: 15px; background: var(--inner-bg); border-left: 4px solid var(--primary-color); border-radius: 4px;">
                    <h3 style="margin: 0; font-size: 1.2rem; color: var(--primary-color);">Section A: Objective Questions</h3>
                    <p style="margin: 5px 0 0 0; font-size: 0.9rem; color: var(--light-text);">Choose the correct answer for each question</p>
                </div>
            `;
        }

        htmlContent += sortedQuestions.map((q, index) => {
            // Add theory section header before first theory question
            let sectionHeader = '';
            const imageAssets = takeExam.getQuestionImageAssets(q);
            const encodedImageAssets = imageAssets.length > 0
                ? encodeURIComponent(JSON.stringify(imageAssets))
                : '';

            // Insert instruction banner if one is set on this question (stored as q.topInstruction)
            if (q.topInstruction) {
                sectionHeader += `
                    <div style="margin: 14px 0 4px; padding: 10px 16px;
                        background: linear-gradient(135deg, rgba(245,158,11,0.12), rgba(251,191,36,0.07));
                        border-left: 4px solid #f59e0b; border-radius: 6px;
                        font-style: italic; font-size: 0.88rem; color: var(--text-color);">
                        ${takeExam._escapeHtml(q.topInstruction)}
                    </div>
                `;
            }

            if (q.type === 'theory' && index === sortedQuestions.findIndex(qq => qq.type === 'theory')) {
                const theoryInstructions = takeExam.exam.theoryInstructions || 'Provide detailed written answers';

                sectionHeader += `
                    <div style="margin: 40px 0 20px 0; padding: 15px; background: var(--inner-bg); border-left: 4px solid var(--accent-color); border-radius: 4px;">
                        <h3 style="margin: 0; font-size: 1.2rem; color: var(--accent-color);">Section B: Theory Questions</h3>
                        <p style="margin: 5px 0 0 0; font-size: 0.9rem; color: var(--light-text);">${takeExam._escapeHtml(theoryInstructions)}</p>
                    </div>
                `;
            }

            const isFlagged = takeExam.flagged[q.id];

            // Build options HTML based on Type
            let optionsHtml = '';

            if (!q.type || q.type === 'mcq' || q.type === 'image_mcq') {
                let imgHtml = '';
                const primaryImage = takeExam.getPrimaryQuestionImage(q);
                if (q.type === 'image_mcq' && primaryImage) {
                    imgHtml = `<div class="question-split-trigger" style="margin-bottom:15px; cursor:pointer;" onclick="takeExam.openSplitImagePanel(${index}, '${primaryImage.replace(/'/g, "\\'")}')"><img src="${primaryImage}" style="max-width:100%; max-height:250px; border-radius:4px;"><div class="question-inline-media-note">Click image to open it in split view.</div></div>`;
                }

                optionsHtml = imgHtml + q.options.map((opt) => {
                    const isSelected = takeExam.answers[q.id] === opt.id;
                    return `
                    <label class="option-label ${isSelected ? 'selected' : ''}">
                        <input type="radio" name="option-${q.id}" class="option-input" value="${opt.id}" ${isSelected ? 'checked' : ''} onchange="takeExam.selectAnswer('${q.id}', '${opt.id}')">
                        <span>${takeExam._escapeHtml(opt.text)}</span>
                    </label>
                    `;
                }).join('');

            } else if (q.type === 'true_false') {
                optionsHtml = q.options.map((opt) => {
                    const isSelected = takeExam.answers[q.id] === opt.id;
                    return `
                    <label class="option-label ${isSelected ? 'selected' : ''}">
                        <input type="radio" name="option-${q.id}" class="option-input" value="${opt.id}" ${isSelected ? 'checked' : ''} onchange="takeExam.selectAnswer('${q.id}', '${opt.id}')">
                        <span>${takeExam._escapeHtml(opt.text)}</span>
                    </label>
                    `;
                }).join('');

            } else if (q.type === 'fill_blank') {
                const val = takeExam._escapeHtml(takeExam.answers[q.id] || '');
                optionsHtml = `
                    <div class="form-group">
                        <input type="text" class="form-control" placeholder="Type your answer here..." value="${val}" oninput="takeExam.selectAnswer('${q.id}', this.value)">
                    </div>
                `;

            } else if (q.type === 'match') {
                const userPairs = takeExam.answers[q.id] || {};

                optionsHtml = q.pairs.map((pair, idx) => {
                    const currentVal = userPairs[idx] || '';
                    const dropdownOpts = q.pairs.map(p => `
                        <option value="${takeExam._escapeHtml(p.right)}" ${currentVal === p.right ? 'selected' : ''}>${takeExam._escapeHtml(p.right)}</option>
                    `).join('');

                    return `
                    <div style="display:flex; align-items:center; margin-bottom:10px; gap:10px;">
                        <span style="flex:1; font-weight:500;">${takeExam._escapeHtml(pair.left)}</span>
                        <span>=</span>
                        <select class="form-control" style="flex:1" onchange="takeExam.selectAnswer('${q.id}', { index: ${idx}, value: this.value })">
                            <option value="">Select...</option>
                            ${dropdownOpts}
                        </select>
                    </div>
                    `;
                }).join('');
            } else if (q.type === 'theory') {
                const val = takeExam._escapeHtml(takeExam.answers[q.id] || '');
                optionsHtml = `
                    <div class="form-group">
                        <textarea class="form-control" rows="8" placeholder="Write your answer here..." oninput="takeExam.selectAnswer('${q.id}', this.value)" style="resize: vertical; min-height: 150px;">${val}</textarea>
                        <p style="margin-top: 8px; font-size: 0.85rem; color: var(--light-text); font-style: italic;">
                            💡 Tip: Provide a detailed and well-structured answer
                        </p>
                    </div>
                `;
            } else if (q.type === 'image_multi') {
                // Picture Comprehension: One image with multiple sub-questions (A-E options each)
                let imgHtml = '';
                const primaryImage = takeExam.getPrimaryQuestionImage(q);
                if (primaryImage) {
                    imgHtml = `<div class="question-split-trigger" style="margin-bottom: 20px; text-align: center; cursor: pointer;" onclick="takeExam.openSplitImagePanel(${index}, '${primaryImage.replace(/'/g, "\\'")}')">
                        <img src="${primaryImage}" style="max-width: 100%; max-height: 400px; border-radius: 8px; border: 1px solid var(--border-color); box-shadow: 0 4px 12px rgba(0,0,0,0.1);">
                        <div class="question-inline-media-note">Click image to open it in split view.</div>
                    </div>`;
                }

                // Get current answers for this question (stored as object: { subQId: 'A', ... })
                const userAnswers = takeExam.answers[q.id] || {};

                const subQuestionsHtml = q.subQuestions.map((subQ) => {
                    const currentAnswer = userAnswers[subQ.id] || '';
                    return `
                    <div style="margin-bottom: 15px; padding: 12px; background: var(--inner-bg); border-radius: 8px;">
                        <div style="font-weight: 600; margin-bottom: 10px; color: var(--primary-color);">Question ${subQ.number}</div>
                        <div style="display: flex; gap: 10px; flex-wrap: wrap;">
                            ${['A', 'B', 'C', 'D', 'E'].map(opt => `
                                <label class="option-label ${currentAnswer === opt ? 'selected' : ''}" style="min-width: 50px; justify-content: center;">
                                    <input type="radio" name="subq-${q.id}-${subQ.id}" value="${opt}" ${currentAnswer === opt ? 'checked' : ''} 
                                        onchange="takeExam.selectAnswer('${q.id}', { subQId: '${subQ.id}', value: '${opt}' })" 
                                        class="option-input" style="margin-right: 6px;">
                                    <span style="font-weight: 600;">${opt}</span>
                                </label>
                            `).join('')}
                        </div>
                    </div>
                    `;
                }).join('');

                optionsHtml = imgHtml + subQuestionsHtml;
            }

            return `
            ${sectionHeader}
            <div class="question-card" id="q-card-${index}" data-question-number="${index + 1}" data-image-assets="${encodedImageAssets}" style="margin-bottom: 30px; ${takeExam.mode === 'resolve' ? 'border: 2px solid var(--accent-color);' : ''}">
                <div style="display: flex; justify-content: space-between; margin-bottom: 15px;">
                    <span style="color: var(--primary-color); font-weight: bold;">Question ${index + 1} / ${sortedQuestions.length}</span>
                    ${takeExam.mode === 'resolve' ? '<span style="color:red; font-weight:bold;">ACTION REQUIRED</span>' :
                    `<label style="cursor: pointer; display: flex; align-items: center; font-size: 0.9rem;">
                        <input type="checkbox" onchange="takeExam.toggleFlag('${q.id}', ${index}, this.checked)" ${isFlagged ? 'checked' : ''} style="margin-right: 5px;"> Flag for review
                    </label>`}
                </div>

                ${q.type !== 'image_mcq' && q.type !== 'image_multi' && q.mediaAttachments && q.mediaAttachments.length > 0 ? `
                    <div class="question-split-trigger" style="margin-bottom: 20px; padding: 15px; background: linear-gradient(135deg, rgba(99, 102, 241, 0.05), rgba(139, 92, 246, 0.05)); border-radius: 10px; border: 1px solid var(--border-color);">
                        <div style="display: flex; flex-wrap: wrap; gap: 12px; justify-content: center;">
                            ${q.mediaAttachments.map((media) => `
                                <div style="position: relative; border-radius: 8px; overflow: hidden; box-shadow: 0 4px 12px rgba(0,0,0,0.1); cursor: pointer;" onclick="takeExam.openSplitImagePanel(${index}, '${media.dataUrl.replace(/'/g, "\\'")}')">
                                    <img src="${media.dataUrl}" alt="${media.name || 'Question Image'}" 
                                        style="max-width: 100%; max-height: 200px; display: block; object-fit: contain;">
                                    <div style="position: absolute; bottom: 0; left: 0; right: 0; background: linear-gradient(transparent, rgba(0,0,0,0.7)); padding: 8px; text-align: center;">
                                        <span style="color: white; font-size: 0.75rem;">Click to open in split view</span>
                                    </div>
                                </div>
                            `).join('')}
                        </div>
                    </div>
                ` : ''}

                <div class="q-text-display">
                    ${q.canvasJSON
                    ? `<div class="readonly-canvas-mount" data-canvas-json='${JSON.stringify(q.canvasJSON).replace(/'/g, "&#39;")}' style="background: #fff; border: 1px solid var(--border-color, #eee); border-radius: 6px; overflow: hidden;"></div>`
                    : q.canvasImage
                        ? `<img src="${q.canvasImage}" style="max-width:100%; border-radius:6px;" alt="Question content" />`
                        : takeExam._escapeHtml(q.text)}
                </div>

                <div class="options-list">
                    ${optionsHtml}
                </div>
            </div>
            `;
        }).join('');

        container.innerHTML = htmlContent;

        // Render read-only Fabric.js canvases for questions with canvasJSON
        setTimeout(() => {
            takeExam.renderReadOnlyCanvases();
        }, 100);

        document.getElementById('prev-btn').style.display = 'none';
        document.getElementById('next-btn').style.display = 'none';
        document.getElementById('submit-btn').style.display = 'inline-block';
        if (takeExam.mode === 'resolve') {
            document.getElementById('submit-btn').textContent = 'Update Answers';
        }

        // Add floating question navigation bar
        takeExam._initQuestionNav(sortedQuestions.length);
        takeExam.closeSplitImagePanel();
    },

    // Render read-only Tiptap content for student exam view
    renderReadOnlyCanvases: () => {
        if (!window.TiptapRenderer) return;

        document.querySelectorAll('.readonly-canvas-mount').forEach(mount => {
            try {
                const jsonStr = mount.getAttribute('data-canvas-json');
                if (!jsonStr) return;
                const json = JSON.parse(jsonStr);
                window.TiptapRenderer.renderJSON(mount, json);
            } catch (e) {
                console.warn('Error rendering question content:', e);
                mount.innerHTML = '<p style="padding: 10px; color: var(--light-text);">Could not render question content</p>';
            }
        });
    },

    toggleFlag: (qId, index, isChecked) => {
        takeExam.flagged[qId] = isChecked;
        takeExam.updatePaletteBtn(index);
        takeExam.saveProgress();
    },

    showMediaLightbox: (questionId, mediaIndex) => {
        const questions = takeExam.mode === 'resolve' ? takeExam.subsetQuestions : takeExam.exam.questions;
        const question = questions.find(q => q.id === questionId);

        if (!question || !question.mediaAttachments || !question.mediaAttachments[mediaIndex]) {
            return;
        }

        const media = question.mediaAttachments[mediaIndex];

        // Create lightbox overlay
        const overlay = document.createElement('div');
        overlay.id = 'exam-media-lightbox';
        overlay.style.cssText = `
            position: fixed;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            background: rgba(0, 0, 0, 0.95);
            display: flex;
            align-items: center;
            justify-content: center;
            z-index: 10000;
            cursor: pointer;
            padding: 20px;
        `;
        overlay.onclick = () => overlay.remove();

        overlay.innerHTML = `
            <div style="position: relative; max-width: 95%; max-height: 95%; display: flex; flex-direction: column; align-items: center;" onclick="event.stopPropagation();">
                <img src="${media.dataUrl}" alt="${media.name || 'Question Image'}" 
                    style="max-width: 100%; max-height: 85vh; border-radius: 8px; box-shadow: 0 10px 50px rgba(0,0,0,0.5); object-fit: contain;">
                <button onclick="this.parentElement.parentElement.remove()" 
                    style="position: absolute; top: -15px; right: -15px; background: white; color: black; border: none; border-radius: 50%; width: 40px; height: 40px; cursor: pointer; font-size: 22px; font-weight: bold; box-shadow: 0 2px 10px rgba(0,0,0,0.3);">×</button>
                <p style="text-align: center; color: white; margin-top: 15px; font-size: 0.9rem; opacity: 0.8;">
                    ${media.name || 'Question Image'} • Click anywhere outside to close
                </p>
            </div>
        `;

        document.body.appendChild(overlay);

        // Also allow ESC key to close
        const escHandler = (e) => {
            if (e.key === 'Escape') {
                overlay.remove();
                document.removeEventListener('keydown', escHandler);
            }
        };
        document.addEventListener('keydown', escHandler);
    },

    showImageLightbox: (imgSrc) => {
        const overlay = document.createElement('div');
        overlay.id = 'exam-image-lightbox';
        overlay.style.cssText = `
            position: fixed; top: 0; left: 0; width: 100%; height: 100%;
            background: rgba(0, 0, 0, 0.95); display: flex; align-items: center;
            justify-content: center; z-index: 10000; cursor: pointer; padding: 20px;
        `;
        overlay.onclick = () => overlay.remove();

        overlay.innerHTML = `
            <div style="position: relative; max-width: 95%; max-height: 95%; display: flex; flex-direction: column; align-items: center;" onclick="event.stopPropagation();">
                <img src="${imgSrc}" alt="Question Image"
                    style="max-width: 100%; max-height: 85vh; border-radius: 8px; box-shadow: 0 10px 50px rgba(0,0,0,0.5); object-fit: contain;">
                <button onclick="this.parentElement.parentElement.remove()"
                    style="position: absolute; top: -15px; right: -15px; background: white; color: black; border: none; border-radius: 50%; width: 40px; height: 40px; cursor: pointer; font-size: 22px; font-weight: bold; box-shadow: 0 2px 10px rgba(0,0,0,0.3);">×</button>
                <p style="text-align: center; color: white; margin-top: 15px; font-size: 0.9rem; opacity: 0.8;">
                    Click anywhere outside or press × to close
                </p>
            </div>
        `;

        document.body.appendChild(overlay);

        const escHandler = (e) => {
            if (e.key === 'Escape') {
                overlay.remove();
                document.removeEventListener('keydown', escHandler);
            }
        };
        document.addEventListener('keydown', escHandler);
    },

    scrollToQuestion: (index) => {
        const el = document.getElementById(`q-card-${index}`);
        if (el) {
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
            document.querySelectorAll('.palette-btn').forEach(b => b.classList.remove('active'));
            document.getElementById(`palette-btn-${index}`).classList.add('active');
            takeExam.currentQuestionIndex = index;
            takeExam._updateQuestionNav();
        }
    },

    _initQuestionNav: (totalQuestions) => {
        takeExam._totalQuestions = totalQuestions;

        // Remove existing nav if any (e.g. on re-render)
        const existing = document.getElementById('floating-question-nav');
        if (existing) existing.remove();

        if (totalQuestions <= 1) return;

        const nav = document.createElement('div');
        nav.id = 'floating-question-nav';
        nav.innerHTML = `
            <button id="nav-prev-btn" aria-label="Previous question">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" width="18" height="18"><polyline points="15 18 9 12 15 6"/></svg>
                <span>Prev</span>
            </button>
            <span id="nav-question-label">1 / ${totalQuestions}</span>
            <button id="nav-next-btn" aria-label="Next question">
                <span>Next</span>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" width="18" height="18"><polyline points="9 18 15 12 9 6"/></svg>
            </button>
        `;

        // Style the nav bar
        nav.style.cssText = `
            position: fixed; bottom: 20px; left: 50%; transform: translateX(-50%);
            display: flex; align-items: center; gap: 12px;
            background: var(--card-bg); border: 1px solid var(--border-color);
            border-radius: 40px; padding: 8px 16px;
            box-shadow: 0 4px 20px rgba(0,0,0,0.15);
            z-index: 1000; user-select: none;
        `;

        const btnStyle = `
            display: inline-flex; align-items: center; gap: 4px;
            background: none; border: none; cursor: pointer;
            color: var(--primary-color); font-weight: 700; font-size: 0.85rem;
            padding: 8px 12px; border-radius: 20px;
            transition: background 0.15s;
        `;

        nav.querySelector('#nav-question-label').style.cssText = `
            font-weight: 700; font-size: 0.85rem; color: var(--text-color);
            min-width: 60px; text-align: center;
        `;

        const questionArea = document.querySelector('.question-area') || document.querySelector('.exam-main');
        if (questionArea) {
            questionArea.appendChild(nav);
        } else {
            document.body.appendChild(nav);
        }

        // Apply button styles after appending
        const prevBtn = document.getElementById('nav-prev-btn');
        const nextBtn = document.getElementById('nav-next-btn');
        prevBtn.style.cssText = btnStyle;
        nextBtn.style.cssText = btnStyle;

        prevBtn.addEventListener('click', () => {
            if (takeExam.currentQuestionIndex > 0) {
                takeExam.scrollToQuestion(takeExam.currentQuestionIndex - 1);
            }
        });

        nextBtn.addEventListener('click', () => {
            if (takeExam.currentQuestionIndex < takeExam._totalQuestions - 1) {
                takeExam.scrollToQuestion(takeExam.currentQuestionIndex + 1);
            }
        });

        // Track which question is visible on scroll
        const observer = new IntersectionObserver((entries) => {
            entries.forEach(entry => {
                if (entry.isIntersecting) {
                    const id = entry.target.id; // e.g. "q-card-3"
                    const idx = parseInt(id.replace('q-card-', ''));
                    if (!isNaN(idx)) {
                        takeExam.currentQuestionIndex = idx;
                        takeExam._updateQuestionNav();
                        // Also sync palette
                        document.querySelectorAll('.palette-btn').forEach(b => b.classList.remove('active'));
                        const paletteBtn = document.getElementById(`palette-btn-${idx}`);
                        if (paletteBtn) paletteBtn.classList.add('active');
                    }
                }
            });
        }, { threshold: 0.5 });

        for (let i = 0; i < totalQuestions; i++) {
            const card = document.getElementById(`q-card-${i}`);
            if (card) observer.observe(card);
        }

        takeExam._questionNavObserver = observer;
        takeExam._updateQuestionNav();
    },

    _updateQuestionNav: () => {
        const label = document.getElementById('nav-question-label');
        const prevBtn = document.getElementById('nav-prev-btn');
        const nextBtn = document.getElementById('nav-next-btn');
        if (!label) return;

        const idx = takeExam.currentQuestionIndex;
        const total = takeExam._totalQuestions || 0;

        label.textContent = `${idx + 1} / ${total}`;
        if (prevBtn) prevBtn.style.opacity = idx <= 0 ? '0.3' : '1';
        if (nextBtn) nextBtn.style.opacity = idx >= total - 1 ? '0.3' : '1';
    },

    selectAnswer: (qId, val) => {
        // Need to find question in correct set
        const qList = takeExam.mode === 'resolve' ? takeExam.subsetQuestions : takeExam.exam.questions;
        const q = qList.find(q => q.id === qId);

        if (q.type === 'match') {
            const current = takeExam.answers[qId] || {};
            current[val.index] = val.value;
            takeExam.answers[qId] = current;
        } else if (q.type === 'image_multi') {
            // Picture Comprehension: Store answers as object with subQId as keys
            const current = takeExam.answers[qId] || {};
            current[val.subQId] = val.value;
            takeExam.answers[qId] = current;
        } else {
            takeExam.answers[qId] = val;
        }

        const qIndex = qList.findIndex(q => q.id === qId);
        if (qIndex === -1) return;

        if (!q.type || q.type === 'mcq' || q.type === 'image_mcq' || q.type === 'true_false') {
            const card = document.getElementById(`q-card-${qIndex}`);
            if (card) {
                const labels = card.querySelectorAll('.option-label');
                labels.forEach(l => l.classList.remove('selected'));
                const selectedInput = card.querySelector(`input[value="${val}"]`);
                if (selectedInput) selectedInput.parentElement.classList.add('selected');
            }
        } else if (q.type === 'image_multi') {
            // Update visual selection for Picture Comprehension questions
            const card = document.getElementById(`q-card-${qIndex}`);
            if (card) {
                // Find the specific sub-question container and update its labels
                const subQContainers = card.querySelectorAll('[style*="margin-bottom: 15px"]');
                subQContainers.forEach(container => {
                    const radio = container.querySelector(`input[type="radio"][value="${val.value}"]`);
                    if (radio && radio.name.includes(val.subQId)) {
                        const labels = container.querySelectorAll('.option-label');
                        labels.forEach(l => l.classList.remove('selected'));
                        radio.parentElement.classList.add('selected');
                    }
                });
            }
        }

        takeExam.updatePaletteBtn(qIndex);
        if (takeExam.mode !== 'resolve') takeExam.saveProgress();
    },

    updatePaletteBtn: (index) => {
        const qList = takeExam.mode === 'resolve' ? takeExam.subsetQuestions : takeExam.exam.questions;
        const q = qList[index];
        if (!q) return;
        const btn = document.getElementById(`palette-btn-${index}`);
        if (!btn) return;

        // Check if question is answered based on type
        let answered = false;
        if (q.type === 'image_multi') {
            // For image_multi, check if at least one sub-question is answered
            const answers = takeExam.answers[q.id] || {};
            answered = Object.keys(answers).length > 0;
        } else {
            answered = !!takeExam.answers[q.id];
        }

        const flagged = !!takeExam.flagged[q.id];

        if (answered) btn.classList.add('answered');
        else btn.classList.remove('answered');

        if (flagged) btn.classList.add('flagged');
        else btn.classList.remove('flagged');
    },

    // V2C: Clear frozen exam snapshot after submission
    _clearSnapshot: async () => {
        if (window.idb && takeExam.exam && takeExam.user) {
            try {
                const key = `attempt_snapshot_${takeExam.exam.id}_${takeExam.user.id}`;
                await window.idb.saveDashboardCache(key, null);
            } catch (e) { /* best effort */ }
        }
    },

    // V2E: Clear all local progress stores after submission
    _dropRejectedProgress: async () => {
        try {
            const list = await dataService.pb.collection('result_rejections').getList(1, 1, {
                filter: `student_id = "${takeExam.user.id}" && exam_id = "${takeExam.exam.id}"`,
                fields: 'id',
                requestKey: null
            });
            if (!list.items.length) return;
            console.log('[Reject] previous submission was returned — starting from scratch');
            await takeExam._clearProgress();
            takeExam.answers = {};
            takeExam.flagged = {};
            takeExam.currentQuestionIndex = 0;
        } catch (e) {
            // Offline or no such collection yet: keep what was restored.
        }
    },

    /**
     * Submission queued on this device, not yet on the server.
     *
     * The saved answers used to be deleted here, leaving the queue as the only
     * full copy. If the student then opened the exam at another computer (or
     * the queue never got through), the exam loaded the server's incomplete
     * copy and answers went missing. Now the answers stay until the upload
     * succeeds (cbtDataService._runPendingSync removes them then), and one
     * more save pushes the full answers to the server's copy of the attempt.
     * Entrance tests keep the old behaviour — the admission pages handle them.
     */
    _keepProgressWhileQueued: async () => {
        if (takeExam.isAdmission) return takeExam._clearProgress();
        if (!takeExam.exam || !takeExam.user) return;
        // The hall-check state goes, exactly as _clearProgress did.
        if (window.HallCheck) HallCheck.clearState(takeExam.exam.id, takeExam.user.id);
        try { await takeExam.saveProgress(); } catch (e) { /* the queue holds them anyway */ }
        // The paper is finished: stop the 30 s autosave, or it would re-save
        // the answers on this device after the upload has removed them.
        if (takeExam.autoSaveInterval) {
            clearInterval(takeExam.autoSaveInterval);
            takeExam.autoSaveInterval = null;
        }
    },

    /**
     * Opened an exam whose submission is still queued on this device. Try to
     * upload it, tell the student, and send them back — never reopen the paper.
     * @returns {Promise<boolean>} true when handled (init must stop)
     */
    _handleQueuedSubmission: async (examId, userId) => {
        if (!dataService.getQueuedSubmissionFor) return false;
        let queued = null;
        try { queued = await dataService.getQueuedSubmissionFor(examId, userId); } catch (e) { return false; }
        if (!queued) return false;

        let sent = false;
        if (navigator.onLine && dataService.syncPendingResults) {
            try {
                await dataService.syncPendingResults();
                sent = !(await dataService.getQueuedSubmissionFor(examId, userId));
            } catch (e) { /* still queued */ }
        }
        await Utils.showAlert(
            sent ? 'Exam Submitted' : 'Already Submitted',
            sent
                ? 'Your earlier submission for this exam has now been uploaded. You do not need to take it again.'
                : 'You already submitted this exam on this computer. It is waiting for the internet and will upload automatically.\n\nStay connected, and do not log out until it shows as submitted.'
        );
        window.location.href = takeExam._exitUrl();
        return true;
    },

    /**
     * Result screen after an offline submission: show whether the answers have
     * reached the server yet. Reads the local queue every 3 s (no network);
     * the upload itself is done by the pending-sync driver.
     */
    _watchUpload: () => {
        if (takeExam._uploadWatch || !takeExam.exam || !takeExam.user || !dataService.getQueuedSubmissionFor) return;
        const examId = takeExam.exam.id;
        const userId = takeExam.user.id;
        const setStatus = (text, color) => {
            const el = document.getElementById('upload-status');
            if (el) { el.textContent = text; el.style.color = color; }
        };
        const check = async () => {
            let queued = null;
            try { queued = await dataService.getQueuedSubmissionFor(examId, userId); } catch (e) { return; }
            if (queued) {
                setStatus(navigator.onLine
                    ? 'Uploading your answers… Do not log out until this says Submitted.'
                    : 'Waiting for internet to upload… Do not log out until this says Submitted.', '#e67e22');
                return;
            }
            clearInterval(takeExam._uploadWatch);
            takeExam._uploadWatch = null;
            const titleEl = document.getElementById('result-title');
            if (titleEl) titleEl.textContent = 'Exam Submitted!';
            const statusEl = document.getElementById('result-status');
            if (statusEl) {
                statusEl.textContent = 'SUBMITTED';
                statusEl.style.color = 'var(--success-color)';
                statusEl.style.backgroundColor = 'rgba(39, 174, 96, 0.1)';
            }
            const iconEl = document.getElementById('result-icon');
            if (iconEl) iconEl.textContent = '✅';
            const container = document.getElementById('result-score-container');
            if (container) container.style.border = 'none';
            setStatus('Your answers have reached the server.', 'var(--success-color)');
        };
        takeExam._uploadWatch = setInterval(check, 3000);
        check();
    },

    _clearProgress: async () => {
        if (!takeExam.exam || !takeExam.user) return;
        const examId = takeExam.exam.id;
        const userId = takeExam.user.id;

        // The hall-check schedule/lock for this attempt goes with it. Only ever
        // reached once the submission is stored (server or offline queue), so a
        // student can't clear a lock by failing a submit.
        if (window.HallCheck) HallCheck.clearState(examId, userId);

        // Clear localStorage
        try {
            localStorage.removeItem(`cbt_progress_${examId}_${userId}`);
        } catch (e) { /* best effort */ }

        // Clear IndexedDB
        if (window.idb && window.idb.isIndexedDBAvailable()) {
            try {
                await window.idb.deleteProgress(examId, userId);
            } catch (e) { /* best effort */ }
        }
    },

    /**
     * Drop this device's proctoring markers.
     *
     * Deliberately NOT part of _clearProgress, which also runs when a submission
     * has merely been queued offline. While it sits in that queue the server still
     * shows the attempt as open, so the local marker is the only thing stopping a
     * student reloading their way back into an exam that auto-submitted. It is
     * cleared only once the result is genuinely on the server.
     */
    _clearProctorMarkers: () => {
        if (!window.ProctorWatcher || !takeExam.exam || !takeExam.user) return;
        ProctorWatcher.clearLocalBreach(takeExam.exam.id, takeExam.user.id);
        ProctorWatcher.clearStrikesFor(takeExam.exam.id, takeExam.user.id);
    },

    // =================================================================
    // Light proctoring
    //
    // The watcher itself lives in proctorWatcher.js and knows nothing about
    // exams; everything below is the exam side of the contract — what counts as
    // locked, what a strike does, and how a breach becomes a submitted result.
    // =================================================================

    /**
     * Refuse entry to an attempt that was auto-submitted for a breach.
     *
     * Two sources, and either is enough. The server's copy is authoritative and
     * covers a student moving to a different device. The local marker covers the
     * opposite case: a breach whose beacon never reached the server because the
     * device was offline — without it, pulling the network cable before closing
     * the page would be a reliable way to keep the attempt alive.
     *
     * @returns {Promise<boolean>} true when entry was refused and init must stop
     */
    _blockIfBreached: async (session) => {
        const examId = takeExam.exam.id;
        const userId = takeExam.user.id;

        // The server confirmed there is no attempt row at all, so this is a
        // fresh attempt: a first start, or a submission the teacher rejected
        // (result_reject.pb.js deletes it). Any breach marker or hall-check
        // state on this device belongs to an attempt that no longer exists.
        // Students cannot delete result rows, so this can't be used to escape
        // a lock.
        if (session && session.existed === false) {
            if (window.ProctorWatcher) {
                ProctorWatcher.clearLocalBreach(examId, userId);
                ProctorWatcher.clearStrikesFor(examId, userId);
            }
            if (window.HallCheck) HallCheck.clearState(examId, userId);
            return false;
        }

        if (!window.ProctorWatcher) return false;

        // A teacher or admin has granted a retake. That clears the server flag;
        // clear this device's copies too, or the student would be locked out by a
        // stale local marker the teacher has no way to see, let alone remove.
        if (session && session.reopened) {
            ProctorWatcher.clearLocalBreach(examId, userId);
            ProctorWatcher.clearStrikesFor(examId, userId);
            takeExam._resumeSeconds = Number.isFinite(Number(session.resumeSeconds))
                ? Number(session.resumeSeconds)
                : null;
            return false;
        }

        const serverBreach = (session && session.proctor && session.proctor.breached)
            ? session.proctor
            : null;
        const localBreach = ProctorWatcher.readLocalBreach(examId, userId);
        const breach = serverBreach || localBreach;
        if (!breach) return false;

        // We are about to send them back to the dashboard, so make sure a lock
        // left behind by an earlier attempt is not still holding the window.
        if (window.ExamKiosk) ExamKiosk.release();

        // The device knows about a breach the server does not. Push it up now, so
        // the lock stops being device-local as soon as there is a connection.
        if (localBreach && !serverBreach && !localBreach.synced) {
            await takeExam._syncLocalBreach(localBreach);
        }

        const why = breach.reason === 'hall_code'
            ? 'the hall code was not entered in time'
            : 'it was closed or left during the attempt';
        takeExam.showAlert(
            'Exam Closed',
            'This exam was submitted automatically because ' + why + '.\n\n' +
            'You cannot continue it. If you believe this was a mistake, ask your teacher — ' +
            'they can grant you a retake.',
            () => { window.location.href = takeExam._exitUrl(); }
        );
        return true;
    },

    /**
     * Best-effort catch-up write for a breach that was only ever recorded locally.
     * Uses the same endpoint the beacon does; failure is fine, because the local
     * marker stays put and this runs again on the next attempt to enter.
     */
    _syncLocalBreach: async (breach) => {
        try {
            const pb = dataService && dataService.pb;
            if (!pb || !pb.authStore || !pb.authStore.token) return;
            if (!navigator.onLine) return;

            const url = String(pb.baseUrl || '').replace(/\/$/, '') + '/api/cbt/proctor-breach';
            const res = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    token: pb.authStore.token,
                    examId: takeExam.exam.id,
                    reason: breach.reason || 'left_page',
                    strikes: breach.strikes || 1,
                    remainingSeconds: breach.remainingSeconds ?? null,
                    events: breach.events || []
                })
            });
            if (res.ok) {
                ProctorWatcher.markLocalBreachSynced(takeExam.exam.id, takeExam.user.id);
                console.log('🛡️ Proctor: local breach synced to the server');
            }
        } catch (e) {
            console.warn('[Proctor] could not sync the local breach:', e);
        }
    },

    /**
     * The desktop app stopped the student minimising or closing, and told us so
     * the instant it happened. Warn them now, while the thing they just tried is
     * still what is on their mind.
     *
     * Deliberately NOT a strike. The action was prevented — the window never went
     * anywhere and nothing was breached. Strikes are for actually being away,
     * which the watcher measures for itself.
     */
    _onBlockedAction: (action, mode) => {
        const what = action === 'close' ? 'close' : 'minimise';

        takeExam.showAlert(
            'You cannot ' + what + ' during this exam',
            mode === 'strict'
                ? 'This exam is proctored. Leaving, minimising or closing it will submit your answers ' +
                  'automatically and you will not be able to return to it.\n\n' +
                  'Use the Submit button when you have finished.'
                : 'This exam is proctored and that has been recorded for your teacher.\n\n' +
                  'Please stay on this page until you have submitted your answers.'
        );
    },

    /**
     * Hall check (hallCheck.js): when the school's admin has it on, every
     * student in the school is asked for the same hall code at the same time,
     * as often as the admin chose (e.g. every 15–25 minutes). School-wide, so
     * it applies to every exam. Keeps watching while it is off or paused, so
     * the admin switching it on reaches students already in an exam.
     * Entrance exams are left out: applicants sit those from home.
     *
     * Not entering it within the 5 minutes forfeits the attempt through the
     * proctoring route on purpose: _breachInfo makes submit() stamp
     * flags._proctor.breached, which already (a) keeps the answers, (b) stops
     * the student re-entering, (c) can't be cleared by the student (server
     * guard), and (d) puts them on the Grant Retake list for the teacher and
     * the admin, who resume them where they stopped.
     */
    _startHallCheck: () => {
        if (!window.HallCheck) return;
        if (takeExam.mode === 'resolve' || takeExam.isAdmission) return;
        if (!takeExam.user || takeExam.user.role !== 'student') return;
        HallCheck.startForExam({
            examId: takeExam.exam.id,
            userId: takeExam.user.id,
            onForfeit: (info) => {
                if (takeExam._isSubmitting) return;
                takeExam._breachInfo = {
                    reason: 'hall_code',
                    strikes: 0,
                    remainingSeconds: takeExam.timer ? takeExam.timer.remainingSeconds : null,
                    events: info.events || []
                };
                takeExam.showNotice(
                    'The hall code was not entered in time. Your answers are being submitted.',
                    'error'
                );
                takeExam.submit();
            }
        })
            .then((on) => console.log(on ? '🛡️ Hall check: on for this school' : '[HallCheck] off or paused — watching for it to be switched on'))
            .catch((e) => console.warn('[HallCheck] could not start:', e));
    },

    /**
     * Start code (hallCheck.js): when the admin has it on, the student types
     * the code on the board each time the exam opens — first start, reload,
     * reopen. Resolves when accepted (or straight away when it's off), so the
     * caller starts the timer after it. Same exclusions as the hall check.
     */
    _requireStartCode: async () => {
        if (!window.HallCheck || !HallCheck.requireStartCode) return;
        if (takeExam.mode === 'resolve' || takeExam.isAdmission) return;
        if (!takeExam.user || takeExam.user.role !== 'student') return;
        try {
            await HallCheck.requireStartCode({
                examId: takeExam.exam.id,
                userId: takeExam.user.id,
                onLeave: () => { window.location.href = takeExam._exitUrl(); }
            });
        } catch (e) {
            console.warn('[HallCheck] start code check failed to load:', e);
        }
    },

    // Submit took the hall check down. If nothing was stored and there is still
    // time on the clock, the student is back in the paper, so the checks come
    // back too — unless this submit WAS the forfeit, which would only loop.
    _resumeHallCheckAfterFailedSubmit: () => {
        if (takeExam._breachInfo && takeExam._breachInfo.reason === 'hall_code') return;
        const left = takeExam.timer ? takeExam.timer.remainingSeconds : 0;
        if (left > 0) takeExam._startHallCheck();
    },

    /**
     * School-wide proctoring (hallCheck.js, app_settings "proctoring_policy").
     * While the admin has it on, every exam runs in the admin's mode whatever
     * its teacher chose; while off, the exam's own setting stands. Waits at
     * most 3 s for the server, then uses this device's last copy.
     */
    _applySchoolProctoring: async () => {
        if (!window.HallCheck || takeExam.mode === 'resolve' || takeExam.isAdmission) return;
        try {
            const policy = await HallCheck.loadProctoringPolicy(3000);
            if (policy.enabled && takeExam.exam) {
                console.log('🛡️ School-wide proctoring on: ' + policy.mode);
                takeExam.exam.proctoring = policy.mode;
            }
        } catch (e) {
            console.warn('[Proctor] could not read the school policy:', e);
        }
    },

    _startProctoring: () => {
        if (!window.ProctorWatcher) return;
        if (takeExam.mode === 'resolve') return; // a review pass, not a sitting

        const mode = (takeExam.exam && takeExam.exam.proctoring) || 'off';
        if (mode !== 'warn' && mode !== 'strict') return;

        takeExam.showNotice(
            mode === 'strict'
                ? 'Proctored exam: do not close, minimise or switch away from this page. ' +
                  'Leaving will submit your exam automatically.'
                : 'Proctored exam: leaving, minimising or closing this page is recorded for your teacher.',
            'warning'
        );

        // Desktop only, and additive. On Electron we own the window, so the
        // student can be warned AT THE CLICK instead of when they come back —
        // strict refuses the minimise and close outright, warn intercepts each
        // once and then steps aside. No-ops on web and Android, where nothing
        // fires before a minimise and the warning can only ever be retrospective.
        if (window.ExamKiosk && ExamKiosk.isAvailable()) {
            ExamKiosk.lock({
                examId: takeExam.exam.id,
                durationSeconds: (takeExam.exam.duration || 0) * 60,
                mode: mode,
                onBlockedAction: (action) => takeExam._onBlockedAction(action, mode)
            });
        }

        ProctorWatcher.start({
            mode: mode,
            examId: takeExam.exam.id,
            userId: takeExam.user.id,

            getRemainingSeconds: () => (takeExam.timer ? takeExam.timer.remainingSeconds : null),

            // Grading is pure arithmetic over answers already in memory, so it can
            // run synchronously inside the unload handler. That is what lets a
            // closed page submit a finished, scored result instead of stranding
            // the attempt half-written for a teacher to clean up.
            buildBeacon: () => {
                const graded = dataService._gradeExamAnswers(takeExam.exam, takeExam.answers);
                const totalPoints = Number(graded.totalPoints) || 0;
                const points = Number(graded.score) || 0;
                const percentage = totalPoints > 0 ? Math.round((points / totalPoints) * 100) : 0;
                return {
                    score: percentage,
                    totalPoints: Math.round(totalPoints),
                    passScore: takeExam.exam.passScore || 50,
                    answers: takeExam.answers
                };
            },

            onWarn: (info) => {
                const left = info.remaining;
                takeExam.showAlert(
                    'Warning — you left the exam',
                    info.mode === 'strict'
                        ? 'You left this exam page. This is a warning.\n\n' +
                          (left > 0
                              ? 'If you leave, minimise or close it again, your exam will be submitted automatically and you will not be able to return to it.'
                              : 'Your next breach will submit the exam automatically.')
                        : 'You left this exam page. This has been recorded for your teacher.'
                );
            },

            onNudge: (info) => {
                takeExam.showNotice('Please stay on the exam page until you submit.', 'warning');
            },

            onBreach: (info) => {
                // Recorded here so submit() can stamp it into the result's flags.
                takeExam._breachInfo = info;
                takeExam.showNotice(
                    'You left the exam again. Your answers are being submitted automatically.',
                    'error'
                );
                takeExam.submit();
            }
        });
    },

    // Normalize exam payload — ensures questions is always a valid array
    _normalizeExam: (exam) => {
        if (!exam) return exam;
        exam.questions = Array.isArray(exam.questions) ? exam.questions : [];
        return exam;
    },

    saveProgress: async () => {
        const data = {
            answers: takeExam.answers,
            flagged: takeExam.flagged,
            currentQuestionIndex: takeExam.currentQuestionIndex,
            savedAt: Date.now(),
            // Server-corrected, so it can be compared with the server's copy.
            trustedSavedAt: (dataService.getTrustedNow && dataService.getTrustedNow())
                ? dataService.getTrustedNow().getTime() : null
        };

        // Always save to localStorage as immediate backup
        try {
            localStorage.setItem(`cbt_progress_${takeExam.exam.id}_${takeExam.user.id}`, JSON.stringify(data));
        } catch (e) {
            console.warn('[Resume] localStorage save failed:', e);
        }

        // Also save to IndexedDB if available (larger storage)
        if (window.idb && window.idb.isIndexedDBAvailable()) {
            try {
                await window.idb.saveProgress(takeExam.exam.id, takeExam.user.id, data);
            } catch (err) {
                console.warn('[Resume] Could not save progress to IndexedDB:', err);
            }
        }

        // Server-side sync (best-effort — keeps answers recoverable if client storage wiped)
        // Debounced: runs 3s after the last answer change to avoid flooding the server
        takeExam._scheduleServerSync(3000);
    },

    /**
     * Send the current answers to the server's copy of the attempt after
     * `delay` ms. A save that fails because of the network is retried every
     * 15 s until one gets through — a failed save used to be dropped, leaving
     * the server's copy missing answers on a bad connection. Each run sends
     * the answers as they are at that moment, and a newer save replaces a
     * waiting retry, so retries never pile up.
     */
    _scheduleServerSync: (delay) => {
        clearTimeout(takeExam._serverSyncTimer);
        takeExam._serverSyncTimer = setTimeout(async () => {
            if (!takeExam.exam || !takeExam.user) return;
            let ok = null;
            try {
                ok = await dataService.syncProgressToServer(
                    takeExam.exam.id, takeExam.user.id,
                    takeExam.answers, takeExam.flagged, takeExam.currentQuestionIndex
                );
            } catch (e) {
                ok = null;
            }
            if (ok) {
                console.log(`[ServerSync] persisted ${Object.keys(takeExam.answers).length} answers to server`);
            } else if (ok === null) {
                takeExam._scheduleServerSync(15000);
            }
        }, delay);
    },

    loadProgress: async () => {
        let saved = null;
        const examId = takeExam.exam.id;
        const userId = takeExam.user.id;

        // 1. Try IndexedDB first (largest, most reliable store)
        if (window.idb && window.idb.isIndexedDBAvailable()) {
            try {
                saved = await window.idb.loadProgress(examId, userId);
                if (saved) {
                    console.log(`[Resume] found continueable attempt for exam ${examId} (source: IndexedDB)`);
                }
            } catch (err) {
                console.warn('[Resume] Could not load progress from IndexedDB:', err);
            }
        }

        // 2. Fallback to localStorage
        if (!saved) {
            try {
                const localSaved = localStorage.getItem(`cbt_progress_${examId}_${userId}`);
                if (localSaved) {
                    saved = JSON.parse(localSaved);
                    console.log(`[Resume] found continueable attempt for exam ${examId} (source: localStorage)`);
                }
            } catch (parseErr) {
                console.warn('[Resume] localStorage progress corrupted, discarding:', parseErr);
                try { localStorage.removeItem(`cbt_progress_${examId}_${userId}`); } catch (e) { /* ignore */ }
            }
        }

        // 2b. This device has answers, but the server may hold a newer copy
        // (the student carried on at another computer). Take whichever was
        // saved last. Capped at 5 s so a bad connection can't hold the exam
        // closed — the device's copy is used if the server doesn't answer.
        const hasLocalAnswers = !!(saved && saved.answers && typeof saved.answers === 'object' &&
            Object.keys(saved.answers).length > 0);
        if (hasLocalAnswers && navigator.onLine && dataService.loadServerProgress) {
            try {
                const serverProgress = await Promise.race([
                    dataService.loadServerProgress(examId, userId),
                    new Promise(resolve => setTimeout(() => resolve(null), 5000))
                ]);
                // trustedSavedAt is server-corrected time; savedAt is this
                // device's clock (older saves only have that).
                const localAt = Number(saved.trustedSavedAt) || Number(saved.savedAt) || 0;
                const serverAt = serverProgress ? Number(serverProgress.savedAt) || 0 : 0;
                const localCount = Object.keys(saved.answers).length;
                const serverCount = serverProgress && serverProgress.answers
                    ? Object.keys(serverProgress.answers).length : 0;
                // The server copy must also hold at least as many answers, so a
                // wrong clock on either side can never swap in a copy that is
                // missing answers — the very thing this is here to prevent.
                if (serverProgress && serverCount > 0 && serverCount >= localCount &&
                    serverAt > localAt) {
                    saved = {
                        answers: serverProgress.answers,
                        flagged: serverProgress.flagged,
                        currentQuestionIndex: serverProgress.currentQuestionIndex
                    };
                    if (serverProgress._reopenedForExtension) {
                        takeExam._reopenedForExtension = true;
                    }
                    console.log(`[Resume] server copy is newer than this device's — using it (exam ${examId})`);
                }
            } catch (e) {
                // Keep this device's copy.
            }
        }

        // 3. Fallback to server-side in-progress result (answers + flagged + position)
        if (!saved || !saved.answers || Object.keys(saved.answers).length === 0) {
            try {
                const serverProgress = await dataService.loadServerProgress(examId, userId);
                if (serverProgress && serverProgress.answers && Object.keys(serverProgress.answers).length > 0) {
                    saved = saved || {};
                    saved.answers = serverProgress.answers;
                    saved.flagged = saved.flagged || serverProgress.flagged;
                    saved.currentQuestionIndex = saved.currentQuestionIndex ?? serverProgress.currentQuestionIndex;
                    // V2H: Track if this is a reopened extension attempt
                    if (serverProgress._reopenedForExtension) {
                        takeExam._reopenedForExtension = true;
                    }
                    console.log(`[Resume] found continueable attempt for exam ${examId} (source: server)`);
                }
            } catch (e) {
                console.warn('[Resume] Server progress fallback failed:', e);
            }
        }

        if (saved) {
            // Validate answers payload before restoring
            const rawAnswers = saved.answers;
            if (rawAnswers && typeof rawAnswers === 'object' && !Array.isArray(rawAnswers)) {
                takeExam.answers = rawAnswers;
            } else {
                console.warn('[ResumeGuard] invalid/corrupt saved state handled safely — answers reset to {}');
                takeExam.answers = {};
            }

            const rawFlagged = saved.flagged;
            takeExam.flagged = (rawFlagged && typeof rawFlagged === 'object' && !Array.isArray(rawFlagged))
                ? rawFlagged : {};

            // Restore question position
            const savedIdx = saved.currentQuestionIndex;
            if (typeof savedIdx === 'number' && savedIdx >= 0 && savedIdx < takeExam.exam.questions.length) {
                takeExam.currentQuestionIndex = savedIdx;
            }

            const answerCount = Object.keys(takeExam.answers).length;
            console.log(`[Resume] restored answers count = ${answerCount}`);
            console.log(`[Resume] restored currentQuestionIndex = ${takeExam.currentQuestionIndex}`);
            // Note: palette buttons don't exist yet — updatePaletteBtn runs after setupPalette()
        } else {
            console.log(`[Resume] no saved progress found for exam ${examId}`);
        }
    },

    // Monitor network connectivity during exam
    setupNetworkMonitoring: () => {
        let wasOffline = !navigator.onLine;

        // Create persistent network status indicator
        const createStatusIndicator = () => {
            let indicator = document.getElementById('exam-network-status');
            if (!indicator) {
                indicator = document.createElement('div');
                indicator.id = 'exam-network-status';
                indicator.style.cssText = `
                    position: fixed;
                    bottom: 20px;
                    right: 20px;
                    padding: 8px 16px;
                    border-radius: 20px;
                    font-size: 0.8rem;
                    font-weight: bold;
                    z-index: 9999;
                    transition: all 0.3s ease;
                    display: flex;
                    align-items: center;
                    gap: 6px;
                `;
                document.body.appendChild(indicator);
            }
            return indicator;
        };

        const updateNetworkStatus = (isOnline) => {
            const indicator = createStatusIndicator();

            if (isOnline) {
                indicator.textContent = '🟢 Online';
                indicator.style.backgroundColor = '#d4edda';
                indicator.style.color = '#155724';
                indicator.style.border = '1px solid #c3e6cb';

                // Hide after 3 seconds when online
                setTimeout(() => {
                    indicator.style.opacity = '0';
                }, 3000);

                // If was offline, show recovery message
                if (wasOffline) {
                    takeExam.showNotice('✅ Back online! Your answers are safe.', 'success');
                }
            } else {
                indicator.textContent = '🔴 Offline - Answers saving locally';
                indicator.style.backgroundColor = '#fff3cd';
                indicator.style.color = '#856404';
                indicator.style.border = '1px solid #ffc107';
                indicator.style.opacity = '1';

                takeExam.showNotice('📴 You are offline. Don\'t worry - your answers are being saved locally and will sync when you\'re back online.', 'warning');

                // Force save progress
                takeExam.saveProgress();
            }

            wasOffline = !isOnline;
        };

        window.addEventListener('online', () => {
            console.log('📶 Exam: Back online');
            updateNetworkStatus(true);
        });

        window.addEventListener('offline', () => {
            console.log('📴 Exam: Gone offline');
            updateNetworkStatus(false);
        });

        // Initial check
        if (!navigator.onLine) {
            updateNetworkStatus(false);
        }
    },

    showSubmitModal: async () => {
        if (takeExam.mode === 'resolve') {
            if (!(await Utils.showConfirm('Update Answers', 'Update your answers for the flagged questions?'))) return;
            takeExam.submit();
            return;
        }

        const total = takeExam.exam.questions.length;
        const answered = Object.keys(takeExam.answers).length;
        const flagged = Object.keys(takeExam.flagged).filter(k => takeExam.flagged[k]).length;

        document.getElementById('summary-answered').textContent = answered;
        document.getElementById('summary-unanswered').textContent = total - answered;
        document.getElementById('summary-flagged').textContent = flagged;

        document.getElementById('submit-modal').style.display = 'flex';
    },

    confirmSubmit: () => {
        document.getElementById('submit-modal').style.display = 'none';
        takeExam.submit();
    },

    submit: async () => {
        // Prevent duplicate submissions
        if (takeExam._isSubmitting) {
            console.log('Already submitting, ignoring duplicate call');
            return;
        }
        takeExam._isSubmitting = true;

        // Stand the watcher down before anything else. Submitting tears the page
        // down and navigates, and every one of those steps looks exactly like a
        // student walking out of the exam. Released here rather than after the
        // save succeeds so a retry after a failed submission is not fighting a
        // "leave site?" prompt of our own making.
        if (window.ProctorWatcher && ProctorWatcher.isActive()) {
            ProctorWatcher.release();
        }
        // Unconditional: this window may have been locked by an earlier load of
        // the exam page, and an unlock nobody needed costs nothing.
        if (window.ExamKiosk) ExamKiosk.release();
        // Take any hall-check box down so the result screen isn't hidden behind
        // it (time can run out while a student is locked). Its record goes into
        // the result's flags below.
        if (window.HallCheck) HallCheck.stop();

        // Disable submit button and show loading state
        const submitBtn = document.getElementById('submit-btn');
        const originalBtnText = submitBtn ? submitBtn.textContent : 'Submit Exam';
        if (submitBtn) {
            submitBtn.disabled = true;
            submitBtn.textContent = '⏳ Submitting...';
            submitBtn.style.opacity = '0.7';
        }

        if (takeExam.timer) {
            takeExam.timer.stop();
        }

        // Grading Logic
        let score = 0;
        let totalPoints = 0;

        if (takeExam.mode === 'resolve') {
            // In resolve mode, only grade the flagged questions
            // and update the existing score
            const results = await dataService.getResults({ studentId: takeExam.user.id });
            const existingResult = results.find(r => r.id === takeExam.resultId);

            if (!existingResult) {
                takeExam._isSubmitting = false;
                if (submitBtn) {
                    submitBtn.disabled = false;
                    submitBtn.textContent = originalBtnText;
                    submitBtn.style.opacity = '1';
                }
                takeExam.showNotice('Error: Could not find existing result', 'error');
                return;
            }

            // Get existing data
            const existingPercentage = parseFloat(existingResult.score) || 0;
            totalPoints = parseFloat(existingResult.totalPoints) || 100;

            // Convert existing percentage to points
            const existingPoints = (existingPercentage / 100) * totalPoints;

            // Calculate points for flagged questions only
            const flaggedQuestions = takeExam.subsetQuestions;
            let flaggedOldScore = 0;
            let flaggedNewScore = 0;

            flaggedQuestions.forEach(q => {
                // Skip theory questions - they require manual grading
                if (q.type === 'theory') {
                    return;
                }

                const points = parseFloat(q.points) || 0.5;
                const newAnswer = takeExam.answers[q.id];
                const oldAnswer = existingResult.answers[q.id];

                // Calculate old score for this question
                if (q.type === 'fill_blank') {
                    if (oldAnswer && q.correctAnswer &&
                        oldAnswer.trim().toLowerCase() === q.correctAnswer.trim().toLowerCase()) {
                        flaggedOldScore += points;
                    }
                    if (newAnswer && q.correctAnswer &&
                        newAnswer.trim().toLowerCase() === q.correctAnswer.trim().toLowerCase()) {
                        flaggedNewScore += points;
                    }
                } else if (q.type === 'match') {
                    if (oldAnswer) {
                        let allCorrect = true;
                        q.pairs.forEach((pair, idx) => {
                            if (oldAnswer[idx] !== pair.right) allCorrect = false;
                        });
                        if (allCorrect) flaggedOldScore += points;
                    }
                    if (newAnswer) {
                        let allCorrect = true;
                        q.pairs.forEach((pair, idx) => {
                            if (newAnswer[idx] !== pair.right) allCorrect = false;
                        });
                        if (allCorrect) flaggedNewScore += points;
                    }
                } else {
                    const correctOpt = q.options.find(o => o.isCorrect);
                    if (correctOpt) {
                        if (correctOpt.id === oldAnswer) flaggedOldScore += points;
                        if (correctOpt.id === newAnswer) flaggedNewScore += points;
                    }
                }
            });

            // Update total score: remove old flagged scores, add new flagged scores
            score = Number(existingPoints) - Number(flaggedOldScore) + Number(flaggedNewScore);

            console.log('🔢 Score Calculation:', {
                existingPercentage,
                existingPoints,
                flaggedOldScore,
                flaggedNewScore,
                newTotalPoints: score,
                totalPoints
            });

        } else {
            // Normal mode: grade all questions
            takeExam.exam.questions.forEach(q => {
                const points = parseFloat(q.points) || 0.5;

                // Skip theory questions - they require manual grading
                if (q.type === 'theory') {
                    // Don't add to totalPoints or score for auto-grading
                    // Teacher will grade these manually
                    return;
                }

                totalPoints += points;
                const answer = takeExam.answers[q.id];

                if (q.type === 'fill_blank') {
                    if (answer && q.correctAnswer &&
                        answer.trim().toLowerCase() === q.correctAnswer.trim().toLowerCase()) {
                        score += points;
                    }
                } else if (q.type === 'match') {
                    if (answer) {
                        let allCorrect = true;
                        q.pairs.forEach((pair, idx) => {
                            if (answer[idx] !== pair.right) allCorrect = false;
                        });
                        if (allCorrect) score += points;
                    }
                } else if (q.type === 'image_multi') {
                    // Picture Comprehension: Score based on correct sub-answers
                    if (answer && q.subQuestions) {
                        let correctCount = 0;
                        q.subQuestions.forEach(subQ => {
                            if (answer[subQ.id] === subQ.correctAnswer) {
                                correctCount++;
                            }
                        });
                        // Score proportionally: (correct / total) * points
                        if (q.subQuestions.length > 0) {
                            const pointsPerSubQ = points / q.subQuestions.length;
                            score += correctCount * pointsPerSubQ;
                        }
                    }
                } else {
                    if (answer) {
                        const correctOpt = q.options.find(o => o.isCorrect);
                        if (correctOpt && correctOpt.id === answer) {
                            score += points;
                        }
                    }
                }
            });
        }

        const percentage = totalPoints > 0 ? Math.round((score / totalPoints) * 100) : 0;

        // Handle Result Flags
        let finalFlags = JSON.parse(JSON.stringify(takeExam.flagged)); // Deep clone
        if (takeExam.mode === 'resolve') {
            // Update status to 'accepted' instead of deleting, so we keep history
            const resolvedIds = takeExam.resolvedFlags.map(f => f[0]);
            console.log('🏁 Marking flags as accepted:', resolvedIds);
            resolvedIds.forEach(id => {
                if (finalFlags[id] && typeof finalFlags[id] === 'object') {
                    finalFlags[id].status = 'accepted';
                    console.log(`  ✅ Flag ${id} updated to 'accepted':`, finalFlags[id]);
                }
            });
            console.log('📋 Final flags object:', finalFlags);
        }

        // Store decimals in flags metadata (DB total_points column is Integer)
        finalFlags._real_total_points = totalPoints;
        finalFlags._real_points_scored = score;

        // A proctoring breach forced this submission. The flag is what locks the
        // attempt — the student dashboard already hides any exam with a completed
        // result, so this adds the reason a teacher needs in order to decide
        // whether to grant a retake, and the clock a retake should resume from.
        if (takeExam._breachInfo) {
            const b = takeExam._breachInfo;
            finalFlags._proctor = {
                breached: true,
                reason: b.reason || 'left_page',
                at: new Date().toISOString(),
                strikes: b.strikes || 0,
                remainingSeconds: b.remainingSeconds ?? null,
                events: b.events || [],
                via: 'client'
            };
        }

        // Hall check record: how often the student was asked, missed or got
        // locked out — so a teacher can see it alongside the score.
        const hallSummary = window.HallCheck ? HallCheck.summary() : null;
        if (hallSummary) finalFlags._hallCheck = hallSummary;

        const resultData = {
            examId: takeExam.exam.id,
            studentId: takeExam.user.id,
            studentName: takeExam.user.name,
            answers: takeExam.answers,
            score: percentage,
            totalPoints: Math.round(totalPoints),
            passScore: takeExam.exam.passScore,
            passed: percentage >= takeExam.exam.passScore,
            flags: finalFlags,
            examSnapshot: {
                title: takeExam.exam.title,
                subject: takeExam.exam.subject,
                targetClass: takeExam.exam.targetClass,
                duration: takeExam.exam.duration,
                hasTheory: takeExam.exam.hasTheory,
                theoryCount: takeExam.exam.theoryCount
            }
        };

        try {
            if (takeExam.mode === 'resolve') {
                console.log('📡 Updating result flags:', finalFlags);
                console.log('📊 Updated score:', score, '/', totalPoints, '(', percentage, '%)');

                // Calculate if passed based on updated score
                const passScore = takeExam.exam.passScore || 50;
                const passed = percentage >= passScore;

                // UPDATE existing result using dataService
                // Only sending fields that student is likely allowed to update
                await dataService.updateResult(takeExam.resultId, {
                    answers: takeExam.answers,
                    score: percentage,
                    // totalPoints, passScore, passed might be restricted by RLS
                    flags: finalFlags
                });

                console.log('✅ Result updated successfully, Verifying persistence...');

                // Double check persistence by refetching
                const verifyResults = await dataService.getResults({ studentId: takeExam.user.id });
                const verifiedResult = verifyResults.find(r => r.id === takeExam.resultId);

                let allAccepted = true;
                if (verifiedResult && verifiedResult.flags) {
                    const resolvedIds = takeExam.resolvedFlags.map(f => f[0]);
                    resolvedIds.forEach(id => {
                        const flag = verifiedResult.flags[id];
                        if (!flag || flag.status !== 'accepted') {
                            console.error(`❌ PERSISTENCE CHECK FAILED: Flag ${id} is still '${flag ? flag.status : 'missing'}' in DB!`);
                            allAccepted = false;
                        } else {
                            console.log(`  ✅ Verified flag ${id} is accepted in DB.`);
                        }
                    });
                } else {
                    console.error('❌ Could not refetch result for verification.');
                    allAccepted = false;
                }

                if (!allAccepted) {
                    takeExam.showNotice('Warning: Flag status update verification failed. Please screenshot this and tell your teacher.', 'error');
                } else {
                    takeExam.showResultModal('Answers Updated!', 'Your review answers have been successfully updated.', score, totalPoints, percentage, passed);
                }
            } else {
                await dataService.saveResult(resultData);
                await takeExam._clearProgress();
                await takeExam._clearSnapshot();
                // Safe only here: the server now holds the result, breach flag and all.
                takeExam._clearProctorMarkers();
                // Signal dashboard to force-refresh results on next load
                sessionStorage.setItem('force_refresh_dashboard', '1');
                const passed = percentage >= takeExam.exam.passScore;
                takeExam.showResultModal('Exam Submitted!', 'You have successfully completed the exam.', score, totalPoints, percentage, passed);
            }
            // window.location.href = takeExam._exitUrl(); // REMOVED - Handled by modal button
        } catch (err) {
            console.error('Submission error:', err);

            // Check if it was saved offline
            if (err.message === 'Saved Offline') {
                // Successfully queued for later sync
                await takeExam._keepProgressWhileQueued();
                await takeExam._clearSnapshot();
                sessionStorage.setItem('force_refresh_dashboard', '1');
                // Start retrying straight away — the connection may already be usable
                // again, and waiting for an 'online' event that never fires is what
                // left these submissions stranded.
                if (dataService.startPendingSyncDriver) {
                    dataService.startPendingSyncDriver({ intervalMs: 20000 });
                }
                takeExam.showResultModal('Exam Saved Offline!', 'Your answers have been saved locally and will sync automatically when you\'re back online.', score, totalPoints, percentage, undefined, true);
                return;
            }

            // Check if network error - save locally as backup
            if (dataService.isNetworkError(err)) {
                // Queue for later sync via the shared queue, so this lands in the same
                // store the sync actually reads. Writing straight to localStorage here
                // is what let these submissions get wiped before they were ever sent.
                const submission = {
                    _local_id: Date.now(),
                    exam_id: resultData.examId,
                    student_id: resultData.studentId,
                    score: resultData.score,
                    total_points: resultData.totalPoints,
                    pass_score: resultData.passScore,
                    passed: resultData.passed,
                    answers: resultData.answers,
                    flags: { ...resultData.flags, _status: 'completed', _studentName: resultData.studentName || '' },
                    exam_title: resultData.examSnapshot?.title || '',
                    exam_subject: resultData.examSnapshot?.subject || '',
                    exam_target_class: resultData.examSnapshot?.targetClass || '',
                    exam_duration: resultData.examSnapshot?.duration ?? null,
                    exam_has_theory: !!resultData.examSnapshot?.hasTheory,
                    exam_theory_count: resultData.examSnapshot?.theoryCount ?? 0,
                    submitted_at: ((dataService.getTrustedNow && dataService.getTrustedNow()) || new Date()).toISOString()
                };
                try {
                    await dataService.queuePendingSubmission(submission);
                } catch (queueErr) {
                    // Nothing was persisted anywhere. Do NOT clear local progress —
                    // that is the student's only remaining copy of their answers.
                    console.error('Failed to queue offline submission:', queueErr);
                    takeExam._isSubmitting = false;
                    takeExam._resumeHallCheckAfterFailedSubmit();
                    const btn = document.getElementById('submit-btn');
                    if (btn) {
                        btn.disabled = false;
                        btn.textContent = 'Submit Exam';
                        btn.style.opacity = '1';
                    }
                    await Utils.showAlert(
                        'Could Not Save',
                        'Your answers could not be saved to this device and have NOT been submitted.\n\nDo not close this page. Please tell your teacher immediately.'
                    );
                    return;
                }

                // Safe to clear only now that the answers are persisted.
                await takeExam._keepProgressWhileQueued();
                await takeExam._clearSnapshot();

                if (dataService.startPendingSyncDriver) {
                    dataService.startPendingSyncDriver({ intervalMs: 20000 });
                }
                takeExam.showResultModal('Saved Offline', 'Network issue detected. Your answers have been saved locally.', score, totalPoints, percentage, undefined, true);
                return;
            }

            // Re-enable button on error so user can retry
            takeExam._isSubmitting = false;
            takeExam._resumeHallCheckAfterFailedSubmit();
            const submitBtn = document.getElementById('submit-btn');
            if (submitBtn) {
                submitBtn.disabled = false;
                submitBtn.textContent = 'Submit Exam';
                submitBtn.style.opacity = '1';
            }

            // Show user-friendly error with retry option
            takeExam.showNotice(`⚠️ Submission issue: ${err.message}. Your answers are saved - tap Submit to retry.`, 'error');
        }
    },

    showAlert: (title, message, onOk) => {
        Utils.showAlert(title, message).then(() => {
            if (onOk) onOk();
        });
    },

    showResultModal: (title, message, score, totalPoints, percentage, passed, isOffline = false) => {
        const modal = document.getElementById('result-modal');
        if (!modal) {
            Utils.showAlert(title, `${message}\nScore: ${score}/${totalPoints} (${percentage}%)`).then(() => {
                window.location.href = takeExam._exitUrl();
            });
            return;
        }

        const statusEl = document.getElementById('result-status');
        const iconEl = document.getElementById('result-icon');
        const container = document.getElementById('result-score-container');

        // Entrance results belong to the school's ranked admission list, not to
        // the candidate — never show a prospective student their score.
        if (takeExam.isAdmission) {
            document.getElementById('result-title').textContent =
                isOffline ? 'Saved on this device' : 'Responses recorded';
            document.getElementById('result-message').innerHTML = isOffline
                ? 'Your answers are saved on this device and will be sent automatically once you are back online.'
                : 'Your answers have been submitted successfully.';
            container.style.display = 'none';
            statusEl.style.display = 'none';
            iconEl.textContent = isOffline ? '📱' : '✅';
            const exitBtn = document.getElementById('result-exit-btn');
            if (exitBtn) exitBtn.textContent = 'Continue';
            modal.style.display = 'flex';
            return;
        }

        document.getElementById('result-title').textContent = title;
        document.getElementById('result-message').innerHTML = message;

        document.getElementById('result-score').textContent = `${percentage}%`;
        document.getElementById('result-points').textContent = `${Math.round(score * 10) / 10} / ${totalPoints} Points`;

        // Reset styles and classes
        container.style.border = 'none';

        if (passed !== undefined && !isOffline) {
            statusEl.textContent = passed ? 'PASSED' : 'FAILED';
            statusEl.style.color = passed ? 'var(--success-color)' : 'var(--accent-color)';
            statusEl.style.backgroundColor = passed ? 'rgba(39, 174, 96, 0.1)' : 'rgba(231, 76, 60, 0.1)';
            statusEl.style.display = 'inline-block';
            iconEl.textContent = passed ? '🎉' : '📝';
        } else if (isOffline) {
            statusEl.textContent = 'SAVED OFFLINE';
            statusEl.style.color = '#e67e22'; // Orange
            statusEl.style.backgroundColor = 'rgba(230, 126, 34, 0.1)';
            statusEl.style.display = 'inline-block';
            iconEl.textContent = '📱';
            container.style.border = '2px dashed #f39c12';
            // Live upload status under the message, so the student knows when
            // it is safe to log out.
            const msgEl = document.getElementById('result-message');
            if (msgEl && !document.getElementById('upload-status')) {
                const s = document.createElement('div');
                s.id = 'upload-status';
                s.style.cssText = 'margin-top:10px; font-weight:700; font-size:0.9rem;';
                msgEl.appendChild(s);
            }
            takeExam._watchUpload();
        } else {
            statusEl.style.display = 'none';
            iconEl.textContent = '✅';
        }

        modal.style.display = 'flex';
    },

    // Helper to show notices (offline mode, errors, etc.)
    showNotice: (message, type = 'info') => {
        // Remove any existing notice
        const existing = document.getElementById('exam-notice');
        if (existing) existing.remove();

        const colors = {
            info: { bg: '#e3f2fd', color: '#1565c0', border: '#90caf9' },
            warning: { bg: '#fff3e0', color: '#e65100', border: '#ffcc80' },
            error: { bg: '#ffebee', color: '#c62828', border: '#ef9a9a' },
            success: { bg: '#e8f5e9', color: '#2e7d32', border: '#a5d6a7' }
        };

        const style = colors[type] || colors.info;

        const notice = document.createElement('div');
        notice.id = 'exam-notice';
        notice.style.cssText = `
            position: fixed;
            top: 70px;
            left: 50%;
            transform: translateX(-50%);
            background: ${style.bg};
            color: ${style.color};
            border: 1px solid ${style.border};
            padding: 12px 20px;
            border-radius: 8px;
            box-shadow: 0 4px 15px rgba(0,0,0,0.15);
            z-index: 10000;
            font-size: 0.9rem;
            max-width: 90%;
            text-align: center;
            display: flex;
            align-items: center;
            gap: 10px;
        `;

        notice.innerHTML = `
            <span>${message}</span>
            <button onclick="this.parentElement.remove()" style="
                background: none;
                border: none;
                font-size: 1.2rem;
                cursor: pointer;
                color: ${style.color};
                padding: 0 4px;
            ">×</button>
        `;

        document.body.appendChild(notice);

        // Auto-hide success and info after 6 seconds
        if (type === 'success' || type === 'info') {
            setTimeout(() => {
                if (notice.parentElement) {
                    notice.style.opacity = '0';
                    notice.style.transform = 'translateX(-50%) translateY(-20px)';
                    notice.style.transition = 'all 0.3s ease';
                    setTimeout(() => notice.remove(), 300);
                }
            }, 6000);
        }
    }
};

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', takeExam.init);
} else {
    takeExam.init();
}

