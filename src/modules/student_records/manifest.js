import studentRecordsRoutes from './routes.js';
import studentRecordsNav from './nav.js';
import studentRecordsPermissions from './permissions.js';
import studentRecordsService from './service.js';

const studentRecordsManifest = {
    id: 'student_records',
    name: 'Student Records',
    version: '1.0.0',
    routes: studentRecordsRoutes,
    nav: studentRecordsNav,
    permissions: studentRecordsPermissions,
    service: studentRecordsService
};

export default studentRecordsManifest;
