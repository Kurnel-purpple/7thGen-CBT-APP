/// <reference path="../pb_data/types.d.ts" />

/**
 * score_sheets + class_roster — the Record Scores page.
 *
 * score_sheets holds marks a teacher types by hand: ONE row per school, class,
 * subject, term and session, with every child's marks in `entries`. One row per
 * class list (not one per child) keeps opening and saving a sheet to a single
 * read and a single write.
 *
 *   form_type  'simple'   -> ca + exam
 *              'detailed' -> ca1 + ca2 + obj + theory
 *   max        { ca, exam, ca1, ca2, obj, theory } — what each is marked out of
 *   entries    { "<studentKey>": { ca, exam, ca1, ca2, obj, theory } }
 *   removed    { "<studentKey>": true } — does not offer the subject
 *
 * class_roster is the list of children who have no account in the app (KG 1 to
 * Grade 3). A studentKey is a users id, or a class_roster id for these. When an
 * admin links a child to a parent login (`user`), the server moves the child's
 * marks and report cards onto that account id.
 *
 * Reading: staff of the same school. Writing: nobody directly — every write goes
 * through POST /api/cbt/scores (pb_hooks/score_sheets.pb.js), which checks the
 * class code. These marks feed report cards, so they need the same care.
 */
const STAFF_HERE = '@request.auth.id != "" && (@request.auth.role = "super_admin" || ' +
    '((@request.auth.role = "admin" || @request.auth.role = "teacher") && school_version != "" && school_version = @request.auth.school_version))';

function text(id, name, max) {
    return {
        "system": false, "id": id, "name": name, "type": "text", "required": false,
        "presentable": false, "unique": false,
        "options": { "min": null, "max": max || null, "pattern": "" }
    };
}
function json(id, name, max) {
    return {
        "system": false, "id": id, "name": name, "type": "json", "required": false,
        "presentable": false, "unique": false, "options": { "maxSize": max }
    };
}

migrate((db) => {
    const dao = new Dao(db);
    dao.saveCollection(new Collection({
        "id": "scoresheets0001",
        "name": "score_sheets",
        "type": "base",
        "system": false,
        "schema": [
            text("scs_schver00", "school_version", 60),
            text("scs_class000", "class_level", 40),
            text("scs_subject0", "subject", 80),
            text("scs_term0000", "term", 20),
            text("scs_session0", "session", 20),
            text("scs_form0000", "form_type", 12),
            json("scs_max00000", "max", 2000),
            json("scs_entries0", "entries", 500000),
            json("scs_removed0", "removed", 50000),
            text("scs_by000000", "updated_by", 40),
            text("scs_bynm0000", "updated_by_name", 160)
        ],
        "indexes": [
            "CREATE UNIQUE INDEX `idx_scs_sheet` ON `score_sheets` (`school_version`, `class_level`, `term`, `session`, `subject`)"
        ],
        "listRule": STAFF_HERE,
        "viewRule": STAFF_HERE,
        "createRule": null,
        "updateRule": null,
        "deleteRule": null,
        "options": {}
    }));
    dao.saveCollection(new Collection({
        "id": "classroster0001",
        "name": "class_roster",
        "type": "base",
        "system": false,
        "schema": [
            text("clr_schver00", "school_version", 60),
            text("clr_class000", "class_level", 40),
            text("clr_name0000", "full_name", 120),
            text("clr_user0000", "user", 40),
            text("clr_by000000", "created_by", 40)
        ],
        "indexes": [
            "CREATE INDEX `idx_clr_class` ON `class_roster` (`school_version`, `class_level`)"
        ],
        "listRule": STAFF_HERE,
        "viewRule": STAFF_HERE,
        "createRule": null,
        "updateRule": null,
        "deleteRule": null,
        "options": {}
    }));
}, (db) => {
    const dao = new Dao(db);
    ["scoresheets0001", "classroster0001"].forEach((id) => dao.deleteCollection(dao.findCollectionByNameOrId(id)));
});
