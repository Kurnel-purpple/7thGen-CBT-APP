import cbtManifest from '../../modules/cbt/manifest.js';
import attendanceManifest from '../../modules/attendance/manifest.js';
import questionBankManifest from '../../modules/question_bank/manifest.js';
import reportCardsManifest from '../../modules/report_cards/manifest.js';
import homeworkManifest from '../../modules/homework/manifest.js';
import broadsheetManifest from '../../modules/broadsheet/manifest.js';
import admissionsManifest from '../../modules/admissions/manifest.js';
import feesManifest from '../../modules/fees/manifest.js';
import feedManifest from '../../modules/feed/manifest.js';
import voiceEntryManifest from '../../modules/voice_entry/manifest.js';
import studentRecordsManifest from '../../modules/student_records/manifest.js';

export function getBuiltinModuleManifests() {
    return [cbtManifest, attendanceManifest, questionBankManifest, reportCardsManifest, homeworkManifest, broadsheetManifest, admissionsManifest, feesManifest, feedManifest, voiceEntryManifest, studentRecordsManifest];
}

export default {
    getBuiltinModuleManifests
};
