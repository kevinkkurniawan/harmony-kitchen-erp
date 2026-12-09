-- Go-live permissions (9 Dec 2026, Loki's rules relayed by Ray):
--   cashiers (everyone except admin and siti): no ERP modules, no sensitive actions (POS only)
--   siti: master-barang, inventory-stok, konfirmasi-stok, cetak-barcode; INVENTORY_EDIT, BARCODE_MANAGE, BARCODE_PRINT
--   admin: untouched
-- Usernames are matched without case. Prints counts only. Ends with ROLLBACK unless -v commit=1.

\set ON_ERROR_STOP on
\if :{?commit}
\else
  \set commit 0
\endif

BEGIN;

DO $$ BEGIN
  IF (SELECT count(*) FROM m_user WHERE lower(trim(username)) = 'siti') <> 1 THEN
    RAISE EXCEPTION 'expected exactly one user siti';
  END IF;
END $$;

CREATE TEMP TABLE staff ON COMMIT DROP AS
  SELECT id, lower(trim(username)) = 'siti' AS is_siti FROM m_user WHERE lower(trim(username)) <> 'admin';

WITH modules(code) AS (VALUES
  ('master-barang'), ('inventory-stok'), ('konfirmasi-stok'), ('stok-opname'), ('cetak-barcode'), ('master-promo'),
  ('master-supplier'), ('penerimaan-barang'), ('penerimaan-barang-harga'), ('sales-monitoring'), ('laporan-penjualan'))
INSERT INTO erp_user_permission (user_id, module_code, can_view, can_add, can_edit, can_delete, can_print, updated_at)
SELECT s.id, m.code, g, g, g, g, g, now()
  FROM staff s CROSS JOIN modules m
  CROSS JOIN LATERAL (SELECT s.is_siti AND m.code IN ('master-barang', 'inventory-stok', 'konfirmasi-stok', 'cetak-barcode') AS g) x
ON CONFLICT (user_id, module_code) DO UPDATE SET
  can_view = EXCLUDED.can_view, can_add = EXCLUDED.can_add, can_edit = EXCLUDED.can_edit,
  can_delete = EXCLUDED.can_delete, can_print = EXCLUDED.can_print, updated_at = now();

DELETE FROM t_usercapability WHERE userid IN (SELECT id FROM staff);
INSERT INTO t_usercapability (userid, capabilitycode, isgranted, grantedby, granteddate)
SELECT s.id, c, true, 'admin', now()
  FROM staff s CROSS JOIN unnest(ARRAY['INVENTORY_EDIT', 'BARCODE_MANAGE', 'BARCODE_PRINT']) c
 WHERE s.is_siti;

SELECT (SELECT count(*) FROM staff WHERE NOT is_siti) AS cashiers,
       (SELECT count(*) FROM erp_user_permission p JOIN staff s ON s.id = p.user_id WHERE p.can_view AND NOT s.is_siti) AS cashier_modules_open,
       (SELECT count(*) FROM erp_user_permission p JOIN staff s ON s.id = p.user_id WHERE p.can_view AND s.is_siti) AS siti_modules_open,
       (SELECT count(*) FROM t_usercapability c JOIN staff s ON s.id = c.userid WHERE c.isgranted) AS staff_capabilities;

\if :commit
  COMMIT;
\else
  ROLLBACK;
  \echo 'Rolled back (preview). Run again with -v commit=1 to apply.'
\endif
