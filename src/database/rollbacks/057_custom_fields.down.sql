-- Rolls back 057_custom_fields.sql. DESTROYS all custom-field data: run it through
-- `npx tsx scripts/custom-fields-rollback.mts --confirm`, which writes a backup first.
DROP TABLE IF EXISTS client_custom_field_values;
DROP TABLE IF EXISTS custom_field_options;
DROP TABLE IF EXISTS custom_field_definitions;
DELETE FROM schema_migrations WHERE name = '057_custom_fields.sql';
