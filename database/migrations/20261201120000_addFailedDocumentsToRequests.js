// hasColumn passes the name as a bound value, which knexSnakeCaseMappers never converts.
const COLUMN = 'failed_documents';

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
exports.up = async function (knex) {
  // ADD COLUMN takes ACCESS EXCLUSIVE; failing fast and retrying on the next boot beats a queue.
  await knex.raw(`SET LOCAL lock_timeout = '10s'`);

  if (!(await knex.schema.hasColumn('requests', COLUMN))) {
    await knex.schema.alterTable('requests', (table) => table.jsonb(COLUMN));
  }

  // knex runs the whole batch in one transaction, so SET LOCAL would bind later migrations.
  await knex.raw(`SET LOCAL lock_timeout = DEFAULT`);
};

/**
 * @param { import("knex").Knex } knex
 * @returns { Promise<void> }
 */
exports.down = async function (knex) {
  await knex.raw(`SET LOCAL lock_timeout = '10s'`);

  if (await knex.schema.hasColumn('requests', COLUMN)) {
    await knex.schema.alterTable('requests', (table) => table.dropColumn(COLUMN));
  }

  await knex.raw(`SET LOCAL lock_timeout = DEFAULT`);
};
