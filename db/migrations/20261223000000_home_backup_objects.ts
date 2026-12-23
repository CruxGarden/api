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
}

export async function down(db: Knex): Promise<void> {
  await db.schema.dropTable('home_backup_objects');
}
