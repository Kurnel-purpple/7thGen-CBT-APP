/**
 * Exam Manager Module
 * Handles creation and editing of exams
 */

// HTML escape helper (Utils has no escapeHtml method)
const escHtml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const examManager = {
    questions: [],
    uploadedMedia: [], // Store uploaded images/diagrams

    currentExamId: null,


    // ========== MEDIA MANAGEMENT ==========

    openMediaModal: () => {
        document.getElementById('media-modal').style.display = 'block';
        examManager.renderMediaGallery();
        examManager.initMediaUploadHandlers();
    },

    // Open media modal with a specific question pre-selected for quick assignment
    openMediaModalForQuestion: (questionId) => {
        examManager._pendingQuestionId = questionId; // Store the question ID
        document.getElementById('media-modal').style.display = 'block';
        examManager.renderMediaGallery();
        examManager.initMediaUploadHandlers();
    },

    closeMediaModal: () => {
        const pendingQId = examManager._pendingQuestionId;
        document.getElementById('media-modal').style.display = 'none';
        // Clear pending question ID
        examManager._pendingQuestionId = null;
        // Re-render questions to show any newly attached media
        examManager.renderQuestions();
        // Update media preview inside the Add Question modal if it's open
        examManager._updateModalMediaPreview(pendingQId);
    },

    _updateModalMediaPreview: (questionId) => {
        const preview = document.getElementById('modal-media-preview');
        if (!preview) return;
        const qId = questionId || examManager._editingQuestionId;
        if (!qId) { preview.innerHTML = ''; examManager._toggleEditorForImageType(false); return; }
        const media = examManager.getMediaForQuestion(qId);
        const isImageType = examManager._modalType === 'image_mcq' || examManager._modalType === 'image_multi';

        if (media.length === 0) {
            preview.innerHTML = '';
            examManager._toggleEditorForImageType(false);
            return;
        }

        if (isImageType) {
            // Large preview for image-based question types
            preview.innerHTML = media.map(m => `
                <div style="position:relative; border-radius:12px; overflow:hidden; border:1px solid var(--border-color); max-width:100%;">
                    <img src="${m.dataUrl}" alt="${m.name || 'media'}" style="width:100%; max-height:280px; object-fit:contain; display:block; background:var(--inner-bg);">
                    <button type="button" onclick="examManager.unassignMedia('${m.id}','${qId}')" style="position:absolute; top:8px; right:8px; width:28px; height:28px; border-radius:50%; border:none; background:rgba(0,0,0,0.6); color:#fff; font-size:14px; cursor:pointer; display:flex; align-items:center; justify-content:center; line-height:1;">&times;</button>
                </div>
            `).join('');
            examManager._toggleEditorForImageType(true);
        } else {
            // Thumbnail preview for other question types
            preview.innerHTML = media.map(m => `
                <div style="position:relative; width:64px; height:64px; border-radius:8px; overflow:hidden; border:1px solid var(--border-color);">
                    <img src="${m.dataUrl}" alt="${m.name || 'media'}" style="width:100%; height:100%; object-fit:cover;">
                    <button type="button" onclick="examManager.unassignMedia('${m.id}','${qId}')" style="position:absolute; top:2px; right:2px; width:18px; height:18px; border-radius:50%; border:none; background:rgba(0,0,0,0.6); color:#fff; font-size:11px; cursor:pointer; display:flex; align-items:center; justify-content:center; line-height:1;">&times;</button>
                </div>
            `).join('');
            examManager._toggleEditorForImageType(false);
        }
    },

    _toggleEditorForImageType: (collapse) => {
        const editorContainer = document.querySelector('#add-question-modal .modal-editor-container');
        if (!editorContainer) return;
        if (collapse) {
            editorContainer.style.maxHeight = '60px';
            editorContainer.style.overflow = 'hidden';
            editorContainer.style.opacity = '0.5';
            editorContainer.style.cursor = 'pointer';
            editorContainer.title = 'Click to expand editor';
            editorContainer.onclick = () => examManager._toggleEditorForImageType(false);
        } else {
            editorContainer.style.maxHeight = '';
            editorContainer.style.overflow = '';
            editorContainer.style.opacity = '';
            editorContainer.style.cursor = '';
            editorContainer.title = '';
            editorContainer.onclick = null;
        }
    },

    // Auto-expand textarea based on content
    autoExpand: (textarea) => {
        textarea.style.height = 'auto';
        textarea.style.height = (textarea.scrollHeight) + 'px';
    },

    _readFileAsDataUrl: (file) => new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (evt) => resolve(evt.target.result);
        reader.onerror = () => reject(reader.error || new Error('Failed to read file'));
        reader.readAsDataURL(file);
    }),

    _loadImageElement: (dataUrl) => new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('Failed to load image'));
        img.src = dataUrl;
    }),

    _optimizeImageFile: async (file) => {
        const originalDataUrl = await examManager._readFileAsDataUrl(file);

        try {
            const img = await examManager._loadImageElement(originalDataUrl);
            const maxDimension = 1600;
            const needsResize = Math.max(img.width, img.height) > maxDimension;
            const isLossySource = /image\/(jpe?g|webp)/i.test(file.type);

            if (!needsResize && !isLossySource) {
                return originalDataUrl;
            }

            const scale = needsResize ? (maxDimension / Math.max(img.width, img.height)) : 1;
            const targetWidth = Math.max(1, Math.round(img.width * scale));
            const targetHeight = Math.max(1, Math.round(img.height * scale));

            const canvas = document.createElement('canvas');
            canvas.width = targetWidth;
            canvas.height = targetHeight;

            const ctx = canvas.getContext('2d');
            if (!ctx) {
                return originalDataUrl;
            }

            ctx.drawImage(img, 0, 0, targetWidth, targetHeight);

            const outputType = isLossySource ? 'image/jpeg' : 'image/png';
            const optimizedDataUrl = isLossySource
                ? canvas.toDataURL(outputType, 0.82)
                : canvas.toDataURL(outputType);

            return optimizedDataUrl.length < originalDataUrl.length ? optimizedDataUrl : originalDataUrl;
        } catch (err) {
            console.warn('Could not optimize uploaded image, using original:', err.message || err);
            return originalDataUrl;
        }
    },

    initMediaUploadHandlers: () => {
        const uploadArea = document.getElementById('media-upload-area');
        const fileInput = document.getElementById('media-file-input');

        if (!uploadArea || !fileInput) return;

        // Click to upload
        uploadArea.onclick = () => fileInput.click();

        // File input change
        fileInput.onchange = (e) => {
            examManager.handleMediaFiles(e.target.files);
            fileInput.value = ''; // Reset so same file can be uploaded again
        };

        // Drag and drop
        uploadArea.ondragover = (e) => {
            e.preventDefault();
            uploadArea.style.borderColor = 'var(--primary-color)';
            uploadArea.style.background = 'rgba(99, 102, 241, 0.1)';
        };

        uploadArea.ondragleave = (e) => {
            e.preventDefault();
            uploadArea.style.borderColor = 'var(--border-color)';
            uploadArea.style.background = 'var(--inner-bg)';
        };

        uploadArea.ondrop = (e) => {
            e.preventDefault();
            uploadArea.style.borderColor = 'var(--border-color)';
            uploadArea.style.background = 'var(--inner-bg)';

            if (e.dataTransfer.files.length > 0) {
                examManager.handleMediaFiles(e.dataTransfer.files);
            }
        };

        // Paste from clipboard (listen on modal)
        const modal = document.getElementById('media-modal');
        modal.onpaste = (e) => {
            const items = e.clipboardData?.items;
            if (!items) return;

            for (let i = 0; i < items.length; i++) {
                if (items[i].type.indexOf('image') !== -1) {
                    const file = items[i].getAsFile();
                    if (file) {
                        examManager.handleMediaFiles([file]);
                    }
                }
            }
        };
    },

    handleMediaFiles: async (files) => {
        for (const file of Array.from(files)) {
            if (!file.type.startsWith('image/')) {
                Utils.showAlert('Invalid File', `${file.name} is not an image file.`);
                continue;
            }

            try {
                const dataUrl = await examManager._optimizeImageFile(file);
                const mediaId = Utils.generateId();
                const pendingQuestionId = examManager._pendingQuestionId || null;

                const mediaItem = {
                    id: mediaId,
                    name: file.name,
                    dataUrl,
                    assignedToQuestion: pendingQuestionId, // Auto-assign if question was selected
                    uploadedAt: new Date().toISOString()
                };
                examManager.uploadedMedia.push(mediaItem);

                // If auto-assigning, also add to question's attachedMedia array
                if (pendingQuestionId) {
                    const question = examManager.questions.find(q => q.id === pendingQuestionId);
                    if (question) {
                        if (!question.attachedMedia) question.attachedMedia = [];
                        question.attachedMedia.push(mediaId);
                    }
                }

                examManager.renderMediaGallery();
            } catch (err) {
                console.warn(`Could not process uploaded media ${file.name}:`, err.message || err);
                Utils.showAlert('Upload Error', `Could not process ${file.name}. Please try another image.`);
            }
        }
    },

    renderMediaGallery: () => {
        const gallery = document.getElementById('media-gallery');
        const container = document.getElementById('uploaded-media-container');
        const noMediaMsg = document.getElementById('no-media-msg');
        const countBadge = document.getElementById('media-count');
        const statusSpan = document.getElementById('media-assignment-status');

        if (!gallery) return;

        // Show auto-assign notice if a question is pending
        if (examManager._pendingQuestionId) {
            const questionIndex = examManager.questions.findIndex(q => q.id === examManager._pendingQuestionId);
            if (questionIndex >= 0) {
                noMediaMsg.innerHTML = `
                    <div style="background: linear-gradient(135deg, rgba(99, 102, 241, 0.1), rgba(139, 92, 246, 0.1)); padding: 15px; border-radius: 8px; border-left: 4px solid var(--primary-color);">
                        <p style="margin: 0; font-weight: 600;">📷 Upload media for Question #${questionIndex + 1}</p>
                        <p style="margin: 5px 0 0; font-size: 0.85rem; color: var(--light-text);">Media you upload will be automatically assigned to this question.</p>
                    </div>
                `;
            }
        } else {
            noMediaMsg.innerHTML = '<p>No media uploaded yet. Upload some images to get started.</p>';
        }

        if (examManager.uploadedMedia.length === 0) {
            container.style.display = 'none';
            noMediaMsg.style.display = 'block';
            return;
        }

        container.style.display = 'block';
        noMediaMsg.style.display = 'none';
        countBadge.textContent = examManager.uploadedMedia.length;

        // Count assigned media
        const assignedCount = examManager.uploadedMedia.filter(m => m.assignedToQuestion).length;
        statusSpan.textContent = `${assignedCount} of ${examManager.uploadedMedia.length} media assigned to questions`;

        gallery.innerHTML = '';

        examManager.uploadedMedia.forEach(media => {
            const mediaCard = document.createElement('div');
            mediaCard.style.cssText = `
                background: var(--card-bg);
                border: 2px solid ${media.assignedToQuestion ? 'var(--primary-color)' : 'var(--border-color)'};
                border-radius: 10px;
                overflow: hidden;
                position: relative;
                transition: all 0.2s ease;
            `;

            // Build question options for dropdown
            let questionOptions = '<option value="">-- Assign to Question --</option>';
            examManager.questions.forEach((q, idx) => {
                const selected = media.assignedToQuestion === q.id ? 'selected' : '';
                const preview = q.text ? q.text.substring(0, 30) + (q.text.length > 30 ? '...' : '') : 'Untitled';
                questionOptions += `<option value="${q.id}" ${selected}>Q${idx + 1}: ${preview}</option>`;
            });

            mediaCard.innerHTML = `
                <div style="position: relative;">
                    <img src="${media.dataUrl}" alt="${escHtml(media.name || 'media')}" style="width: 100%; height: 120px; object-fit: cover;">
                    <button type="button" data-media-id="${escHtml(media.id)}" 
                        style="position: absolute; top: 5px; right: 5px; background: rgba(239, 68, 68, 0.9); color: white; border: none; border-radius: 50%; width: 24px; height: 24px; cursor: pointer; font-size: 14px; display: flex; align-items: center; justify-content: center;">
                        ×
                    </button>
                    ${media.assignedToQuestion ? `<span style="position: absolute; top: 5px; left: 5px; background: var(--primary-color); color: white; padding: 2px 8px; border-radius: 4px; font-size: 0.75rem;">Assigned</span>` : ''}
                </div>
                <div style="padding: 10px;">
                    <p style="font-size: 0.8rem; color: var(--light-text); margin-bottom: 8px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;" title="${escHtml(media.name || 'media')}">
                        ${escHtml(media.name || 'media')}
                    </p>
                    <select data-media-id="${escHtml(media.id)}" 
                        style="width: 100%; padding: 6px; border-radius: 6px; border: 1px solid var(--border-color); background: var(--inner-bg); color: var(--text-color); font-size: 0.8rem;">
                        ${questionOptions}
                    </select>
                </div>
            `;

            const removeBtn = mediaCard.querySelector('button[data-media-id]');
            if (removeBtn) removeBtn.onclick = () => examManager.removeMedia(media.id);
            const assignSelect = mediaCard.querySelector('select[data-media-id]');
            if (assignSelect) assignSelect.onchange = (e) => examManager.assignMediaToQuestion(media.id, e.target.value);

            gallery.appendChild(mediaCard);
        });
    },

    assignMediaToQuestion: (mediaId, questionId) => {
        const media = examManager.uploadedMedia.find(m => m.id === mediaId);
        if (media) {
            // If previously assigned to another question, clear that assignment
            if (media.assignedToQuestion) {
                const prevQuestion = examManager.questions.find(q => q.id === media.assignedToQuestion);
                if (prevQuestion && prevQuestion.attachedMedia) {
                    prevQuestion.attachedMedia = prevQuestion.attachedMedia.filter(id => id !== mediaId);
                }
            }

            // Assign to new question (or unassign if questionId is empty)
            media.assignedToQuestion = questionId || null;

            if (questionId) {
                const question = examManager.questions.find(q => q.id === questionId);
                if (question) {
                    if (!question.attachedMedia) question.attachedMedia = [];
                    if (!question.attachedMedia.includes(mediaId)) {
                        question.attachedMedia.push(mediaId);
                    }
                }
            }

            examManager.renderMediaGallery();
        }
    },

    removeMedia: async (mediaId) => {
        if (await Utils.showConfirm('Remove Media', 'Remove this media?')) {
            // Remove from any question it was attached to
            const media = examManager.uploadedMedia.find(m => m.id === mediaId);
            if (media && media.assignedToQuestion) {
                const question = examManager.questions.find(q => q.id === media.assignedToQuestion);
                if (question && question.attachedMedia) {
                    question.attachedMedia = question.attachedMedia.filter(id => id !== mediaId);
                }
            }

            examManager.uploadedMedia = examManager.uploadedMedia.filter(m => m.id !== mediaId);
            examManager.renderMediaGallery();
        }
    },

    getMediaForQuestion: (questionId) => {
        return examManager.uploadedMedia.filter(m => m.assignedToQuestion === questionId);
    },

    getPrimaryQuestionImage: (question) => {
        const attachedMedia = examManager.getMediaForQuestion(question.id);
        if (attachedMedia.length > 0) {
            return attachedMedia[0].dataUrl;
        }
        if (Array.isArray(question.mediaAttachments) && question.mediaAttachments.length > 0) {
            return question.mediaAttachments[0].dataUrl || null;
        }
        return question.image || null;
    },

    previewMedia: (mediaId) => {
        const media = examManager.uploadedMedia.find(m => m.id === mediaId);
        if (!media) return;

        // Create lightbox overlay
        const overlay = document.createElement('div');
        overlay.id = 'media-lightbox';
        overlay.style.cssText = `
            position: fixed;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            background: rgba(0, 0, 0, 0.9);
            display: flex;
            align-items: center;
            justify-content: center;
            z-index: 10000;
            cursor: pointer;
        `;
        overlay.onclick = () => overlay.remove();

        overlay.innerHTML = `
            <div style="position: relative; max-width: 90%; max-height: 90%;">
                <img src="${media.dataUrl}" alt="${escHtml(media.name || 'media')}" style="max-width: 100%; max-height: 90vh; border-radius: 8px; box-shadow: 0 10px 50px rgba(0,0,0,0.5);">
                <button onclick="this.parentElement.parentElement.remove(); event.stopPropagation();" 
                    style="position: absolute; top: -15px; right: -15px; background: white; color: black; border: none; border-radius: 50%; width: 36px; height: 36px; cursor: pointer; font-size: 20px; font-weight: bold; box-shadow: 0 2px 10px rgba(0,0,0,0.3);">×</button>
                <p style="text-align: center; color: white; margin-top: 15px; font-size: 0.9rem;">${escHtml(media.name || 'media')}</p>
            </div>
        `;

        document.body.appendChild(overlay);
    },

    unassignMedia: (mediaId, questionId) => {
        const media = examManager.uploadedMedia.find(m => m.id === mediaId);
        if (media) {
            media.assignedToQuestion = null;

            // Also remove from question's attachedMedia array
            const question = examManager.questions.find(q => q.id === questionId);
            if (question && question.attachedMedia) {
                question.attachedMedia = question.attachedMedia.filter(id => id !== mediaId);
            }

            examManager.renderQuestions();
        }
    },

    // ========== END MEDIA MANAGEMENT ==========


    init: async () => {
        // create-exam.html calls init() too (a fallback for late script
        // loading), so it can arrive twice. Run it once: a second, concurrent
        // run would re-apply a restored draft or reload the exam on top of it.
        if (examManager._initStarted) return;
        examManager._initStarted = true;
        console.log('examManager.init() called');
        const params = new URLSearchParams(window.location.search);
        const examId = params.get('id');
        console.log('examId from URL:', examId);

        // Coming back from the Question Bank picker page: the builder parked
        // its whole state before navigating, so restore that instead of
        // reloading the exam — reloading would throw away every unsaved edit.
        let restored = false;
        try {
            restored = await examManager._initLoad(examId);
        } finally {
            // Only now may autosave write: before this point the page is
            // blank or half-loaded, and saving it would overwrite the draft.
            examManager._autosaveReady = true;
        }
        // Editing a published exam: remember how it looked on arrival, so
        // merely opening it (or clicking around) never counts as a draft.
        // Deferred past loadExam's cascading-dropdown timers.
        if (examId && !restored) {
            setTimeout(() => { examManager._autosaveBaseline = examManager._builderSignature(); }, 600);
        }
    },

    _initLoad: async (examId) => {
        try {
            if (await examManager.restoreFromPicker()) {
                console.log('restored from picker, questions:', examManager.questions.length);
                return true;
            }
        } catch (err) {
            console.warn('[examManager] Could not restore the parked exam:', err);
        }

        // An exam seeded from the Question Bank is a deliberate fresh start and
        // wins over any unfinished draft.
        let pendingDraft = null;
        if (!examId) {
            const cbtService = window.__moduleLoader?.getModuleService('cbt');
            pendingDraft = cbtService?.consumePendingExamDraft?.() || null;
            if (!pendingDraft) {
                // Fallback: the draft (already sanitized when saved) can be
                // sitting in sessionStorage even when the CBT module service
                // isn't registered on this page — e.g. an exam seeded from the
                // Question Bank. Without this, seeded questions never appear.
                try {
                    const raw = sessionStorage.getItem('cbt.pendingExamDraft');
                    if (raw) {
                        pendingDraft = JSON.parse(raw);
                        sessionStorage.removeItem('cbt.pendingExamDraft');
                    }
                } catch (e) {
                    console.warn('[examManager] failed to read pending exam draft:', e);
                }
            }
        }

        // Interrupted earlier (phone call, refresh, failed publish, re-login)?
        if (!pendingDraft) {
            try {
                if (await examManager.restoreAutosave()) {
                    console.log('restored interrupted exam, questions:', examManager.questions.length);
                    return true;
                }
            } catch (err) {
                console.warn('[examManager] Could not restore the interrupted exam:', err);
            }
        }

        if (examId) {
            const heading = document.querySelector('h1') || document.querySelector('.create-exam-card-header h2');
            if (heading) heading.textContent = 'Edit Exam';
            document.title = 'Edit Exam - CBT Exam';
            await examManager.loadExam(examId);
            console.log('loadExam complete, questions:', examManager.questions.length);
            return false;
        }

        if (pendingDraft) {
            examManager.applyDraft(pendingDraft);
        }
        return false;
    },

    // Fabric.js canvas instance for bulk import
    importCanvasInstance: null,

    loadExam: async (id) => {
        try {
            const exam = await dataService.getExamById(id);
            if (!exam) {
                await Utils.showAlert('Error', 'Exam not found');
                window.location.href = 'teacher-dashboard.html';
                return;
            }

            examManager.currentExamId = exam.id;
            examManager.questions = (exam.questions && Array.isArray(exam.questions)) ? exam.questions : [];

            // Populate Form
            document.getElementById('exam-title').value = exam.title;

            // Handle school level and subject (cascading dropdown)
            const schoolLevelSelect = document.getElementById('exam-school-level');
            const subjectSelect = document.getElementById('exam-subject');
            const targetClassSelect = document.getElementById('exam-target-class');

            if (schoolLevelSelect && exam.schoolLevel) {
                // Wait slightly for DOMContentLoaded cascading event listeners in create-exam to attach
                setTimeout(() => {
                    schoolLevelSelect.value = exam.schoolLevel;
                    // Trigger change event to populate subjects and target classes
                    schoolLevelSelect.dispatchEvent(new Event('change'));

                    // Wait for options to render, then set the subject and target class
                    setTimeout(() => {
                        if (subjectSelect) {
                            subjectSelect.value = exam.subject;
                        }
                        if (targetClassSelect) {
                            targetClassSelect.value = exam.targetClass || 'All';
                        }
                        // Sync steps chain UI
                        if (typeof populateChainDropdowns === 'function') populateChainDropdowns(exam.schoolLevel);
                        if (typeof updateStepsChainState === 'function') updateStepsChainState();
                    }, 50);
                }, 100);
            } else {
                if (subjectSelect) {
                    subjectSelect.value = exam.subject;
                }
                if (targetClassSelect) {
                    targetClassSelect.value = exam.targetClass || 'All';
                }
                // Sync steps chain UI
                if (typeof populateChainDropdowns === 'function') populateChainDropdowns(exam.schoolLevel);
                if (typeof updateStepsChainState === 'function') updateStepsChainState();
            }
            document.getElementById('exam-duration').value = exam.duration;
            document.getElementById('exam-pass-score').value = exam.passScore;
            document.getElementById('exam-instructions').value = exam.instructions;

            // New fields: Scheduling and Scrambling
            const scheduledDateInput = document.getElementById('exam-scheduled-date');
            if (scheduledDateInput && exam.scheduledDate) {
                const date = new Date(exam.scheduledDate);
                const pad = n => String(n).padStart(2, '0');
                scheduledDateInput.value = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
            }

            if (exam.scrambleQuestions) {
                const scrambleYes = document.getElementById('exam-scramble-yes');
                if (scrambleYes) scrambleYes.checked = true;
            } else {
                const scrambleNo = document.getElementById('exam-scramble-no');
                if (scrambleNo) scrambleNo.checked = true;
            }

            const proctoringRadio = document.getElementById('exam-proctoring-' + (exam.proctoring || 'off'));
            if (proctoringRadio) proctoringRadio.checked = true;
            if (window.CreateExamLayout) window.CreateExamLayout.sync(); // redraw the desktop switches

            // Theory section instructions
            const theoryInstructionsInput = document.getElementById('exam-theory-instructions');
            if (theoryInstructionsInput && exam.theoryInstructions) {
                theoryInstructionsInput.value = exam.theoryInstructions;
            }

            // Restore uploaded media from questions (for editing existing exams)
            examManager.uploadedMedia = [];
            examManager.questions.forEach(q => {
                if (q.mediaAttachments && Array.isArray(q.mediaAttachments)) {
                    q.mediaAttachments.forEach(media => {
                        // Add to uploadedMedia array with assignment info
                        examManager.uploadedMedia.push({
                            id: media.id,
                            name: media.name,
                            dataUrl: media.dataUrl,
                            assignedToQuestion: q.id,
                            uploadedAt: new Date().toISOString()
                        });
                    });
                }
                // For image_mcq/image_multi: if q.image exists but no mediaAttachments, restore it
                if ((q.type === 'image_mcq' || q.type === 'image_multi') && q.image && (!q.mediaAttachments || q.mediaAttachments.length === 0)) {
                    const syntheticId = Utils.generateId();
                    examManager.uploadedMedia.push({
                        id: syntheticId,
                        name: 'Question Image',
                        dataUrl: q.image,
                        assignedToQuestion: q.id,
                        uploadedAt: new Date().toISOString()
                    });
                }
            });

            console.log('loadExam: questions loaded:', examManager.questions.length, examManager.questions.map(q => q.type));
            examManager.renderInstructionsList();
            examManager.renderQuestions();
            console.log('loadExam: renderQuestions done, container innerHTML length:', document.getElementById('questions-container')?.innerHTML.length);
        } catch (err) {
            console.error('loadExam error:', err);
            const msg = (err.message || '').toLowerCase();
            if (msg.includes('fetch') || msg.includes('network')) {
                await Utils.showAlert('Connection Error', 'Unable to load the exam. Please check your internet connection and try again.');
            } else {
                await Utils.showAlert('Load Error', 'Could not load this exam. It may have been deleted or you may not have permission to edit it.');
            }
        }
    },

    /**
     * Turn a Question Bank record into an exam question.
     *
     * Mirrors cloneQuestion() in cbt/service.js, which handles the same
     * conversion for the seed-a-whole-exam route — the bank stores the correct
     * choice as an `answer` id, while the builder wants `isCorrect` on the
     * option itself.
     *
     * A fresh id is minted rather than reusing the bank's: the same bank
     * question can legitimately be pulled in twice, and two questions sharing
     * an id would break editing and media assignment.
     */
    questionFromBank: (bankQuestion) => {
        const type = bankQuestion.type || 'mcq';
        const answer = bankQuestion.answer || '';

        let options = Array.isArray(bankQuestion.options)
            ? bankQuestion.options.map((option) => ({ ...option }))
            : [];
        if (answer && (type === 'mcq' || type === 'image_mcq') && options.length > 0) {
            const alreadyMarked = options.some((option) => option.isCorrect);
            if (!alreadyMarked) {
                options = options.map((option) => ({ ...option, isCorrect: option.id === answer }));
            }
        }

        const question = {
            id: Utils.generateId(),
            type: type,
            text: bankQuestion.text || '',
            points: Number(bankQuestion.points || 1),
            topInstruction: bankQuestion.topInstruction || '',
            image: bankQuestion.image || null,
            mediaAttachments: Array.isArray(bankQuestion.mediaAttachments)
                ? bankQuestion.mediaAttachments.map((item) => ({ ...item }))
                : [],
            // Marks where this came from, so the Save to Question Bank toggle
            // can tell a hand-written exam from a bank-assembled one.
            _fromBank: true
        };

        if (type === 'mcq' || type === 'image_mcq' || type === 'true_false') {
            question.options = options;
        }
        if (type === 'true_false' || type === 'fill_blank') {
            question.correctAnswer = bankQuestion.correctAnswer || answer || '';
        }
        if (type === 'match') {
            question.pairs = Array.isArray(bankQuestion.pairs)
                ? bankQuestion.pairs.map((pair) => ({ ...pair })) : [];
        }
        if (type === 'image_multi') {
            question.subQuestions = Array.isArray(bankQuestion.subQuestions)
                ? bankQuestion.subQuestions.map((sub) => ({ ...sub })) : [];
            question.numSubQuestions = question.subQuestions.length || 5;
            question.children = Array.isArray(bankQuestion.children)
                ? bankQuestion.children.map((child) => ({ ...child })) : [];
        }

        return question;
    },

    /**
     * Every form control the builder owns. Listed once so capture and restore
     * can never drift apart and quietly drop a field.
     */
    _snapshotFields: [
        'exam-title', 'exam-scheduled-date', 'exam-school-level', 'exam-subject',
        'exam-target-class', 'exam-duration', 'exam-pass-score',
        'exam-instructions', 'exam-theory-instructions'
    ],
    _snapshotRadios: [
        'exam-scramble-yes', 'exam-scramble-no',
        'exam-save-to-qb-yes', 'exam-save-to-qb-no',
        'exam-proctoring-off', 'exam-proctoring-warn', 'exam-proctoring-strict'
    ],

    /** The whole builder state, ready to park while we navigate away. */
    captureBuilderSnapshot: () => {
        const fields = {};
        examManager._snapshotFields.forEach((id) => {
            const control = document.getElementById(id);
            if (control) fields[id] = control.value;
        });

        const radios = {};
        examManager._snapshotRadios.forEach((id) => {
            const control = document.getElementById(id);
            if (control) radios[id] = control.checked;
        });

        const params = new URLSearchParams(window.location.search);

        return {
            examId: params.get('id') || null,
            currentExamId: examManager.currentExamId,
            fields: fields,
            radios: radios,
            questions: JSON.parse(JSON.stringify(examManager.questions)),
            uploadedMedia: JSON.parse(JSON.stringify(examManager.uploadedMedia)),
            // What the picker uses to pre-set its own filters
            context: {
                subject: fields['exam-subject'] || '',
                schoolLevel: fields['exam-school-level'] || '',
                targetClass: fields['exam-target-class'] || '',
                term: fields['exam-title'] || ''
            }
        };
    },

    /**
     * Park the exam and hand over to the Question Bank picker page.
     *
     * The picker is a full page rather than a dialog, so everything typed so
     * far has to be stored somewhere that survives the navigation — see
     * examSnapshot.js. If it cannot be stored we stay put rather than walk the
     * teacher into losing their work.
     */
    openQuestionBankPicker: async () => {
        if (!window.ExamSnapshot) {
            Utils.showAlert('Question Bank Unavailable', 'The Question Bank could not be loaded on this page.');
            return;
        }

        try {
            const stored = await window.ExamSnapshot.save(examManager.captureBuilderSnapshot());
            if (!stored) {
                await Utils.showAlert(
                    'Not Enough Room',
                    'This exam is too large to park while you browse the Question Bank. '
                        + 'Try publishing it first, then adding more questions by editing it.'
                );
                return;
            }
            window.onbeforeunload = null;   // this navigation is intentional
            const params = new URLSearchParams(window.location.search);
            const examId = params.get('id');
            window.location.href = 'question-picker.html' + (examId ? '?id=' + encodeURIComponent(examId) : '');
        } catch (err) {
            console.error('[examManager] Could not open the Question Bank picker:', err);
            Utils.showAlert('Could Not Open Question Bank', err.message || 'Please try again.');
        }
    },

    /**
     * Put the builder back exactly as it was before the picker, then append
     * anything the teacher chose there.
     *
     * @returns {Promise<boolean>} true when a snapshot was restored, so init()
     *          knows to skip its normal load path.
     */
    restoreFromPicker: async () => {
        if (!window.ExamSnapshot) return false;

        const params = new URLSearchParams(window.location.search);
        if (params.get('restore') !== '1') {
            // Not a return trip. Drop anything stale so an abandoned snapshot
            // can never land on top of a fresh exam later.
            await window.ExamSnapshot.clear();
            return false;
        }

        const snapshot = await window.ExamSnapshot.consume();
        if (!snapshot) return false;

        examManager._applySnapshot(snapshot);

        const picked = Array.isArray(snapshot.pickedQuestions) ? snapshot.pickedQuestions : [];
        picked.forEach((bankQuestion) => {
            const question = examManager.questionFromBank(bankQuestion);
            examManager.questions.push(question);

            // Carry any media across so images survive the copy
            (question.mediaAttachments || []).forEach((media) => {
                examManager.uploadedMedia.push({
                    id: media.id,
                    name: media.name,
                    dataUrl: media.dataUrl,
                    assignedToQuestion: question.id,
                    uploadedAt: new Date().toISOString()
                });
            });
        });

        examManager.renderInstructionsList();
        examManager.renderQuestions();

        if (picked.length > 0) {
            Utils.showToast(
                `Added ${picked.length} question${picked.length === 1 ? '' : 's'} from the Question Bank`,
                'success'
            );
        }
        return true;
    },

    /**
     * Put a captured builder state (captureBuilderSnapshot's shape) back into
     * the page: questions, media, every field and radio. Shared by the
     * Question Bank return trip and the interrupted-exam autosave.
     */
    _applySnapshot: (snapshot) => {
        if (snapshot.examId) {
            const heading = document.querySelector('h1') || document.querySelector('.create-exam-card-header h2');
            if (heading) heading.textContent = 'Edit Exam';
            document.title = 'Edit Exam - CBT Exam';
        }

        examManager.currentExamId = snapshot.currentExamId || null;
        examManager.questions = Array.isArray(snapshot.questions) ? snapshot.questions : [];
        examManager.uploadedMedia = Array.isArray(snapshot.uploadedMedia) ? snapshot.uploadedMedia : [];

        // School level first: it drives the cascading subject/class dropdowns,
        // so their values only stick once its change handler has run.
        const level = (snapshot.fields || {})['exam-school-level'];
        const levelSelect = document.getElementById('exam-school-level');
        if (levelSelect && level) {
            levelSelect.value = level;
            levelSelect.dispatchEvent(new Event('change'));
        }

        Object.keys(snapshot.fields || {}).forEach((id) => {
            if (id === 'exam-school-level') return;
            const control = document.getElementById(id);
            if (control) control.value = snapshot.fields[id];
        });
        Object.keys(snapshot.radios || {}).forEach((id) => {
            const control = document.getElementById(id);
            if (control) control.checked = snapshot.radios[id];
        });
        if (window.CreateExamLayout) window.CreateExamLayout.sync(); // redraw the desktop switches

        // The cascading dropdowns repopulate asynchronously, so subject and
        // class are re-applied once they exist — same trick applyDraft uses.
        setTimeout(() => {
            ['exam-subject', 'exam-target-class'].forEach((id) => {
                const control = document.getElementById(id);
                const value = (snapshot.fields || {})[id];
                if (control && value) control.value = value;
            });
            if (typeof populateChainDropdowns === 'function' && level) populateChainDropdowns(level);
            if (typeof updateStepsChainState === 'function') updateStepsChainState();
        }, 150);
    },

    // ========== INTERRUPTED-EXAM AUTOSAVE ==========
    // See examAutosave.js. Saving stays off until init() has finished
    // restoring or loading, so a blank page can never overwrite a saved draft.

    _autosaveReady: false,
    _autosaveBaseline: null, // edit mode: the exam as loaded (null = already changed)
    _autosaveTimer: null,
    _publishFailed: false,

    _autosaveUserId: () => {
        try { return dataService.getCurrentUser()?.id || null; } catch (_) { return null; }
    },

    _autosaveSlot: () => new URLSearchParams(window.location.search).get('id') || 'new',

    /** Builder state plus anything typed into Bulk Import / Answer Key but not yet applied. */
    _captureAutosave: () => {
        const draft = examManager.captureBuilderSnapshot();
        delete draft.context;

        const importModal = document.getElementById('import-modal');
        if (importModal && importModal.style.display === 'block') {
            const wp = examManager.importCanvasInstance;
            const ta = document.getElementById('import-textarea');
            if (wp && !wp.isEmpty()) draft.importDoc = wp.getJSON();
            else if (ta && ta.style.display !== 'none' && ta.value.trim()) draft.importText = ta.value;
            const pts = document.getElementById('import-points');
            if (pts && pts.value !== pts.defaultValue) draft.importPoints = pts.value;
        }

        const keyModal = document.getElementById('answer-key-modal');
        const keyInput = document.getElementById('answer-key-input');
        if (keyModal && keyModal.style.display === 'block' && keyInput && keyInput.value.trim()) {
            draft.answerKeyText = keyInput.value;
        }

        if (examManager._publishFailed) draft.publishFailed = true;
        return draft;
    },

    /** Compact fingerprint of the exam content, for "has anything changed?". */
    _builderSignature: () => {
        const s = examManager.captureBuilderSnapshot();
        return JSON.stringify([
            s.fields, s.radios, s.questions,
            (s.uploadedMedia || []).map((m) => [m.id, m.assignedToQuestion])
        ]);
    },

    /** Edit mode: true once the exam differs from how it was loaded. */
    _hasUnsavedEdits: (draft) => {
        if (draft && (draft.importDoc || draft.importText || draft.answerKeyText)) return true;
        const base = examManager._autosaveBaseline;
        return base === null || examManager._builderSignature() !== base;
    },

    _draftHasWork: (draft) => !!(
        (draft.questions && draft.questions.length)
        || draft.importDoc || draft.importText || draft.answerKeyText
        || String((draft.fields || {})['exam-instructions'] || '').trim()
        || String((draft.fields || {})['exam-theory-instructions'] || '').trim()
    ),

    /** Save now. Called directly when the app is about to be backgrounded or left. */
    autosaveNow: async () => {
        if (!examManager._autosaveReady || !window.ExamAutosave) return;
        clearTimeout(examManager._autosaveTimer);
        examManager._autosaveTimer = null;
        const userId = examManager._autosaveUserId();
        if (!userId) return;
        const slot = examManager._autosaveSlot();
        try {
            const draft = examManager._captureAutosave();
            // A fresh exam with nothing in it yet, or an opened-but-unchanged
            // published one, isn't worth bringing back.
            const worthKeeping = slot === 'new'
                ? examManager._draftHasWork(draft)
                : examManager._hasUnsavedEdits(draft);
            if (!worthKeeping) {
                await window.ExamAutosave.clear(userId, slot);
                return;
            }
            await window.ExamAutosave.save(userId, slot, draft);
        } catch (err) {
            console.warn('[examManager] Autosave failed:', err);
        }
    },

    /** Save shortly after the teacher stops typing or clicking. */
    scheduleAutosave: () => {
        if (!examManager._autosaveReady) return;
        clearTimeout(examManager._autosaveTimer);
        examManager._autosaveTimer = setTimeout(examManager.autosaveNow, 1200);
    },

    discardAutosave: async () => {
        clearTimeout(examManager._autosaveTimer);
        examManager._autosaveReady = false;   // nothing may re-save it on the way out
        const userId = examManager._autosaveUserId();
        if (userId && window.ExamAutosave) {
            try { await window.ExamAutosave.clear(userId, examManager._autosaveSlot()); } catch (_) { /* ignore */ }
        }
    },

    /**
     * Bring back an interrupted exam for this user and this exam slot.
     * @returns {Promise<boolean>} true when a draft was restored
     */
    restoreAutosave: async () => {
        const userId = examManager._autosaveUserId();
        if (!userId || !window.ExamAutosave) return false;
        const slot = examManager._autosaveSlot();
        const draft = await window.ExamAutosave.load(userId, slot);
        if (!draft) return false;

        examManager._applySnapshot(draft);
        examManager._publishFailed = !!draft.publishFailed;
        examManager.renderInstructionsList();
        examManager.renderQuestions();
        examManager._showRestoreBanner(draft, slot);

        // Re-open whichever tool was half-used, with its text back in it.
        if (draft.importDoc || draft.importText) {
            examManager._pendingImport = { doc: draft.importDoc || null, text: draft.importText || '', points: draft.importPoints };
            examManager.openImportModal({ restoring: true });
        } else if (draft.answerKeyText) {
            examManager.openAnswerKeyModal({ text: draft.answerKeyText });
        }
        return true;
    },

    _showRestoreBanner: (draft, slot) => {
        const anchor = document.querySelector('#create-exam-form .create-exam-row1');
        if (!anchor) return;
        document.getElementById('ce-restore-banner')?.remove();

        const when = new Date(draft.savedAt || Date.now());
        const sameDay = when.toDateString() === new Date().toDateString();
        const time = when.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
        const stamp = sameDay ? `today at ${time}` : `yesterday at ${time}`;
        const n = (draft.questions || []).length;
        const qText = `${n} question${n === 1 ? '' : 's'}`;

        const message = draft.publishFailed
            ? `<strong>This exam didn't publish, but nothing was lost.</strong> Your ${qText} and settings from ${stamp} are all here. Check them, then press <strong>Publish</strong>.`
            : `<strong>Picked up where you left off.</strong> Your ${qText} and settings from ${stamp} have been restored.`;
        const discardLabel = slot === 'new' ? 'Start fresh' : 'Discard changes';

        const banner = document.createElement('div');
        banner.id = 'ce-restore-banner';
        banner.className = 'ce-restore-banner' + (draft.publishFailed ? ' is-warning' : '');
        banner.setAttribute('role', 'status');
        banner.innerHTML = `
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><polyline points="3 3 3 8 8 8"/></svg>
            <p>${message}</p>
            <div class="ce-restore-actions">
                <button type="button" class="ghost-cta" data-act="discard" style="--cta-color:#EA4335;">${discardLabel}</button>
                <button type="button" class="ce-restore-close" data-act="close" aria-label="Dismiss">&times;</button>
            </div>`;
        anchor.parentNode.insertBefore(banner, anchor);

        banner.querySelector('[data-act="close"]').addEventListener('click', () => banner.remove());
        banner.querySelector('[data-act="discard"]').addEventListener('click', async () => {
            const ok = await Utils.showConfirm(
                slot === 'new' ? 'Start a fresh exam?' : 'Discard your changes?',
                slot === 'new'
                    ? `The ${qText} restored here will be deleted from this device. This can't be undone.`
                    : 'Your unsaved changes will be deleted and the exam reloaded as it was last published.'
            );
            if (!ok) return;
            await examManager.discardAutosave();
            window.onbeforeunload = null;
            window.location.reload();
        });
    },

    /** Cancel = a deliberate exit, so the draft goes with it (after one check). */
    cancelExam: async () => {
        const isNew = examManager._autosaveSlot() === 'new';
        const current = examManager._captureAutosave();
        const hasWork = isNew
            ? examManager._draftHasWork(current)
            : examManager._hasUnsavedEdits(current);
        if (hasWork) {
            const ok = await Utils.showConfirm(
                isNew ? 'Leave without publishing?' : 'Leave without saving?',
                isNew
                    ? 'Everything you have entered for this exam will be discarded.'
                    : 'Your unsaved changes to this exam will be discarded.'
            );
            if (!ok) return;
        }
        await examManager.discardAutosave();
        window.onbeforeunload = null;
        window.location.href = 'teacher-dashboard.html';
    },

    /**
     * Grey out the "Save to Question Bank" toggle, forcing it to No.
     *
     * Left visible rather than hidden so the teacher can see the option exists
     * and why it does not apply here. Only `disabled` and a class are touched:
     * the row's visibility is owned by the module-loader poll in
     * create-exam.html, which runs on its own schedule.
     */
    lockSaveToQuestionBank: () => {
        const row = document.getElementById('save-to-qb-row');
        const noRadio = document.getElementById('exam-save-to-qb-no');
        const yesRadio = document.getElementById('exam-save-to-qb-yes');

        if (noRadio) noRadio.checked = true;
        if (yesRadio) yesRadio.checked = false;
        [noRadio, yesRadio].forEach((radio) => { if (radio) radio.disabled = true; });

        if (row && !row.classList.contains('is-locked')) {
            row.classList.add('is-locked');
            row.setAttribute('title', 'These questions came from the Question Bank.');
            const group = row.querySelector('.scramble-radio-group');
            if (group && !row.querySelector('.qb-lock-note')) {
                const note = document.createElement('small');
                note.className = 'qb-lock-note';
                note.textContent = 'Already in the Question Bank';
                group.insertAdjacentElement('afterend', note);
            }
        }
        if (window.CreateExamLayout) window.CreateExamLayout.sync(); // redraw the desktop switches
    },

    applyDraft: (draft) => {
        if (!draft) return;

        examManager.currentExamId = null;
        examManager.questions = Array.isArray(draft.questions) ? draft.questions.map(q => ({ ...q })) : [];
        examManager.uploadedMedia = [];

        const titleInput = document.getElementById('exam-title');
        if (titleInput) titleInput.value = draft.title || '';

        const schoolLevelSelect = document.getElementById('exam-school-level');
        const subjectSelect = document.getElementById('exam-subject');
        const targetClassSelect = document.getElementById('exam-target-class');
        const durationInput = document.getElementById('exam-duration');
        const passScoreInput = document.getElementById('exam-pass-score');
        const instructionsInput = document.getElementById('exam-instructions');
        const theoryInstructionsInput = document.getElementById('exam-theory-instructions');
        const scheduledDateInput = document.getElementById('exam-scheduled-date');
        const scrambleYes = document.getElementById('exam-scramble-yes');
        const scrambleNo = document.getElementById('exam-scramble-no');

        if (schoolLevelSelect && draft.schoolLevel) {
            schoolLevelSelect.value = draft.schoolLevel;
            schoolLevelSelect.dispatchEvent(new Event('change'));
        }

        // Use a longer delay to allow cascading dropdowns to fully render
        // before setting subject/class values
        setTimeout(() => {
            // Populate the hidden select options from academic data so the value can be set
            if (draft.schoolLevel && typeof window.__academicData !== 'undefined') {
                const data = window.__academicData;
                if (subjectSelect && data.subjectsByLevel?.[draft.schoolLevel]) {
                    // Only populate if empty (not already done by change event)
                    if (subjectSelect.options.length <= 1) {
                        subjectSelect.innerHTML = '<option value="">Select Subject</option>';
                        data.subjectsByLevel[draft.schoolLevel].forEach(s => {
                            const opt = document.createElement('option');
                            opt.value = s; opt.textContent = s;
                            subjectSelect.appendChild(opt);
                        });
                    }
                }
                if (targetClassSelect && data.classesByLevel?.[draft.schoolLevel]) {
                    if (targetClassSelect.options.length <= 1) {
                        targetClassSelect.innerHTML = '';
                        data.classesByLevel[draft.schoolLevel].forEach(c => {
                            const opt = document.createElement('option');
                            opt.value = c.value; opt.textContent = c.text;
                            targetClassSelect.appendChild(opt);
                        });
                    }
                }
            }
            if (subjectSelect && draft.subject) subjectSelect.value = draft.subject;
            if (targetClassSelect && draft.targetClass) targetClassSelect.value = draft.targetClass;
            if (typeof populateChainDropdowns === 'function' && draft.schoolLevel) populateChainDropdowns(draft.schoolLevel);
            if (typeof updateStepsChainState === 'function') updateStepsChainState();
        }, 150);

        if (durationInput && draft.duration) durationInput.value = draft.duration;
        if (passScoreInput && draft.passScore) passScoreInput.value = draft.passScore;
        if (instructionsInput) instructionsInput.value = draft.instructions || '';
        if (theoryInstructionsInput) theoryInstructionsInput.value = draft.theoryInstructions || '';
        if (scheduledDateInput && draft.scheduledDate) scheduledDateInput.value = draft.scheduledDate;
        if (scrambleYes && scrambleNo) {
            scrambleYes.checked = !!draft.scrambleQuestions;
            scrambleNo.checked = !draft.scrambleQuestions;
        }

        const draftProctoring = document.getElementById('exam-proctoring-' + (draft.proctoring || 'off'));
        if (draftProctoring) draftProctoring.checked = true;
        if (window.CreateExamLayout) window.CreateExamLayout.sync(); // redraw the desktop switches

        // These questions came out of the Question Bank, so pushing them back
        // in would only re-save what is already there.
        if (draft.sourceModule === 'question_bank') {
            examManager.lockSaveToQuestionBank();
        }

        examManager.questions.forEach(q => {
            if (q.mediaAttachments && Array.isArray(q.mediaAttachments)) {
                q.mediaAttachments.forEach(media => {
                    examManager.uploadedMedia.push({
                        id: media.id,
                        name: media.name,
                        dataUrl: media.dataUrl,
                        assignedToQuestion: q.id,
                        uploadedAt: new Date().toISOString()
                    });
                });
            }
        });

        examManager.renderInstructionsList();
        examManager.renderQuestions();
    },

    addQuestion: () => {
        // Open the Add Question modal instead of inline append
        examManager.openAddQuestionModal();
    },

    // ========== ADD / EDIT QUESTION MODAL ==========

    _editingQuestionId: null, // null = adding new, string = editing existing
    _modalOptions: [],        // Temporary options state for the modal
    _modalPairs: [],          // Temporary pairs state for match type
    _modalSubQuestions: [],   // Temporary sub-questions for image_multi
    _modalType: 'mcq',       // Current type selected in modal

    _typeLabels: {
        mcq: 'Multiple Choice',
        true_false: 'True / False',
        fill_blank: 'Fill in Blank',
        match: 'Matching',
        image_mcq: 'Image MCQ',
        image_multi: 'Picture Comp.',
        theory: 'Theory'
    },

    openAddQuestionModal: (questionId) => {
        const modal = document.getElementById('add-question-modal');
        if (!modal) return;

        const isEdit = questionId && typeof questionId === 'string' && questionId !== 'undefined';
        let q = null;

        if (isEdit) {
            q = examManager.questions.find(x => String(x.id) === String(questionId));
            if (!q) return;
        }

        examManager._editingQuestionId = isEdit ? q.id : null;

        // Set modal title and button text
        const titleEl = document.getElementById('add-question-modal-title');
        const saveBtnText = document.getElementById('modal-save-btn-text');
        if (titleEl) titleEl.textContent = isEdit ? 'Edit Question' : 'Add Question';
        if (saveBtnText) saveBtnText.textContent = isEdit ? 'Save Changes' : 'Add Question';

        // Set type
        examManager._modalType = isEdit ? q.type : 'mcq';

        // Set options / pairs / sub-questions (deep copy)
        if (isEdit) {
            if (q.options) examManager._modalOptions = JSON.parse(JSON.stringify(q.options));
            else examManager._modalOptions = [{ id: Utils.generateId(), text: '', isCorrect: false }, { id: Utils.generateId(), text: '', isCorrect: false }];

            if (q.pairs) examManager._modalPairs = JSON.parse(JSON.stringify(q.pairs));
            else examManager._modalPairs = [{ left: '', right: '' }, { left: '', right: '' }];

            if (q.subQuestions) examManager._modalSubQuestions = JSON.parse(JSON.stringify(q.subQuestions));
            else examManager._modalSubQuestions = [];
        } else {
            examManager._modalOptions = [
                { id: Utils.generateId(), text: '', isCorrect: false },
                { id: Utils.generateId(), text: '', isCorrect: false }
            ];
            examManager._modalPairs = [{ left: '', right: '' }, { left: '', right: '' }];
            examManager._modalSubQuestions = [];
        }

        // Set points — new questions are prefilled with the rule default for
        // the count this question brings the exam to (30 → 1, 40 → 0.5, else 1)
        const pointsInput = document.getElementById('modal-points');
        const pointsPrefill = isEdit
            ? q.points
            : examManager._defaultPointsForCount(examManager._objectiveQuestions().length + 1);
        if (pointsInput) pointsInput.value = pointsPrefill;
        examManager._modalPointsPrefill = parseFloat(pointsPrefill);

        // Update type selector buttons
        examManager._updateModalTypeButtons();

        // Render options for current type
        examManager._renderModalOptions();

        // Show media preview for this question
        examManager._updateModalMediaPreview(isEdit ? q.id : null);

        // Show modal
        modal.style.display = 'flex';
        modal.style.alignItems = 'flex-start';
        modal.style.justifyContent = 'center';

        // Mount Tiptap editor in modal
        setTimeout(() => {
            const wpMount = document.getElementById('modal-wp-mount');
            if (wpMount && window.TiptapEditor) {
                // Destroy any existing instance
                window.TiptapEditor.destroyInstance('modal-q');
                const wpInstance = window.TiptapEditor.create(wpMount, 'modal-q');
                if (isEdit && q.canvasJSON) {
                    wpInstance.loadJSON(q.canvasJSON);
                } else if (isEdit && q.text && q.text.trim() && q.text !== '[Canvas Content]') {
                    wpInstance.addTextbox(q.text, false);
                }
            }
        }, 150);
    },

    closeAddQuestionModal: () => {
        const modal = document.getElementById('add-question-modal');
        if (modal) modal.style.display = 'none';

        // Destroy Tiptap editor
        if (window.TiptapEditor) {
            window.TiptapEditor.destroyInstance('modal-q');
        }

        examManager._editingQuestionId = null;
        examManager._modalOptions = [];
        examManager._modalPairs = [];
        examManager._modalSubQuestions = [];
    },

    saveQuestionFromModal: () => {
        const type = examManager._modalType;
        const pointsInput = document.getElementById('modal-points');
        const points = pointsInput ? parseFloat(pointsInput.value) || 0 : 0.5;
        // Typing a value different from the prefill marks this question as
        // manually priced — the auto default rule then leaves it alone
        const pointsManuallyChanged = points !== examManager._modalPointsPrefill;

        // Harvest Tiptap content
        let text = '';
        let canvasJSON = null;
        let canvasImage = null;
        const wpInstance = window.TiptapEditor ? window.TiptapEditor.getInstance('modal-q') : null;
        if (wpInstance) {
            if (!wpInstance.isEmpty()) {
                canvasJSON = wpInstance.getJSON();
                canvasImage = wpInstance.getImage();
                text = wpInstance.getPlainText() || '[Canvas Content]';
            }
        }

        // Read current option values from DOM
        examManager._harvestModalOptions();

        const isEdit = !!examManager._editingQuestionId;

        if (isEdit) {
            // Update existing question
            const q = examManager.questions.find(x => String(x.id) === String(examManager._editingQuestionId));
            if (q) {
                q.type = type;
                q.text = text;
                q.canvasJSON = canvasJSON;
                q.canvasImage = canvasImage;
                q.points = points;
                if (pointsManuallyChanged) q._manualPoints = true;
                if (type === 'mcq' || type === 'true_false' || type === 'image_mcq') {
                    q.options = examManager._modalOptions;
                    delete q.correctAnswer;
                    delete q.pairs;
                    delete q.subQuestions;
                } else if (type === 'fill_blank') {
                    q.correctAnswer = examManager._modalOptions[0]?.text || '';
                    delete q.options;
                    delete q.pairs;
                    delete q.subQuestions;
                } else if (type === 'match') {
                    q.pairs = examManager._modalPairs;
                    delete q.options;
                    delete q.correctAnswer;
                    delete q.subQuestions;
                } else if (type === 'image_multi') {
                    q.subQuestions = examManager._modalSubQuestions;
                    delete q.options;
                    delete q.correctAnswer;
                    delete q.pairs;
                } else if (type === 'theory') {
                    delete q.options;
                    delete q.correctAnswer;
                    delete q.pairs;
                    delete q.subQuestions;
                }
            }
        } else {
            // Create new question
            const id = Utils.generateId();
            const newQ = {
                id: id,
                type: type,
                text: text,
                canvasJSON: canvasJSON,
                canvasImage: canvasImage,
                points: points
            };
            if (pointsManuallyChanged) newQ._manualPoints = true;
            if (type === 'mcq' || type === 'true_false' || type === 'image_mcq') {
                newQ.options = examManager._modalOptions;
            } else if (type === 'fill_blank') {
                newQ.correctAnswer = examManager._modalOptions[0]?.text || '';
            } else if (type === 'match') {
                newQ.pairs = examManager._modalPairs;
            } else if (type === 'image_multi') {
                newQ.subQuestions = examManager._modalSubQuestions;
                newQ.numSubQuestions = examManager._modalSubQuestions.length || 5;
                newQ.image = null;
            }
            examManager.questions.push(newQ);

            // Transfer any media assigned to 'pending' to the real question ID
            examManager.uploadedMedia.forEach(m => {
                if (m.assignedToQuestion === 'pending') {
                    m.assignedToQuestion = id;
                    if (!newQ.attachedMedia) newQ.attachedMedia = [];
                    if (!newQ.attachedMedia.includes(m.id)) {
                        newQ.attachedMedia.push(m.id);
                    }
                }
            });
        }

        examManager.closeAddQuestionModal();
        examManager.applyDefaultPoints();
        examManager.renderQuestions();

        // Scroll to the new/edited card
        if (!isEdit) {
            setTimeout(() => {
                const cards = document.querySelectorAll('.question-summary-card');
                if (cards.length > 0) {
                    cards[cards.length - 1].scrollIntoView({ behavior: 'smooth', block: 'center' });
                }
            }, 100);
        }
    },

    _updateModalTypeButtons: () => {
        const selector = document.getElementById('modal-type-selector');
        if (!selector) return;
        selector.querySelectorAll('.type-btn').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.type === examManager._modalType);
        });

        // Show/hide options container based on type
        const optsContainer = document.getElementById('modal-options-container');
        const addOptBtn = document.getElementById('modal-add-option-btn');
        if (optsContainer) {
            if (examManager._modalType === 'theory') {
                optsContainer.style.display = 'none';
            } else {
                optsContainer.style.display = 'block';
            }
        }
        if (addOptBtn) {
            addOptBtn.style.display = (examManager._modalType === 'mcq' || examManager._modalType === 'image_mcq') ? 'inline-flex' : 'none';
        }
    },

    _harvestModalOptions: () => {
        const type = examManager._modalType;
        const container = document.getElementById('modal-options-list');
        if (!container) return;

        if (type === 'mcq' || type === 'image_mcq') {
            const optionEls = container.querySelectorAll('.answer-option');
            optionEls.forEach((el, i) => {
                if (examManager._modalOptions[i]) {
                    const textarea = el.querySelector('textarea');
                    const radio = el.querySelector('input[type="radio"]');
                    if (textarea) examManager._modalOptions[i].text = textarea.value;
                    if (radio) examManager._modalOptions[i].isCorrect = radio.checked;
                }
            });
        } else if (type === 'fill_blank') {
            const textarea = container.querySelector('textarea');
            if (textarea) {
                if (!examManager._modalOptions[0]) examManager._modalOptions[0] = { text: '' };
                examManager._modalOptions[0].text = textarea.value;
            }
        } else if (type === 'match') {
            const pairEls = container.querySelectorAll('.answer-option');
            pairEls.forEach((el, i) => {
                if (examManager._modalPairs[i]) {
                    const left = el.querySelector('.left-item');
                    const right = el.querySelector('.right-item');
                    if (left) examManager._modalPairs[i].left = left.value;
                    if (right) examManager._modalPairs[i].right = right.value;
                }
            });
        }
    },

    _renderModalOptions: () => {
        const type = examManager._modalType;
        const container = document.getElementById('modal-options-list');
        const addOptBtn = document.getElementById('modal-add-option-btn');
        const optsContainer = document.getElementById('modal-options-container');
        if (!container) return;
        container.innerHTML = '';

        // Update label
        const label = optsContainer?.querySelector('label');

        if (type === 'mcq' || type === 'image_mcq') {
            if (label) label.textContent = 'ANSWER OPTIONS';
            if (addOptBtn) addOptBtn.style.display = 'inline-flex';
            examManager._modalOptions.forEach((opt, idx) => {
                const div = document.createElement('div');
                div.className = 'answer-option';
                div.innerHTML = `
                    <input type="radio" name="modal_correct" ${opt.isCorrect ? 'checked' : ''} title="Mark as correct">
                    <textarea class="form-control auto-expand" placeholder="Option ${idx + 1}" rows="1">${opt.text}</textarea>
                    ${examManager._modalOptions.length > 2 ? '<button type="button" class="ghost-cta ghost-cta-danger" title="Remove option" style="--cta-color: #EA4335;"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" width="16" height="16"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg></button>' : ''}
                `;
                const radio = div.querySelector('input[type="radio"]');
                radio.onchange = () => {
                    examManager._modalOptions.forEach(o => o.isCorrect = false);
                    opt.isCorrect = true;
                };
                const textarea = div.querySelector('textarea');
                textarea.oninput = (e) => {
                    opt.text = e.target.value;
                    examManager.autoExpand(e.target);
                };
                setTimeout(() => examManager.autoExpand(textarea), 0);
                if (examManager._modalOptions.length > 2) {
                    div.querySelector('button').onclick = () => {
                        examManager._modalOptions = examManager._modalOptions.filter(o => o.id !== opt.id);
                        examManager._renderModalOptions();
                    };
                }
                container.appendChild(div);
            });
        } else if (type === 'true_false') {
            if (label) label.textContent = 'ANSWER OPTIONS';
            if (addOptBtn) addOptBtn.style.display = 'none';
            // Ensure we have True/False options
            if (examManager._modalOptions.length !== 2 || examManager._modalOptions[0].text !== 'True') {
                examManager._modalOptions = [
                    { id: 'opt_true', text: 'True', isCorrect: true },
                    { id: 'opt_false', text: 'False', isCorrect: false }
                ];
            }
            examManager._modalOptions.forEach(opt => {
                const div = document.createElement('div');
                div.className = 'answer-option';
                div.innerHTML = `
                    <input type="radio" name="modal_correct" ${opt.isCorrect ? 'checked' : ''}>
                    <span style="font-weight:600;">${opt.text}</span>
                `;
                div.querySelector('input').onchange = () => {
                    examManager._modalOptions.forEach(o => o.isCorrect = false);
                    opt.isCorrect = true;
                };
                container.appendChild(div);
            });
        } else if (type === 'fill_blank') {
            if (label) label.textContent = 'CORRECT ANSWER';
            if (addOptBtn) addOptBtn.style.display = 'none';
            const val = (examManager._modalOptions[0]?.text) ||
                        (examManager._editingQuestionId ? (examManager.questions.find(q => q.id === examManager._editingQuestionId)?.correctAnswer || '') : '');
            const div = document.createElement('div');
            div.innerHTML = `
                <textarea class="form-control auto-expand" placeholder="e.g. Paris" rows="1">${val}</textarea>
            `;
            const textarea = div.querySelector('textarea');
            textarea.oninput = (e) => {
                if (!examManager._modalOptions[0]) examManager._modalOptions[0] = { text: '' };
                examManager._modalOptions[0].text = e.target.value;
                examManager.autoExpand(e.target);
            };
            setTimeout(() => examManager.autoExpand(textarea), 0);
            container.appendChild(div);
        } else if (type === 'match') {
            if (label) label.textContent = 'MATCHING PAIRS';
            if (addOptBtn) {
                addOptBtn.style.display = 'inline-flex';
                addOptBtn.textContent = '+ Add Pair';
                addOptBtn.onclick = () => {
                    examManager._modalPairs.push({ left: '', right: '' });
                    examManager._renderModalOptions();
                };
            }
            const headDiv = document.createElement('div');
            headDiv.innerHTML = `<div style="display:flex; justify-content:space-between; margin-bottom:5px; font-weight:bold; font-size:0.85rem; color:var(--light-text);"><span style="flex:1">Left Item</span><span style="width:20px"></span><span style="flex:1">Right Item</span></div>`;
            container.appendChild(headDiv);

            examManager._modalPairs.forEach((pair, pIdx) => {
                const pairDiv = document.createElement('div');
                pairDiv.className = 'answer-option';
                pairDiv.style.alignItems = 'center';
                pairDiv.innerHTML = `
                    <textarea class="form-control auto-expand left-item" placeholder="Left Item" rows="1" style="flex:1;">${pair.left}</textarea>
                    <span style="font-weight: bold;">=</span>
                    <textarea class="form-control auto-expand right-item" placeholder="Right Item" rows="1" style="flex:1;">${pair.right}</textarea>
                    <button type="button" class="btn" style="color:var(--accent-color); padding: 5px 10px; min-width: auto;">&#10005;</button>
                `;
                pairDiv.querySelector('.left-item').oninput = (e) => { pair.left = e.target.value; examManager.autoExpand(e.target); };
                pairDiv.querySelector('.right-item').oninput = (e) => { pair.right = e.target.value; examManager.autoExpand(e.target); };
                pairDiv.querySelector('button').onclick = () => {
                    examManager._modalPairs = examManager._modalPairs.filter((_, i) => i !== pIdx);
                    examManager._renderModalOptions();
                };
                container.appendChild(pairDiv);
            });
        } else if (type === 'image_multi') {
            if (label) label.textContent = 'SUB-QUESTIONS';
            if (addOptBtn) addOptBtn.style.display = 'none';

            // Number selector
            const numDiv = document.createElement('div');
            numDiv.style.marginBottom = '12px';
            const currentCount = examManager._modalSubQuestions.length || 5;
            numDiv.innerHTML = `
                <label style="font-size:0.85rem; font-weight:600; display:block; margin-bottom:4px;">Number of Questions</label>
                <select class="form-control" style="width: 80px;">${Array.from({length:100}, (_, i) => i+1).map(n => `<option value="${n}" ${currentCount === n ? 'selected' : ''}>${n}</option>`).join('')}</select>
            `;
            numDiv.querySelector('select').onchange = (e) => {
                const newCount = parseInt(e.target.value);
                while (examManager._modalSubQuestions.length < newCount) {
                    const lastNum = examManager._modalSubQuestions.length > 0
                        ? examManager._modalSubQuestions[examManager._modalSubQuestions.length - 1].number
                        : 0;
                    examManager._modalSubQuestions.push({ id: Utils.generateId(), number: lastNum + 1, correctAnswer: '' });
                }
                if (newCount < examManager._modalSubQuestions.length) {
                    examManager._modalSubQuestions = examManager._modalSubQuestions.slice(0, newCount);
                }
                examManager._renderModalOptions();
            };
            container.appendChild(numDiv);

            // Initialize sub-questions if empty
            if (examManager._modalSubQuestions.length === 0) {
                for (let i = 1; i <= 5; i++) {
                    examManager._modalSubQuestions.push({ id: Utils.generateId(), number: i, correctAnswer: '' });
                }
            }

            examManager._modalSubQuestions.forEach(subQ => {
                const subDiv = document.createElement('div');
                subDiv.className = 'sub-question-row';
                subDiv.innerHTML = `
                    <span class="sub-question-label">Q <input type="number" class="subq-number-input" value="${subQ.number}" min="1" max="999" title="Edit question number">:</span>
                    <div style="display: flex; gap: 6px; flex-wrap: wrap;">
                        ${['A','B','C','D','E'].map(opt => `
                            <label style="display:flex; align-items:center; gap:4px; cursor:pointer; padding:5px 10px; border-radius:6px; border:1px solid var(--border-color); ${subQ.correctAnswer === opt ? 'background:var(--success-color); color:white; border-color:var(--success-color);' : 'background:var(--card-bg);'}">
                                <input type="radio" name="modal_subq_${subQ.id}" value="${opt}" ${subQ.correctAnswer === opt ? 'checked' : ''} style="cursor:pointer; width:14px; height:14px;">
                                <span style="font-weight:600; font-size:0.85rem;">${opt}</span>
                            </label>
                        `).join('')}
                    </div>
                `;
                const numInput = subDiv.querySelector('.subq-number-input');
                numInput.onchange = () => {
                    subQ.number = parseInt(numInput.value) || subQ.number;
                };
                subDiv.querySelectorAll('input[type="radio"]').forEach(radio => {
                    radio.onchange = () => {
                        subQ.correctAnswer = radio.value;
                        examManager._renderModalOptions();
                    };
                });
                container.appendChild(subDiv);
            });
        } else if (type === 'theory') {
            if (optsContainer) optsContainer.style.display = 'none';
        }

        // Reset add option btn for mcq — preserve ghost CTA icon
        if (addOptBtn && (type === 'mcq' || type === 'image_mcq')) {
            addOptBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" width="16" height="16"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg> Add Option';
            addOptBtn.onclick = () => { examManager.addModalOption(); };
        }
    },

    addModalOption: () => {
        examManager._modalOptions.push({ id: Utils.generateId(), text: '', isCorrect: false });
        examManager._renderModalOptions();
    },

    // Set correct answer for MCQ/image_mcq directly from preview card
    setCorrectOption: (qId, optionIndex) => {
        const q = examManager.questions.find(q => q.id === qId);
        if (!q || !q.options) return;
        q.options.forEach((o, i) => { o.isCorrect = (i === optionIndex); });
        examManager.renderQuestions();
        examManager._scrollToNextQuestion(qId);
    },

    // Set correct answer for true/false directly from preview card
    setCorrectTF: (qId, value) => {
        const q = examManager.questions.find(q => q.id === qId);
        if (!q) return;
        q.correctAnswer = value;
        // Also update options if they exist (true_false uses options array)
        if (q.options) {
            q.options.forEach(o => {
                o.isCorrect = (o.text.toLowerCase() === value);
            });
        }
        examManager.renderQuestions();
        examManager._scrollToNextQuestion(qId);
    },

    // After marking a correct answer, glide to the next question card so the
    // teacher can run down the paper marking answers without touching the
    // scrollbar. Must be called AFTER renderQuestions() — marking an answer
    // re-renders the whole list, so the pre-render card elements are dead.
    _scrollToNextQuestion: (qId) => {
        const container = document.getElementById('questions-container');
        if (!container) return;
        const cards = Array.from(container.querySelectorAll('.question-summary-card'));
        const idx = cards.findIndex(c => String(c.dataset.id) === String(qId));
        if (idx === -1 || idx + 1 >= cards.length) return;
        const nextCard = cards[idx + 1];
        // Theory questions have no answer to pick — stop rather than glide
        // somewhere there's nothing to do.
        const nextQ = examManager.questions.find(q => String(q.id) === String(nextCard.dataset.id));
        if (!nextQ || nextQ.type === 'theory') return;
        nextCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
    },

    // ── Smart default points ──────────────────────────────
    // Rule (exact table): 30 objective questions → 1pt each,
    // 40 → 0.5pt each, any other count → 1pt each.
    _defaultPointsForCount: (count) => {
        if (count === 30) return 1;
        if (count === 40) return 0.5;
        return 1;
    },

    _objectiveQuestions: () => examManager.questions.filter(q => q.type !== 'theory'),

    // Re-apply the rule default to every objective question the teacher
    // hasn't manually priced. Runs whenever the objective count changes.
    applyDefaultPoints: () => {
        const objective = examManager._objectiveQuestions();
        const def = examManager._defaultPointsForCount(objective.length);
        objective.forEach(q => {
            if (!q._manualPoints) q.points = def;
        });
    },

    // "Automatically adjust points on all questions": one value applied to
    // every question. Marked as 'bulk' so the rule default won't fight it
    // and the manual-points confirm at publish won't nag about it.
    applyBulkPoints: async () => {
        const input = document.getElementById('bulk-points-input');
        const value = parseFloat(input ? input.value : '');
        if (!value || value <= 0) {
            await Utils.showAlert('Invalid points', 'Enter a points value greater than 0 first.');
            return;
        }
        if (examManager.questions.length === 0) {
            await Utils.showAlert('No questions', 'Add questions to the exam first.');
            return;
        }
        const n = examManager.questions.length;
        const ok = await Utils.showConfirm(
            'Apply to all questions',
            `Set ${value} point${value === 1 ? '' : 's'} on all ${n} question${n === 1 ? '' : 's'}?\n\nIf students have already taken this exam, their results are automatically re-scored with the new points when you save.`
        );
        if (!ok) return;
        examManager.questions.forEach(q => {
            q.points = value;
            q._manualPoints = 'bulk';
        });
        examManager.renderQuestions();
        if (input) input.value = '';
        Utils.showToast(`All ${n} questions set to ${value} pt${value === 1 ? '' : 's'}`, 'success');
    },

    removeQuestion: async (id) => {
        // Ensure String comparison
        const targetId = String(id);
        if (await Utils.showConfirm('Remove Question', 'Are you sure you want to remove this question?')) {
            examManager.questions = examManager.questions.filter(q => String(q.id) !== targetId);
            examManager.applyDefaultPoints();
            examManager.renderQuestions();
        }
    },

    changeQuestionType: (id, newType) => {
        const q = examManager.questions.find(q => q.id === id);
        if (q) {
            q.type = newType;
            // Reset options based on type
            if (newType === 'true_false') {
                q.options = [
                    { id: 'opt_true', text: 'True', isCorrect: true },
                    { id: 'opt_false', text: 'False', isCorrect: false }
                ];
            } else if (newType === 'fill_blank') {
                q.correctAnswer = '';
                delete q.options;
            } else if (newType === 'match') {
                q.pairs = [{ left: '', right: '' }, { left: '', right: '' }];
                delete q.options;
            } else if (newType === 'theory') {
                // Theory questions don't have options or correct answers.
                // Keep their configured points so teachers can grade against them later.
                delete q.options;
                delete q.correctAnswer;
                delete q.pairs;
                delete q.subQuestions;
                q.points = q.points || 0.5;
            } else if (newType === 'image_multi') {
                // Picture Comprehension: One image with multiple questions (A-E options each)
                q.subQuestions = [
                    { id: Utils.generateId(), number: 1, correctAnswer: '' },
                    { id: Utils.generateId(), number: 2, correctAnswer: '' },
                    { id: Utils.generateId(), number: 3, correctAnswer: '' }
                ];
                q.numSubQuestions = 3;
                delete q.options;
                delete q.correctAnswer;
                delete q.pairs;
            } else {
                // mcq or image_mcq
                q.options = [
                    { id: Utils.generateId(), text: '', isCorrect: false },
                    { id: Utils.generateId(), text: '', isCorrect: false }
                ];
                if (newType !== 'image_mcq') delete q.image;
                delete q.subQuestions;
                delete q.numSubQuestions;
            }
            examManager.renderQuestions();
        }
    },

    /**
     * Publish from the mobile action bar.
     *
     * A bare requestSubmit() dies silently here: the level/class/subject
     * selects backing the steps chain are required but display:none, and when
     * one of them is the first invalid control the browser blocks submission
     * yet cannot render a validation bubble on a hidden element — so nothing
     * visibly happens. Pre-check the required fields ourselves, scroll to the
     * first missing one's VISIBLE stand-in (the chain item, not the hidden
     * select), and say what's missing; only then hand over to the normal
     * submit path.
     */
    publishFromBar: () => {
        const form = document.getElementById('create-exam-form');
        if (!form) return;

        const fields = [
            { id: 'exam-title', name: 'Term', scrollTo: 'exam-title' },
            { id: 'exam-school-level', name: 'School Level', scrollTo: 'chain-level-value' },
            { id: 'exam-target-class', name: 'Target Class', scrollTo: 'chain-class-value' },
            { id: 'exam-subject', name: 'Subject', scrollTo: 'chain-subject-value' },
            { id: 'exam-duration', name: 'Duration', scrollTo: 'exam-duration' },
            { id: 'exam-pass-score', name: 'Passing Score', scrollTo: 'exam-pass-score' }
        ];

        // Disabled controls are skipped, mirroring native validation — subject
        // and class stay disabled until a level is chosen, and in that state
        // the level itself is what gets reported.
        const missing = fields.filter((f) => {
            const el = document.getElementById(f.id);
            return el && !el.disabled && !String(el.value || '').trim();
        });

        if (missing.length > 0) {
            const first = missing[0];
            const target = document.getElementById(first.scrollTo) || document.getElementById(first.id);
            if (target) target.scrollIntoView({ behavior: 'smooth', block: 'center' });
            Utils.showAlert(
                'Missing Information',
                `Please fill in: ${missing.map((f) => f.name).join(', ')}.`
            );
            return;
        }

        form.requestSubmit();
    },

    // ── Answer key: paste a marking key, auto-select every answer ─────────
    openAnswerKeyModal: (opts) => {
        if (examManager._objectiveQuestions().length === 0) {
            Utils.showAlert('No Questions', 'Add your questions first — the answer key is applied to the questions already in the list.');
            return;
        }
        const input = document.getElementById('answer-key-input');
        // `opts.text`: a key that was typed before an interruption, restored.
        if (input) input.value = (opts && typeof opts.text === 'string') ? opts.text : '';
        document.getElementById('answer-key-modal').style.display = 'block';
        if (input) input.focus();
        // Voice Entry module: shows the mic when the school has it.
        if (window.AnswerKeyVoice) window.AnswerKeyVoice.onOpen();
    },

    closeAnswerKeyModal: () => {
        if (window.AnswerKeyVoice) window.AnswerKeyVoice.onClose();
        document.getElementById('answer-key-modal').style.display = 'none';
        examManager.scheduleAutosave();   // drop the unapplied key from the draft
    },

    /**
     * Parse a pasted marking key and set the correct answer on each question.
     *
     * Accepted line shapes (commas/semicolons also split entries):
     *   "3. B"  "3) B"  "3: B"  "Q3 B"   — explicit question number
     *   "B"                              — unnumbered: applied in sequence
     * Answer tokens:
     *   A–Z            → that option on MCQ questions (A = first option)
     *   T/F, TRUE/FALSE → true-false questions
     *   anything else  → the literal answer for fill-in-the-blank
     *
     * Numbers refer to the question numbers displayed in the list (objective
     * questions only — theory has no key). Entries that can't be applied are
     * collected and reported rather than silently dropped, so a mis-aligned
     * key can't half-apply without the teacher knowing exactly what happened.
     */
    applyAnswerKey: () => {
        const raw = document.getElementById('answer-key-input')?.value || '';
        const objective = examManager._objectiveQuestions();

        const entries = raw
            .split(/\r?\n|[,;]/)
            .map(s => s.trim())
            .filter(Boolean);

        if (entries.length === 0) {
            Utils.showAlert('Nothing to Apply', 'Paste your answer key first.');
            return;
        }

        let applied = 0;
        const skipped = [];
        let cursor = 0; // next objective index for unnumbered entries

        entries.forEach((entry) => {
            const m = entry.match(/^(?:Q\s*)?(\d+)\s*[\.\):\-]?\s+(.+)$/i) || entry.match(/^(?:Q\s*)?(\d+)[\.\):\-]\s*(.+)$/i);
            let q, label, token;

            if (m) {
                const num = parseInt(m[1], 10);
                token = m[2].trim();
                q = objective[num - 1];
                label = `Q${num}`;
                if (!q) {
                    skipped.push(`${label}: there is no objective question ${num}`);
                    return;
                }
                cursor = num; // unnumbered entries continue from here
            } else {
                token = entry;
                q = objective[cursor];
                label = `Q${cursor + 1}`;
                if (!q) {
                    skipped.push(`"${entry}": ran past the last objective question`);
                    return;
                }
                cursor += 1;
            }

            const upper = token.toUpperCase();

            if (q.type === 'mcq' || q.type === 'image_mcq') {
                if (!/^[A-Z]$/.test(upper)) {
                    skipped.push(`${label}: "${token}" is not an option letter`);
                    return;
                }
                const idx = upper.charCodeAt(0) - 65;
                if (!q.options || idx >= q.options.length) {
                    skipped.push(`${label}: option ${upper} doesn't exist (${q.options ? q.options.length : 0} options)`);
                    return;
                }
                q.options.forEach((o, i) => { o.isCorrect = (i === idx); });
                applied += 1;
            } else if (q.type === 'true_false') {
                let value = null;
                if (upper === 'T' || upper === 'TRUE' || upper === 'A') value = 'true';
                if (upper === 'F' || upper === 'FALSE' || upper === 'B') value = 'false';
                if (value === null) {
                    skipped.push(`${label}: "${token}" is not T or F`);
                    return;
                }
                q.correctAnswer = value;
                if (q.options) q.options.forEach(o => { o.isCorrect = (o.text.toLowerCase() === value); });
                applied += 1;
            } else if (q.type === 'fill_blank') {
                q.correctAnswer = token;
                applied += 1;
            } else {
                skipped.push(`${label}: ${examManager._typeLabels[q.type] || q.type} questions can't be answered from a key`);
            }
        });

        examManager.closeAnswerKeyModal();
        examManager.renderQuestions();

        if (skipped.length > 0) {
            const shown = skipped.slice(0, 8).join('\n');
            const more = skipped.length > 8 ? `\n…and ${skipped.length - 8} more.` : '';
            Utils.showAlert(
                'Answer Key Applied — with gaps',
                `${applied} answer${applied === 1 ? '' : 's'} applied.\n\nNot applied:\n${shown}${more}\n\nThe questions above still need their answers set by hand.`
            );
        } else {
            Utils.showToast(`Answer key applied to ${applied} question${applied === 1 ? '' : 's'}`, 'success');
        }
    },

    openImportModal: async (opts) => {
        const restoring = !!(opts && opts.restoring);
        const pending = restoring ? examManager._pendingImport : null;
        examManager._pendingImport = null;

        // Warn teacher if they're editing an already-saved exam (already
        // agreed to when re-opening an interrupted import)
        if (examManager.currentExamId && !restoring) {
            const examTitle = document.getElementById('exam-title')?.value || 'this exam';
            const proceed = await Utils.showConfirm(
                'Adding to Existing Exam',
                `You are in edit mode for "${examTitle}".\n\nImported questions will be added to this exam. Do you want to continue?`
            );
            if (!proceed) return;
        }
        document.getElementById('import-modal').style.display = 'block';
        document.body.classList.add('import-modal-open');
        // Reset both editor and fallback textarea to a clean state
        const mountEl = document.getElementById('import-canvas-mount');
        const ta = document.getElementById('import-textarea');
        if (mountEl) { mountEl.style.display = ''; mountEl.innerHTML = ''; }
        if (ta) { ta.style.display = 'none'; ta.value = ''; }
        const pointsInput = document.getElementById('import-points');
        if (pending && pending.points && pointsInput) pointsInput.value = pending.points;

        // Restored text may have been saved from either the editor (a doc) or
        // the plain fallback (a string); convert to whichever is live now.
        const docToText = (node) => {
            if (!node) return '';
            if (node.type === 'text') return node.text || '';
            const inner = (node.content || []).map(docToText).join('');
            return node.type === 'paragraph' ? inner + '\n' : inner;
        };
        const textToDoc = (text) => ({
            type: 'doc',
            content: String(text).split(/\r?\n/).map((line) => (line
                ? { type: 'paragraph', content: [{ type: 'text', text: line }] }
                : { type: 'paragraph' }))
        });

        // Retry until TiptapEditor is ready — CDN module may still be loading on first open.
        // If all retries fail, reveal the textarea as a fallback.
        function tryInitEditor(attemptsLeft) {
            if (mountEl && window.TiptapEditor) {
                examManager.importCanvasInstance = window.TiptapEditor.create(mountEl, 'bulk-import');
                if (pending && (pending.doc || pending.text)) {
                    examManager.importCanvasInstance.loadJSON(pending.doc || textToDoc(pending.text));
                }
            } else if (attemptsLeft > 0) {
                setTimeout(() => tryInitEditor(attemptsLeft - 1), 300);
            } else {
                // Tiptap failed to load — show plain textarea fallback
                if (mountEl) mountEl.style.display = 'none';
                if (ta) {
                    if (pending) ta.value = pending.text || docToText(pending.doc).replace(/\n$/, '');
                    ta.style.display = 'block';
                    ta.focus();
                }
            }
        }
        setTimeout(() => tryInitEditor(10), 100); // retries every 300ms, up to ~3s
    },

    closeImportModal: () => {
        document.getElementById('import-modal').style.display = 'none';
        document.body.classList.remove('import-modal-open');
        if (examManager.importCanvasInstance) {
            window.TiptapEditor.destroyInstance('bulk-import');
            examManager.importCanvasInstance = null;
        }
        const mountEl = document.getElementById('import-canvas-mount');
        if (mountEl) { mountEl.innerHTML = ''; mountEl.style.display = ''; }
        const ta = document.getElementById('import-textarea');
        if (ta) { ta.value = ''; ta.style.display = 'none'; }
        const importPointsInput = document.getElementById('import-points');
        if (importPointsInput) importPointsInput.value = '0.5';
        examManager.scheduleAutosave();   // drop the unimported text from the draft
    },

    // ========== INSTRUCTION MANAGEMENT ==========
    // Instructions are stored as q.topInstruction on the question object itself,
    // so they travel with the questions array through PocketBase without needing
    // a separate DB field.

    // Helper: returns sorted questions array (objective first, then theory)
    _getSortedQuestions: () => {
        const obj = examManager.questions.filter(q => q.type !== 'theory');
        const th = examManager.questions.filter(q => q.type === 'theory');
        return [...obj, ...th];
    },

    addInstruction: async () => {
        const textEl = document.getElementById('instruction-text-input');
        const fromEl = document.getElementById('instruction-from-input');
        const toEl   = document.getElementById('instruction-to-input');
        const text   = textEl?.value.trim();
        const fromQ  = parseInt(fromEl?.value, 10);
        const toRaw  = toEl?.value.trim();
        const toQ    = toRaw ? parseInt(toRaw, 10) : fromQ;

        const sortedQs = examManager._getSortedQuestions();
        const totalQ   = sortedQs.length;

        if (!text) {
            await Utils.showAlert('Missing Text', 'Please enter an instruction text.');
            return;
        }
        if (!fromQ || fromQ < 1 || fromQ > totalQ) {
            await Utils.showAlert('Invalid Question #', `"From" must be between 1 and ${totalQ || '?'}.`);
            return;
        }
        if (toQ < fromQ || toQ > totalQ) {
            await Utils.showAlert('Invalid Range', `"To" must be between ${fromQ} and ${totalQ}.`);
            return;
        }

        // Apply instruction to each question in the range
        for (let n = fromQ; n <= toQ; n++) {
            sortedQs[n - 1].topInstruction = text;
        }

        if (textEl) textEl.value = '';
        if (fromEl) fromEl.value = '';
        if (toEl)   toEl.value   = '';
        examManager.renderInstructionsList();
        examManager.renderQuestions();
    },

    removeInstruction: (qId) => {
        const q = examManager.questions.find(q => q.id === qId);
        if (q) delete q.topInstruction;
        examManager.renderInstructionsList();
        examManager.renderQuestions();
    },

    renderInstructionsList: () => {
        const container = document.getElementById('instructions-list');
        if (!container) return;
        const sortedQs = examManager._getSortedQuestions();
        const withInstr = sortedQs.map((q, i) => ({ q, n: i + 1 })).filter(({ q }) => q.topInstruction);
        if (withInstr.length === 0) { container.innerHTML = ''; return; }
        container.innerHTML = withInstr.map(({ q, n }) => `
            <div style="display:flex;align-items:center;gap:8px;padding:6px 10px;background:var(--card-bg);border-radius:6px;font-size:0.85rem;border:1px solid var(--border-color);">
                <span style="font-weight:600;white-space:nowrap;color:var(--primary-color);">Q${n}:</span>
                <span style="flex:1;font-style:italic;">${escHtml(q.topInstruction)}</span>
                <button type="button" class="btn" style="padding:2px 10px;font-size:0.78rem;flex-shrink:0;"
                    onclick="examManager.removeInstruction('${q.id}')">Remove</button>
            </div>
        `).join('');
    },

    // ========== BULK IMPORT ==========

    /**
     * "Confirm marks" step of Bulk Import. Shows how many questions are about
     * to be imported and the marks each will get, with a box to change them
     * (one for objective, one for theory when there is any).
     * Resolves { objective, theory } or null if cancelled.
     */
    _confirmImportMarks: ({ objectiveCount, theoryCount, objectiveMarks, theoryMarks }) => new Promise((resolve) => {
        const fmt = (n) => String(Math.round(n * 100) / 100);
        const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
        const total = objectiveCount + theoryCount;
        const row = (key, label, count, value) => `
            <label class="im-row" for="im-${key}">
                <span class="im-row-text">
                    <span class="im-row-label">${label}</span>
                    <span class="im-row-sub">${plural(count, 'question')}</span>
                </span>
                <span class="im-row-input">
                    <input type="number" id="im-${key}" inputmode="decimal" min="0.5" max="100" step="0.5" value="${fmt(value)}">
                    <span class="im-unit">marks each</span>
                </span>
            </label>`;

        const overlay = document.createElement('div');
        overlay.className = 'im-overlay';
        overlay.innerHTML = `
            <div class="im-card" role="dialog" aria-modal="true" aria-labelledby="im-title">
                <h3 id="im-title">Confirm marks</h3>
                <p class="im-lead">You're importing ${plural(total, 'question')}. Each one gets the marks below — change them now so you don't publish with the wrong marks.</p>
                ${objectiveCount ? row('objective', 'Objective questions', objectiveCount, objectiveMarks) : ''}
                ${theoryCount ? row('theory', 'Theory questions', theoryCount, theoryMarks) : ''}
                <p class="im-error" role="alert" hidden></p>
                <div class="im-actions">
                    <button type="button" class="btn btn-outline btn-pill" data-im="cancel">Cancel</button>
                    <button type="button" class="btn btn-primary btn-pill" data-im="ok">Import ${plural(total, 'question')}</button>
                </div>
            </div>`;
        document.body.appendChild(overlay);

        const inputs = Array.from(overlay.querySelectorAll('input'));
        const error = overlay.querySelector('.im-error');
        const finish = (value) => {
            document.removeEventListener('keydown', onKey, true);
            overlay.classList.add('im-closing');
            setTimeout(() => overlay.remove(), 200);
            resolve(value);
        };
        const read = (key, fallback) => {
            const el = overlay.querySelector(`#im-${key}`);
            if (!el) return { ok: true, value: fallback };
            const v = parseFloat(el.value);
            return (isFinite(v) && v > 0 && v <= 100) ? { ok: true, value: v } : { ok: false, el };
        };
        const submit = () => {
            const o = read('objective', objectiveMarks);
            const t = read('theory', theoryMarks);
            const bad = [o, t].find(x => !x.ok);
            if (bad) {
                error.textContent = 'Enter marks between 0.5 and 100 for each question type.';
                error.hidden = false;
                bad.el.focus();
                bad.el.select();
                return;
            }
            finish({ objective: o.value, theory: t.value });
        };
        const onKey = (e) => {
            if (e.key === 'Escape') { e.preventDefault(); finish(null); }
            else if (e.key === 'Enter' && e.target.tagName === 'INPUT') { e.preventDefault(); submit(); }
        };
        document.addEventListener('keydown', onKey, true);
        overlay.querySelector('[data-im="cancel"]').addEventListener('click', () => finish(null));
        overlay.querySelector('[data-im="ok"]').addEventListener('click', submit);
        overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) finish(null); });
        inputs.forEach(i => i.addEventListener('input', () => { error.hidden = true; }));
        setTimeout(() => { if (inputs[0]) { inputs[0].focus(); inputs[0].select(); } }, 60);
    }),

    processBulkImport: async () => {
        // Get text from Tiptap editor if available, otherwise fallback textarea
        let text = '';
        const wp = examManager.importCanvasInstance;
        if (wp && !wp.isEmpty()) {
            text = wp.getPlainText();
        } else {
            const ta = document.getElementById('import-textarea');
            if (ta && ta.style.display !== 'none') text = ta.value;
        }
        if (!text || !text.trim()) {
            await Utils.showAlert('Empty Editor', 'Please type or paste your questions into the editor above.');
            return;
        }

        // Get points value from import modal (default to 0.5). If the teacher
        // typed a custom value, the imported questions are manually priced;
        // otherwise the smart default rule reprices them after import.
        const importPointsInput = document.getElementById('import-points');
        const importPoints = importPointsInput ? parseFloat(importPointsInput.value) || 0.5 : 0.5;
        const importManuallyPriced = !!(importPointsInput && importPointsInput.value !== importPointsInput.defaultValue);

        // ===== BulkImportParser-based parsing =====
        if (!window.BulkImportParser) {
            await Utils.showAlert('Parser Error', 'Bulk import parser not loaded. Please refresh the page.');
            return;
        }

        const parsed = window.BulkImportParser.parse(text);
        let addedCount = 0;

        // Confirm the marks before anything is added. Teachers often import
        // and forget to set marks, then publish with the defaults — so show
        // what each question will REALLY get (the smart rule re-prices
        // objective questions unless the Points box was changed) and let the
        // teacher change it here.
        const newObjective = parsed.filter(q => q.type === 'objective' && q.options && q.options.length > 0).length;
        const newTheory = parsed.filter(q => q.type === 'theory' && q.text.trim()).length;
        if (newObjective + newTheory === 0) {
            await Utils.showAlert('Import Error', 'Could not detect any valid questions.\n\nSupported formats:\n\nObjective (with options):\n1. Question text\n   (a) Option 1\n   (b) Option 2\n\n   or inline: 1. Question (a) opt1 (b) opt2\n\nTheory (no options):\n1. Question text\n   a. Sub-question\n   b. Sub-question\n      i. Detail\n      ii. Detail');
            return;
        }
        const ruleObjective = examManager._defaultPointsForCount(examManager._objectiveQuestions().length + newObjective);
        const shownObjective = importManuallyPriced ? importPoints : ruleObjective;
        const marks = await examManager._confirmImportMarks({
            objectiveCount: newObjective,
            theoryCount: newTheory,
            objectiveMarks: shownObjective,
            theoryMarks: importPoints
        });
        if (!marks) return; // cancelled — the editor keeps its text

        // A value the teacher set (here or in the Points box) is fixed; the
        // untouched rule value keeps adjusting as questions are added.
        const objectiveFixed = importManuallyPriced || marks.objective !== ruleObjective;
        const objectivePoints = marks.objective;
        const theoryPoints = marks.theory;

        parsed.forEach(q => {
            if (q.type === 'objective' && q.options && q.options.length > 0) {
                // Convert parser options (no id/isCorrect) to app format
                const appOptions = q.options.map(opt => ({
                    id: Utils.generateId(),
                    text: opt.text,
                    isCorrect: false
                }));
                examManager.questions.push({
                    id: Utils.generateId(),
                    type: 'mcq',
                    text: q.text,
                    canvasJSON: null,
                    canvasImage: null,
                    options: appOptions,
                    points: objectivePoints,
                    _manualPoints: objectiveFixed || undefined
                });
                addedCount++;
            } else if (q.type === 'theory' && q.text.trim()) {
                examManager.questions.push({
                    id: Utils.generateId(),
                    type: 'theory',
                    text: q.text,
                    canvasJSON: null,
                    canvasImage: null,
                    points: theoryPoints,
                    _manualPoints: true
                });
                addedCount++;
            }
        });

        if (addedCount > 0) {
            examManager.applyDefaultPoints();
            examManager.renderQuestions();
            examManager.closeImportModal();
            const marksNote = [
                newObjective ? `objective questions: ${objectivePoints} marks each` : '',
                newTheory ? `theory questions: ${theoryPoints} marks each` : ''
            ].filter(Boolean).join('\n');
            await Utils.showAlert('Imported', `Successfully imported ${addedCount} questions.\n\n${marksNote}`);
        } else {
            await Utils.showAlert('Import Error', 'Could not detect any valid questions.\n\nSupported formats:\n\nObjective (with options):\n1. Question text\n   (a) Option 1\n   (b) Option 2\n\n   or inline: 1. Question (a) opt1 (b) opt2\n\nTheory (no options):\n1. Question text\n   a. Sub-question\n   b. Sub-question\n      i. Detail\n      ii. Detail');
        }
    },

    renderQuestions: () => {
        const container = document.getElementById('questions-container');
        const noQuestionsMsg = document.getElementById('no-questions-msg');
        const instructionPanel = document.getElementById('instruction-panel');

        // The theory-instructions block lives INSIDE this container (placed
        // above the theory section) but is a live form field — saveExam reads
        // it by id. Park it back in its home before every innerHTML wipe, or
        // the wipe destroys it and the teacher's text with it.
        const tiGroup = document.getElementById('theory-instructions-group');
        const tiHome = document.getElementById('theory-instructions-home');
        if (tiGroup && tiHome && tiGroup.parentElement !== tiHome) {
            tiHome.appendChild(tiGroup);
        }

        if (examManager.questions.length === 0) {
            if (noQuestionsMsg) noQuestionsMsg.style.display = 'block';
            if (instructionPanel) instructionPanel.style.display = 'none';
            if (tiGroup) tiGroup.style.display = 'none';
            container.innerHTML = '';
            return;
        }

        if (noQuestionsMsg) noQuestionsMsg.style.display = 'none';
        if (instructionPanel) instructionPanel.style.display = 'block';

        // Separate objective and theory questions
        const objectiveQuestions = examManager.questions.filter(q => q.type !== 'theory');
        const theoryQuestions = examManager.questions.filter(q => q.type === 'theory');
        const sortedQuestions = [...objectiveQuestions, ...theoryQuestions];

        // Theory instructions only exist when there's a theory section.
        if (tiGroup) tiGroup.style.display = theoryQuestions.length > 0 ? '' : 'none';

        container.innerHTML = '';

        // Section headers
        if (objectiveQuestions.length > 0 && theoryQuestions.length > 0) {
            const objHeader = document.createElement('div');
            objHeader.className = 'question-section-divider';
            objHeader.innerHTML = '<h3>Section A: Objective Questions</h3>';
            container.appendChild(objHeader);
        }

        sortedQuestions.forEach((q, index) => {
            // Theory section header — the theory instructions field sits just
            // above it, at the seam between the objective and theory areas.
            if (index === objectiveQuestions.length && theoryQuestions.length > 0) {
                if (tiGroup) container.appendChild(tiGroup);
                const thHeader = document.createElement('div');
                thHeader.className = 'question-section-divider theory';
                thHeader.innerHTML = '<h3>Section B: Theory Questions</h3>';
                container.appendChild(thHeader);
            }

            // Instruction banner
            if (q.topInstruction) {
                const bannerEl = document.createElement('div');
                bannerEl.className = 'question-instruction-banner';
                bannerEl.innerHTML = `<span style="flex:1;">${escHtml(q.topInstruction)}</span>`;
                container.appendChild(bannerEl);
            }

            // Display number
            let displayNumber = q.type === 'theory'
                ? (index - objectiveQuestions.length) + 1
                : index + 1;

            // Get question preview text
            let previewText = q.text || '';
            if (previewText === '[Canvas Content]' && q.canvasJSON) {
                // Try to extract text from Tiptap JSON
                try {
                    const extractText = (node) => {
                        if (!node) return '';
                        if (node.text) return node.text;
                        if (node.content) return node.content.map(extractText).join(' ');
                        return '';
                    };
                    previewText = extractText(q.canvasJSON).trim() || '[Rich Content]';
                } catch (e) {
                    previewText = '[Rich Content]';
                }
            }
            if (!previewText) previewText = '(No content yet)';

            // For theory questions with sub-questions, preserve line structure
            // so each sub-question appears on its own indented line
            let previewHtml = '';
            if (q.type === 'theory' && previewText.includes('\n')) {
                previewHtml = previewText.split('\n').map(line => {
                    const escaped = escHtml(line);
                    // Indent sub-questions (a. b. etc.) and sub-sub-questions (i. ii. etc.)
                    if (/^\s{2,}/.test(line)) {
                        return `<span style="display:block; padding-left:32px; color:var(--light-text, #9AA0AC);">${escaped.trim()}</span>`;
                    } else if (/^[a-zA-Z]{1,4}\.\s/.test(line.trim())) {
                        return `<span style="display:block; padding-left:16px;">${escaped.trim()}</span>`;
                    }
                    return `<span style="display:block;">${escaped}</span>`;
                }).join('');
            } else {
                if (previewText.length > 80) previewText = previewText.substring(0, 80) + '...';
                previewHtml = escHtml(previewText);
            }

            // Type label
            const typeLabel = examManager._typeLabels[q.type] || q.type;

            // Options info
            let optionsInfo = '';
            if (q.type === 'mcq' || q.type === 'image_mcq') {
                const count = q.options ? q.options.length : 0;
                const hasCorrect = q.options ? q.options.some(o => o.isCorrect) : false;
                optionsInfo = `${count} options${hasCorrect ? '' : ' (no correct answer)'}`;
            } else if (q.type === 'true_false') {
                optionsInfo = 'True/False';
            } else if (q.type === 'fill_blank') {
                optionsInfo = q.correctAnswer ? 'Answer set' : 'No answer set';
            } else if (q.type === 'match') {
                optionsInfo = `${(q.pairs || []).length} pairs`;
            } else if (q.type === 'image_multi') {
                optionsInfo = `${(q.subQuestions || []).length} sub-questions`;
            } else if (q.type === 'theory') {
                optionsInfo = 'Manual grading';
            }

            // Attached media count
            const mediaCount = examManager.getMediaForQuestion(q.id).length;
            const mediaInfo = mediaCount > 0 ? ` | ${mediaCount} media` : '';

            // Build options detail HTML based on question type
            let optionsDetailHtml = '';
            const checkSvg = '<svg class="q-option-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" width="14" height="14"><polyline points="20 6 9 17 4 12"/></svg>';
            if (q.type === 'mcq' || q.type === 'image_mcq') {
                const opts = (q.options || []).map((o, i) => {
                    const letter = String.fromCharCode(65 + i);
                    const correctClass = o.isCorrect ? ' q-option-correct' : '';
                    return `<div class="q-option-item q-option-clickable${correctClass}" onclick="event.stopPropagation(); examManager.setCorrectOption('${q.id}', ${i})" title="Click to mark as correct answer"><span class="q-option-letter">${letter}</span><span>${escHtml(o.text || '(empty)')}</span>${o.isCorrect ? checkSvg : ''}</div>`;
                }).join('');
                optionsDetailHtml = opts || '<div class="q-option-empty">No options added</div>';
            } else if (q.type === 'true_false') {
                const trueCorrect = q.correctAnswer === 'true' || q.correctAnswer === true;
                const falseCorrect = q.correctAnswer === 'false' || q.correctAnswer === false;
                optionsDetailHtml = `
                    <div class="q-option-item q-option-clickable${trueCorrect ? ' q-option-correct' : ''}" onclick="event.stopPropagation(); examManager.setCorrectTF('${q.id}', 'true')" title="Click to mark as correct"><span class="q-option-letter">T</span><span>True</span>${trueCorrect ? checkSvg : ''}</div>
                    <div class="q-option-item q-option-clickable${falseCorrect ? ' q-option-correct' : ''}" onclick="event.stopPropagation(); examManager.setCorrectTF('${q.id}', 'false')" title="Click to mark as correct"><span class="q-option-letter">F</span><span>False</span>${falseCorrect ? checkSvg : ''}</div>`;
            } else if (q.type === 'fill_blank') {
                optionsDetailHtml = q.correctAnswer
                    ? `<div class="q-option-item q-option-correct"><span class="q-option-letter">A</span><span>${escHtml(q.correctAnswer)}</span>${checkSvg}</div>`
                    : '<div class="q-option-empty">No answer set</div>';
            } else if (q.type === 'match') {
                const pairs = (q.pairs || []).map((p, i) => `<div class="q-option-item"><span class="q-option-letter">${i + 1}</span><span>${escHtml(p.left || '')} → ${escHtml(p.right || '')}</span></div>`).join('');
                optionsDetailHtml = pairs || '<div class="q-option-empty">No pairs added</div>';
            } else if (q.type === 'image_multi') {
                optionsDetailHtml = `<div class="q-option-item"><span class="q-option-letter">#</span><span>${(q.subQuestions || []).length} sub-questions</span></div>`;
            } else if (q.type === 'theory') {
                optionsDetailHtml = '<div class="q-option-empty">Theory — manual grading</div>';
            }

            // Build summary card
            const card = document.createElement('div');
            card.className = 'question-summary-card';
            card.dataset.id = q.id;
            card.innerHTML = `
                <div class="q-card-header" onclick="this.parentElement.classList.toggle('q-collapsed')">
                    <div class="question-summary-text">
                        <div class="q-head-row">
                            <div class="q-head-ident">
                                <div class="question-number-badge">${displayNumber}</div>
                                <span class="question-type-pill">${escHtml(typeLabel)}</span>
                            </div>
                            <div class="question-summary-actions" onclick="event.stopPropagation();" style="gap: 12px;">
                                <button type="button" class="q-action-btn q-action-edit" title="Edit" onclick="examManager.openAddQuestionModal('${q.id}')">
                                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" width="16" height="16"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
                                </button>
                                <button type="button" class="q-action-btn q-action-delete" title="Remove" onclick="examManager.removeQuestion('${q.id}')">
                                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" width="16" height="16"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>
                                </button>
                            </div>
                        </div>
                        <span class="q-preview">${previewHtml}</span>
                        <span class="q-meta">
                            <span class="points-badge">${q.points} pts</span>
                            <span>${escHtml(optionsInfo)}${mediaInfo}</span>
                        </span>
                    </div>
                    <svg class="q-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" width="18" height="18"><polyline points="6 9 12 15 18 9"/></svg>
                </div>
                <div class="q-card-options">
                    ${optionsDetailHtml}
                </div>
            `;
            container.appendChild(card);
        });
    },

    saveExam: async (e) => {
        e.preventDefault();

        // Prevent duplicate submissions
        if (examManager._isPublishing) {
            console.log('Already publishing, ignoring duplicate click');
            return;
        }

        // Validation
        if (examManager.questions.length === 0) {
            await Utils.showAlert('Missing Questions', 'Please add at least one question.');
            return;
        }

        const title = document.getElementById('exam-title').value;
        const schoolLevel = document.getElementById('exam-school-level').value;
        const subject = document.getElementById('exam-subject').value;
        const targetClass = document.getElementById('exam-target-class').value;
        const duration = parseInt(document.getElementById('exam-duration').value);
        const passScore = parseInt(document.getElementById('exam-pass-score').value);
        const instructions = document.getElementById('exam-instructions').value;

        // New fields
        const scheduledDateInput = document.getElementById('exam-scheduled-date');
        const scheduledDate = scheduledDateInput && scheduledDateInput.value
            ? new Date(scheduledDateInput.value).toISOString()
            : null;

        const scrambleYesRadio = document.getElementById('exam-scramble-yes');
        const scrambleQuestions = scrambleYesRadio ? scrambleYesRadio.checked : false;

        // Light proctoring. Falls back to 'off' if the control is missing, so an
        // exam can never end up proctored by accident.
        const proctoringRadio = document.querySelector('input[name="exam-proctoring"]:checked');
        const proctoring = proctoringRadio ? proctoringRadio.value : 'off';

        // Theory section instructions
        const theoryInstructionsInput = document.getElementById('exam-theory-instructions');
        const theoryInstructions = theoryInstructionsInput ? theoryInstructionsInput.value : '';

        // Editor data is now harvested when saving from the Add/Edit Question modal
        // No active inline Tiptap editors to harvest here

        // Validate Questions
        let valid = true;
        for (let i = 0; i < examManager.questions.length; i++) {
            const q = examManager.questions[i];
            const questionText = typeof q.text === 'string' ? q.text : '';
            if (!q.canvasJSON && !q.canvasImage && !questionText.trim()) {
                await Utils.showAlert('Validation Error', `Question ${i + 1} is missing content. Please add text or shapes to the editor.`);
                valid = false;
                break;
            }
            if (q.type === 'mcq' || q.type === 'image_mcq') {
                // Image MCQ must have an image attached
                if (q.type === 'image_mcq') {
                    const hasImage = examManager.getPrimaryQuestionImage(q);
                    if (!hasImage) {
                        await Utils.showAlert('Validation Error', `Question ${i + 1} (Image MCQ) needs an image. Use "+ Add Media" to attach one.`);
                        valid = false;
                        break;
                    }
                }
                if (q.options.some(o => typeof o.text !== 'string' || !o.text.trim())) {
                    await Utils.showAlert('Validation Error', `Question ${i + 1} has empty options.`);
                    valid = false;
                    break;
                }
                if (!q.options.some(o => o.isCorrect)) {
                    await Utils.showAlert('Validation Error', `Question ${i + 1} has no correct answer selected.`);
                    valid = false;
                    break;
                }
            } else if (q.type === 'fill_blank') {
                if (!q.correctAnswer || !q.correctAnswer.trim()) {
                    await Utils.showAlert('Validation Error', `Question ${i + 1} is missing a correct answer.`);
                    valid = false;
                    break;
                }
            } else if (q.type === 'match') {
                if (!q.pairs || q.pairs.length < 2) {
                    await Utils.showAlert('Validation Error', `Question ${i + 1} needs at least 2 pairs.`);
                    valid = false;
                    break;
                }
                if (q.pairs.some(p => typeof p.left !== 'string' || typeof p.right !== 'string' || !p.left.trim() || !p.right.trim())) {
                    await Utils.showAlert('Validation Error', `Question ${i + 1} has empty matching items.`);
                    valid = false;
                    break;
                }
            } else if (q.type === 'theory') {
                // Theory questions only need text, no validation for options/answers
                // They will be manually graded
            } else if (q.type === 'image_multi') {
                // Picture Comprehension validation — check both q.image and attached media
                const hasImage = examManager.getPrimaryQuestionImage(q);
                if (!hasImage) {
                    await Utils.showAlert('Validation Error', `Question ${i + 1} (Picture Comprehension) needs an image. Use "+ Add Media" to attach one.`);
                    valid = false;
                    break;
                }
                if (!q.subQuestions || q.subQuestions.length === 0) {
                    await Utils.showAlert('Validation Error', `Question ${i + 1} (Picture Comprehension) needs at least one sub-question.`);
                    valid = false;
                    break;
                }
                // Check that all sub-questions have correct answers selected
                const missingAnswers = q.subQuestions.filter(sq => !sq.correctAnswer);
                if (missingAnswers.length > 0) {
                    const qNumbers = missingAnswers.map(sq => sq.number).join(', ');
                    await Utils.showAlert('Validation Error', `Question ${i + 1} (Picture Comprehension) is missing correct answers for sub-question(s): ${qNumbers}`);
                    valid = false;
                    break;
                }
            }
        }

        if (!valid) return;

        // Confirm manually priced questions before publishing: if the teacher
        // typed custom points that differ from the automatic rule default,
        // make sure that was intentional
        const objectiveQs = examManager._objectiveQuestions();
        const ruleDefault = examManager._defaultPointsForCount(objectiveQs.length);
        const manuallyPriced = objectiveQs.filter(q =>
            q._manualPoints === true && parseFloat(q.points) !== ruleDefault
        );
        if (manuallyPriced.length > 0) {
            const keep = await Utils.showConfirm(
                'Confirm custom points',
                `You manually set the points on ${manuallyPriced.length} question${manuallyPriced.length === 1 ? '' : 's'}.\n\nThe automatic default for ${objectiveQs.length} objective question${objectiveQs.length === 1 ? '' : 's'} is ${ruleDefault} point${ruleDefault === 1 ? '' : 's'} each.\n\nKeep your custom points?`
            );
            if (!keep) return;
        }

        // JSS sanity check: junior objective papers are standardly 30 questions
        // at 1 point each (total 30). Deviations are usually a slip — a wrong
        // per-question point value, or extra questions pasted in — so ask for
        // an explicit confirmation rather than publishing a mis-totalled exam.
        const jssKey = String(targetClass || '').replace(/\s+/g, '').toUpperCase();
        if (jssKey === 'JSS1' || jssKey === 'JSS2' || jssKey === 'JSS3') {
            const objTotal = objectiveQs.reduce((sum, q) => sum + (parseFloat(q.points) || 0), 0);
            const offPoint = objectiveQs.filter(q => parseFloat(q.points) !== 1);
            const warnings = [];
            if (objectiveQs.length > 30) {
                warnings.push(`This exam has ${objectiveQs.length} objective questions — more than the standard 30 for ${jssKey}.`);
            }
            if (objectiveQs.length === 30 && offPoint.length > 0) {
                warnings.push(`${offPoint.length} question${offPoint.length === 1 ? ' is' : 's are'} not worth exactly 1 point, so the objective total is ${objTotal} instead of the standard 30.`);
            }
            if (warnings.length > 0) {
                const proceed = await Utils.showConfirm(
                    'Check exam total',
                    `${warnings.join('\n\n')}\n\nObjective total: ${objTotal} point${objTotal === 1 ? '' : 's'} across ${objectiveQs.length} questions.\n\nPublish anyway?`
                );
                if (!proceed) return;
            }
        }

        // Set publishing state AFTER validation passes
        examManager._isPublishing = true;

        // Park everything on the device before touching the network, so a
        // failure from here on can never cost the teacher their work.
        await examManager.autosaveNow();

        // A sign-in token that has quietly run out is the usual reason a
        // publish fails ("log out and log in again" fixes it). Renew it now,
        // or, if it has truly expired, say so before trying.
        if (typeof dataService.ensureFreshSession === 'function') {
            const session = await dataService.ensureFreshSession({ force: true });
            if (session === 'expired') {
                examManager._isPublishing = false;
                examManager._publishFailed = true;
                await examManager.autosaveNow();
                const signIn = await Utils.showConfirm(
                    'Please sign in again',
                    'For your security, your sign-in has expired, so the exam could not be published yet.\n\n'
                        + 'Nothing is lost: everything you have entered is saved on this device. '
                        + 'Sign in again, open Create Exam, and press Publish.\n\nSign in now?'
                );
                if (signIn) {
                    window.onbeforeunload = null;
                    if (window.auth?.logout) await window.auth.logout();
                    else { await dataService.logout(); window.location.replace('../index.html'); }
                }
                return;
            }
        }

        // Disable submit button and show loading state
        const submitBtn = document.getElementById('publish-exam-btn') || document.querySelector('.create-exam-card-footer .btn-primary') || document.querySelector('button[type="submit"]');
        // Spinner on the button, and a full-screen loader once saving starts
        // (after any "students in progress" confirm, which needs the screen).
        const stopBtnLoader = Utils.startButtonLoader(submitBtn, 'Publishing…');
        let pageLoader = null;
        const qCount = examManager.questions.length;
        const startPageLoader = () => {
            if (!pageLoader && Utils.showPageLoader) {
                pageLoader = Utils.showPageLoader('Publishing your exam', `Saving ${qCount} question${qCount === 1 ? '' : 's'}…`);
            }
        };

        // Process uploaded media - embed media data into questions for persistence
        const questionsWithMedia = examManager.questions.map(q => {
            const questionCopy = { ...q };
            const attachedMedia = examManager.getMediaForQuestion(q.id);
            if (attachedMedia.length > 0) {
                // Embed the actual media data into the question for storage
                questionCopy.mediaAttachments = attachedMedia.map(m => ({
                    id: m.id,
                    name: m.name,
                    dataUrl: m.dataUrl
                }));
                // Avoid duplicating the same image payload in both mediaAttachments and q.image.
                if (questionCopy.type === 'image_mcq' || questionCopy.type === 'image_multi') {
                    delete questionCopy.image;
                }
            }
            return questionCopy;
        });

        const user = dataService.getCurrentUser();
        const examData = {
            id: examManager.currentExamId || undefined, // undefined lets createExam gen new ID
            title,
            schoolLevel,
            subject,
            targetClass,
            duration,
            passScore,
            instructions,
            theoryInstructions,
            questions: questionsWithMedia,
            createdBy: user.id,
            updatedAt: new Date().toISOString(),
            status: 'active',
            scheduledDate,
            scrambleQuestions,
            proctoring
        };

        try {
            if (examManager.currentExamId) {
                // V2C: Warn if students have in-progress attempts
                try {
                    const inProgressResults = await dataService.getResults({ examId: examManager.currentExamId });
                    const activeAttempts = inProgressResults.filter(r => r.status === 'in-progress');
                    if (activeAttempts.length > 0) {
                        const proceed = await Utils.showConfirm(
                            'Students In Progress',
                            `<strong>${activeAttempts.length} student(s)</strong> are currently taking this exam.<br><br>Your changes will only affect students who have <strong>not yet started</strong>. Students already in progress will continue with their original version.`
                        );
                        if (!proceed) {
                            examManager._isPublishing = false;
                            stopBtnLoader();
                            return;
                        }
                    }
                } catch (e) {
                    // Don't block save if check fails
                    console.warn('Could not check in-progress attempts:', e);
                }

                startPageLoader();
                await dataService.updateExam(examManager.currentExamId, examData);
            } else {
                startPageLoader();
                const created = await dataService.createExam(examData);
                if (created && created.id) {
                    examData.id = created.id;
                }
            }
            // Auto-save questions to Question Bank if opted in
            const saveToQbRadio = document.getElementById('exam-save-to-qb-yes');
            if (saveToQbRadio && saveToQbRadio.checked && window.__moduleLoader?.isModuleEnabled('question_bank')) {
                if (pageLoader) pageLoader.update('Adding the questions to the Question Bank…');
                try {
                    // Dynamically load the QB scripts if not already present.
                    // Order matters: the similarity engine and the review modal
                    // must exist before the data service uses them.
                    if (typeof dataService.importExamQuestionsToBank !== 'function') {
                        const qbScripts = [
                            '../modules/question_bank/js/questionSimilarity.js',
                            '../modules/question_bank/js/duplicateReview.js',
                            '../modules/question_bank/js/questionBankDataService.js'
                        ];
                        for (const src of qbScripts) {
                            await new Promise((resolve, reject) => {
                                const s = document.createElement('script');
                                s.src = src;
                                s.onload = resolve;
                                s.onerror = () => reject(new Error('Failed to load ' + src));
                                document.body.appendChild(s);
                            });
                        }
                    }
                    if (typeof dataService.importExamQuestionsToBank === 'function') {
                        if (!examData.id) {
                            console.warn('[QB] Skipping auto-import to question bank — exam ID is not available');
                        } else {
                            const qbMeta = { examId: examData.id, subject, schoolLevel, targetClass, title, term: title };

                            // Ask before adding anything that looks like it is
                            // already in the bank. The exam itself is saved by
                            // now, so cancelling here only skips the import.
                            let decisions = {};
                            if (typeof dataService.analyzeExamQuestionsForBank === 'function' && window.DuplicateReview) {
                                const analysis = await dataService.analyzeExamQuestionsForBank(qbMeta, questionsWithMedia);
                                if (analysis.conflicts.length > 0) {
                                    // The review needs the teacher — step the loader aside.
                                    if (pageLoader) pageLoader.hide();
                                    decisions = await window.DuplicateReview.open(analysis.conflicts, {
                                        title: 'Possible duplicates found',
                                        subtitle: `${analysis.conflicts.length} of ${analysis.total} question`
                                            + `${analysis.total === 1 ? '' : 's'} already look like questions in the `
                                            + `Question Bank for this subject and term. Your exam is saved either way.`,
                                        cleanCount: analysis.clean.length
                                    });
                                }
                            }

                            if (pageLoader) pageLoader.show().update('Adding the questions to the Question Bank…');
                            if (decisions === null) {
                                console.log('[QB] Auto-import cancelled by user; exam still saved');
                            } else {
                                const result = await dataService.importExamQuestionsToBank(
                                    qbMeta, questionsWithMedia, { decisions }
                                );
                                console.log(`[QB] Imported ${result.imported}, replaced ${result.replaced}, skipped ${result.skipped}`);
                            }
                        }
                    }
                } catch (qbErr) {
                    // Don't block the exam save flow if QB import fails
                    console.warn('[QB] Auto-import to question bank failed:', qbErr);
                }
            }

            window.onbeforeunload = null; // Disable warning
            // Published: the interrupted-exam copy has done its job.
            await examManager.discardAutosave();
            if (pageLoader) {
                pageLoader.success('Published — opening your dashboard…');
                await new Promise(res => setTimeout(res, 600)); // let the tick register
            }
            window.location.href = 'teacher-dashboard.html';
        } catch (err) {
            // Re-enable button on error
            examManager._isPublishing = false;
            if (pageLoader) pageLoader.remove();
            stopBtnLoader();
            // Remember that only the publish is left, so a restore after a
            // refresh or re-login says exactly that.
            examManager._publishFailed = true;
            await examManager.autosaveNow();
            const savedNote = '\n\nNothing is lost: everything you entered is saved on this device for 24 hours.';
            const msg = err.message || '';
            if (msg === 'NETWORK_ERROR') {
                await Utils.showAlert('Connection Error', 'Unable to reach the server. Please check your internet connection and press Publish again.' + savedNote);
            } else if (msg === 'AUTH_ERROR') {
                await Utils.showAlert('Session Expired', 'Your sign-in has expired. Log out, log in again, then open Create Exam and press Publish.' + savedNote);
            } else if (msg === 'SIZE_ERROR') {
                await Utils.showAlert('Exam Too Large', 'This exam contains too much data (possibly large images). Try reducing image sizes and try again.' + savedNote);
            } else {
                // msg already contains a user-friendly message from dataService._parseExamError
                await Utils.showAlert('Save Failed', (msg || 'The exam could not be published.') + savedNote);
            }
        }
    }
};

// Initialize on DOM load
document.addEventListener('DOMContentLoaded', () => {
    // ── Interrupted-exam autosave triggers ──
    // Every question change goes through renderQuestions, so saving after it
    // covers add / edit / delete / import / answer key / instructions / media.
    const renderQuestionsInner = examManager.renderQuestions;
    examManager.renderQuestions = function () {
        const out = renderQuestionsInner.apply(this, arguments);
        examManager.scheduleAutosave();
        return out;
    };
    // Typing, selects, switches, the chain dropdowns (plain clicks on divs).
    ['input', 'change', 'click'].forEach((type) => {
        document.addEventListener(type, () => examManager.scheduleAutosave(), { capture: true, passive: true });
    });
    // A phone call, the home button or a tab switch backgrounds the page —
    // often the last moment it gets to run. Save immediately, no debounce.
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') examManager.autosaveNow();
    });
    window.addEventListener('pagehide', () => { examManager.autosaveNow(); });

    examManager.init();

    // Attach event listeners
    const addQuestionBtn = document.getElementById('add-question-btn');
    if (addQuestionBtn) {
        addQuestionBtn.addEventListener('click', () => examManager.openAddQuestionModal());
    }

    const form = document.getElementById('create-exam-form');
    if (form) {
        form.addEventListener('submit', examManager.saveExam);
    }

    // Modal type selector buttons
    const typeSelector = document.getElementById('modal-type-selector');
    if (typeSelector) {
        typeSelector.addEventListener('click', (e) => {
            const btn = e.target.closest('.type-btn');
            if (!btn) return;
            // Harvest current options before switching
            examManager._harvestModalOptions();
            examManager._modalType = btn.dataset.type;
            examManager._updateModalTypeButtons();
            examManager._renderModalOptions();
        });
    }
});
