const studentRecordsService = {
    moduleId: 'student_records',
    getStatus() {
        return {
            moduleId: 'student_records',
            ready: true,
            phase: 'live',
            note: 'Student Records runs on PocketBase (student_records, student_term_history). The school\'s file on each child: registration-form details, parents, medical, scanned documents, status. The student file reads report cards, attendance and fee payments live through the linked account, so there is one copy of every number; terms from before the school used the app are typed in by hand. Admins only.'
        };
    }
};

export default studentRecordsService;
