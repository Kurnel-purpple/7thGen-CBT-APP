/// <reference path="../pb_data/types.d.ts" />

/**
 * Keep former students' accounts and result history while excluding them from
 * active class rosters. Blank values are treated by the app as active for all
 * profiles that existed before this field was added.
 */
migrate((db) => {
    const dao = new Dao(db);
    const collection = dao.findCollectionByNameOrId("profiles");

    // Idempotent: if the field was already added by hand in the admin UI, a
    // duplicate name would fail the migration and stop PocketBase from booting.
    if (collection.schema.getFieldByName("enrollment_status")) return;

    collection.schema.addField(new SchemaField({
        "system": false,
        "id": "prf_enrstat1",
        "name": "enrollment_status",
        "type": "text",
        "required": false,
        "presentable": false,
        "unique": false,
        "options": { "min": null, "max": 24, "pattern": "" }
    }));

    return dao.saveCollection(collection);
}, (db) => {
    const dao = new Dao(db);
    const collection = dao.findCollectionByNameOrId("profiles");

    collection.schema.removeField("prf_enrstat1");
    return dao.saveCollection(collection);
});
