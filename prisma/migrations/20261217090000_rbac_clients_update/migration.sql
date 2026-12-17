-- Management decision 2026-12-17: editing client details and notes gets its own permission (was bookings:update).
INSERT INTO "permissions" ("id", "key", "description_ar", "created_at") VALUES
  ('perm_clients_update', 'clients:update', 'تعديل العميلات', CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id")
SELECT r."id", p."id" FROM (VALUES
  ('SYSTEM_ADMIN', 'clients:update'),
  ('MANAGEMENT', 'clients:update'),
  ('CUSTOMER_SERVICE', 'clients:update')
) AS v(role_key, perm_key)
JOIN "roles" r ON r."key" = v.role_key
JOIN "permissions" p ON p."key" = v.perm_key
ON CONFLICT DO NOTHING;
