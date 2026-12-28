import type { Knex } from 'knex';

/** Immutable, account-local ciphertext. Publishing the encrypted root is a
 * single metadata change. The server never receives a plaintext inventory. */
export async function up(db: Knex): Promise<void> {
  await db.schema.createTable('home_backup_objects', (t) => {
    t.uuid('account_id')
      .notNullable()
      .references('id')
      .inTable('accounts')
      .onDelete('CASCADE');
    t.text('object_id').notNullable();
    t.uuid('revision_id').notNullable().unique();
    t.integer('size').notNullable();
    t.timestamp('published_at', { useTz: true });
    t.primary(['account_id', 'object_id']);
    t.index(['account_id', 'published_at', 'object_id']);
  });
  // Supabase can grant new public-schema tables to its web roles by
  // default. Only the API's table owner should access this inventory.
  await db.raw(`
    ALTER TABLE home_backup_objects ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE home_backup_objects FROM PUBLIC;
    DO $privacy$
    BEGIN
      IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON TABLE home_backup_objects FROM anon;
      END IF;
      IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN
        REVOKE ALL ON TABLE home_backup_objects FROM authenticated;
      END IF;
    END
    $privacy$;
  `);
}

export async function down(db: Knex): Promise<void> {
  await db.schema.dropTable('home_backup_objects');
}
