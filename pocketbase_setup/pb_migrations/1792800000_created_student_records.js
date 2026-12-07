/// <reference path="../pb_data/types.d.ts" />

/**
 * student_records + student_term_history — the Student Records module.
 *
 * student_records is the school's file on a child: what is on the paper
 * registration form (bio, admission details, parents, medical) plus scanned
 * documents. It is NOT a login account. A record can exist for a pupil who
 * has no account (nursery, or an old file being backed up) and is linked to
 * the account (`user`) when there is one; that link is how the student file
 * finds report cards, attendance and fee payments, which all key on the
 * account id.
 *
 * student_term_history holds term summaries typed in by hand for terms
 * before the school used the app, so a progress chart can start from
 * admission. Rows from the app itself are never copied here — the student
 * file reads report_cards live, so there is one copy of every number.
 *
 * Same three birth rules as fee_payments (1792500000):
 *
 * 1. TENANCY. school_version is on every row and in every rule.
 *
 * 2. ADMINS ONLY. This is children's personal, family and medical data.
 *    Teachers and students have no access at all — not even list. The
 *    hook (pb_hooks/student_records_guard.pb.js) stamps school_version and
 *    the creator from the server, so neither can be forged, and refuses a
 *    `user` link to an account from another school.
 *
 * 3. FILES ARE `file`, PROTECTED. The passport photo and scanned forms
 *    (birth certificate, previous report cards) carry personal data, so their
 *    URLs need a short-lived file token, the same as fee receipts.
 *
 * PRECONDITION: admin `users` rows must have school_version populated (the
 * rules read @request.auth.school_version from USERS, not profiles). A blank
 * there shows an empty list rather than leaking — see the fees note.
 */

const SUPER = '@request.auth.role = "super_admin"';
const ADMIN_HERE = '(@request.auth.role = "admin" && school_version = @request.auth.school_version)';
const ADMIN_ONLY = '@request.auth.id != "" && (' + SUPER + ' || ' + ADMIN_HERE + ')';

function text(id, name, max) {
    return {
        "system": false, "id": id, "name": name, "type": "text", "required": false,
        "presentable": false, "unique": false,
        "options": { "min": null, "max": max || null, "pattern": "" }
    };
}
function date(id, name) {
    return {
        "system": false, "id": id, "name": name, "type": "date", "required": false,
        "presentable": false, "unique": false, "options": { "min": "", "max": "" }
    };
}
function select(id, name, values, required) {
    return {
        "system": false, "id": id, "name": name, "type": "select", "required": !!required,
        "presentable": false, "unique": false, "options": { "maxSelect": 1, "values": values }
    };
}
function number(id, name) {
    return {
        "system": false, "id": id, "name": name, "type": "number", "required": false,
        "presentable": false, "unique": false, "options": { "min": null, "max": null, "noDecimal": false }
    };
}
function userRel(id, name) {
    return {
        "system": false, "id": id, "name": name, "type": "relation", "required": false,
        "presentable": false, "unique": false,
        "options": { "collectionId": "_pb_users_auth_", "cascadeDelete": false, "minSelect": null, "maxSelect": 1, "displayFields": null }
    };
}

migrate((db) => {
    const dao = new Dao(db);

    const records = new Collection({
        "id": "studentrecs0001",
        "created": "2026-12-04 00:00:00.000Z",
        "updated": "2026-12-04 00:00:00.000Z",
        "name": "student_records",
        "type": "base",
        "system": false,
        "schema": [
            // Link to the login account, when there is one.
            userRel("str_user0000", "user"),

            // --- Student bio ---
            text("str_surname0", "surname", 80),
            text("str_firstnm0", "first_name", 80),
            text("str_othernm0", "other_names", 120),
            select("str_gender00", "gender", ["male", "female"]),
            date("str_dob00000", "date_of_birth"),
            {
                "system": false, "id": "str_photo000", "name": "photo", "type": "file", "required": false,
                "presentable": false, "unique": false,
                "options": {
                    "mimeTypes": ["image/jpeg", "image/png", "image/webp"],
                    "thumbs": ["160x160", "400x0"], "maxSelect": 1, "maxSize": 3145728, "protected": true
                }
            },
            text("str_nation00", "nationality", 60),
            text("str_state000", "state_of_origin", 60),
            text("str_lga00000", "lga", 80),
            text("str_religion", "religion", 40),
            text("str_address0", "home_address", 400),

            // --- Admission ---
            text("str_admno000", "admission_number", 40),
            date("str_admdate0", "date_admitted"),
            text("str_admclass", "class_admitted", 40),
            text("str_cur_cls0", "current_class", 40),
            text("str_prevsch0", "previous_school", 160),
            text("str_prevcls0", "previous_class", 40),

            // --- Parents / guardian ---
            text("str_f_name00", "father_name", 120),
            text("str_f_phone0", "father_phone", 40),
            text("str_f_email0", "father_email", 120),
            text("str_f_job000", "father_occupation", 80),
            text("str_m_name00", "mother_name", 120),
            text("str_m_phone0", "mother_phone", 40),
            text("str_m_email0", "mother_email", 120),
            text("str_m_job000", "mother_occupation", 80),
            text("str_g_name00", "guardian_name", 120),
            text("str_g_rel000", "guardian_relationship", 40),
            text("str_g_phone0", "guardian_phone", 40),
            text("str_g_addr00", "guardian_address", 400),
            select("str_feepayer", "fee_payer", ["father", "mother", "guardian", "other"]),

            // --- Medical ---
            select("str_blood000", "blood_group", ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"]),
            select("str_genotype", "genotype", ["AA", "AS", "AC", "SS", "SC", "CC"]),
            text("str_allergy0", "allergies", 500),
            text("str_medcond0", "medical_conditions", 500),
            text("str_doctor00", "doctor_contact", 200),

            // --- Documents: scanned form, birth certificate, transfer letter ---
            {
                "system": false, "id": "str_docs0000", "name": "documents", "type": "file", "required": false,
                "presentable": false, "unique": false,
                "options": {
                    "mimeTypes": ["image/jpeg", "image/png", "image/webp", "application/pdf"],
                    "thumbs": ["400x0"], "maxSelect": 10, "maxSize": 8388608, "protected": true
                }
            },

            // --- Status ---
            select("str_status00", "status", ["active", "graduated", "withdrawn", "transferred", "suspended"], true),
            date("str_stat_dt0", "status_date"),
            text("str_stat_nt0", "status_note", 300),

            // School-specific extra fields from the form (house, hostel, route…)
            {
                "system": false, "id": "str_custom00", "name": "custom_fields", "type": "json", "required": false,
                "presentable": false, "unique": false, "options": { "maxSize": 20000 }
            },
            text("str_notes000", "notes", 2000),

            userRel("str_creatby0", "created_by"),
            text("str_creatnm0", "created_by_name", 120),
            text("str_schver00", "school_version", null)
        ],
        "indexes": [
            "CREATE INDEX `idx_strec_school` ON `student_records` (`school_version`, `status`)",
            "CREATE INDEX `idx_strec_class` ON `student_records` (`school_version`, `current_class`)",
            "CREATE INDEX `idx_strec_user` ON `student_records` (`user`)",
            "CREATE INDEX `idx_strec_admno` ON `student_records` (`school_version`, `admission_number`)"
        ],
        "listRule": ADMIN_ONLY,
        "viewRule": ADMIN_ONLY,
        // Any admin may create; the hook stamps their school onto the row.
        "createRule": '@request.auth.id != "" && (' + SUPER + ' || @request.auth.role = "admin")',
        "updateRule": ADMIN_ONLY,
        "deleteRule": ADMIN_ONLY,
        "options": {}
    });
    dao.saveCollection(records);

    const history = new Collection({
        "id": "studenthist0001",
        "created": "2026-12-04 00:00:00.000Z",
        "updated": "2026-12-04 00:00:00.000Z",
        "name": "student_term_history",
        "type": "base",
        "system": false,
        "schema": [
            {
                "system": false, "id": "sth_record00", "name": "record", "type": "relation", "required": true,
                "presentable": false, "unique": false,
                "options": { "collectionId": "studentrecs0001", "cascadeDelete": true, "minSelect": null, "maxSelect": 1, "displayFields": null }
            },
            text("sth_session0", "session", 20),
            select("sth_term0000", "term", ["1st Term", "2nd Term", "3rd Term"], true),
            text("sth_class000", "class_level", 40),
            number("sth_avg00000", "average_score"),
            number("sth_total000", "total_score"),
            number("sth_pos00000", "class_position"),
            number("sth_size0000", "class_size"),
            number("sth_attend00", "attendance_rate"),
            text("sth_remarks0", "remarks", 500),
            userRel("sth_entby000", "entered_by"),
            text("sth_schver00", "school_version", null)
        ],
        "indexes": [
            "CREATE INDEX `idx_sth_record` ON `student_term_history` (`record`)",
            "CREATE UNIQUE INDEX `idx_sth_unique_term` ON `student_term_history` (`record`, `session`, `term`)"
        ],
        "listRule": ADMIN_ONLY,
        "viewRule": ADMIN_ONLY,
        "createRule": '@request.auth.id != "" && (' + SUPER + ' || @request.auth.role = "admin")',
        "updateRule": ADMIN_ONLY,
        "deleteRule": ADMIN_ONLY,
        "options": {}
    });
    return dao.saveCollection(history);
}, (db) => {
    const dao = new Dao(db);
    try { dao.deleteCollection(dao.findCollectionByNameOrId("studenthist0001")); } catch (e) { /* already gone */ }
    return dao.deleteCollection(dao.findCollectionByNameOrId("studentrecs0001"));
})
