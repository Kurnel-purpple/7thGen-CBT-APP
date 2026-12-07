// Admins only: this is children's personal, family and medical data. The
// collection rules enforce the same thing on the server.
const studentRecordsNav = [
    {
        label: 'Student Records',
        path: '/pages/student-records.html',
        roles: ['admin'],
        permissions: ['student_records.view'],
        section: 'Administration'
    }
];

export default studentRecordsNav;
