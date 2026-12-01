/**
 * Voice Entry — teachers speak answer keys (and, later, scores) instead of
 * typing them. A feature module: no pages or nav of its own; it adds mic
 * buttons to existing screens when the school's plan includes it.
 * Engine: js/voiceInput.js. Exam answers: modules/cbt/js/examVoice.js.
 */
const voiceEntryManifest = {
    id: 'voice_entry',
    name: 'Voice Entry',
    version: '1.0.0',
    routes: [],
    nav: [],
    permissions: []
};

export default voiceEntryManifest;
