-- Cutover night: clears the new app's database (Supabase) before the final full copy from legacy.
-- Run only after a full pg_dump of the database has been taken and checked.
--
-- Clears:
--   * the 31 tables the sync fills (tables.mjs): the final full copy refills them from legacy
--   * the new app's own transactions made during the trial: stock opname screens, audit log
--   * users and their permissions, except the one kept admin account (:'keep_user' below)
--   * the sync's bookkeeping (sync_state, sync_skipped)
-- Leaves alone: every other table (static data imported once from legacy, Prisma's migration history).
--
-- Usage (psql): psql "<connection string>" -v keep_user=admin -f wipe-new-app.sql
-- Part 1 only counts. Part 2 runs inside one transaction and ends with ROLLBACK unless -v commit=1 is given.

\set ON_ERROR_STOP on
\if :{?commit}
\else
  \set commit 0
\endif

-- ---------------------------------------------------------------- part 1: preview (counts only)
SELECT id AS kept_user_id, employeeid AS kept_user_employeeid
  FROM m_user WHERE username = :'keep_user';

SELECT t AS table_name, (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I', t), false, true, '')))[1]::text::bigint AS rows_now
  FROM unnest(ARRAY[
    'm_account','m_brand','m_category','m_customer','m_position','m_employee','m_uom','m_product','m_warehouse',
    'm_inventory','m_paymenttype','m_promo','m_supplier','m_user',
    't_salesposheader','t_salesposdetail','t_salespayment',
    't_purchaserequisitionheader','t_purchaserequisitiondetail','t_purchaseorderheader','t_purchaseorderdetail',
    't_materialreceiveheader','t_materialreceivedetail','t_purchasepaymentheader','t_purchasepaymentdetail',
    't_memoheader','t_memodetail','t_opname','s_stockinventory','s_flowinventory','s_flowdetailinventory',
    't_opnameheader','t_opnamedetail','t_auditevent',
    'erp_user_permission','t_userpermission','t_usercapability','sync_state','sync_skipped'
  ]) AS t
 WHERE to_regclass(t) IS NOT NULL
 ORDER BY 1;

-- ---------------------------------------------------------------- part 2: wipe
BEGIN;

-- the kept admin account and its permissions
CREATE TEMP TABLE keep_user ON COMMIT DROP AS SELECT * FROM m_user WHERE username = :'keep_user';
DO $$ BEGIN
  IF (SELECT count(*) FROM keep_user) <> 1 THEN
    RAISE EXCEPTION 'expected exactly one user to keep, found %', (SELECT count(*) FROM keep_user);
  END IF;
END $$;
CREATE TEMP TABLE keep_employee ON COMMIT DROP AS
  SELECT * FROM m_employee WHERE id = (SELECT employeeid FROM keep_user);
CREATE TEMP TABLE keep_erp_perm ON COMMIT DROP AS
  SELECT * FROM erp_user_permission WHERE user_id = (SELECT id FROM keep_user);
CREATE TEMP TABLE keep_perm ON COMMIT DROP AS
  SELECT * FROM t_userpermission WHERE userid = (SELECT id FROM keep_user);
CREATE TEMP TABLE keep_cap ON COMMIT DROP AS
  SELECT * FROM t_usercapability WHERE userid = (SELECT id FROM keep_user);

TRUNCATE
  m_account, m_brand, m_category, m_customer, m_position, m_employee, m_uom, m_product, m_warehouse,
  m_inventory, m_paymenttype, m_promo, m_supplier, m_user,
  t_salesposheader, t_salesposdetail, t_salespayment,
  t_purchaserequisitionheader, t_purchaserequisitiondetail, t_purchaseorderheader, t_purchaseorderdetail,
  t_materialreceiveheader, t_materialreceivedetail, t_purchasepaymentheader, t_purchasepaymentdetail,
  t_memoheader, t_memodetail, t_opname, s_stockinventory, s_flowinventory, s_flowdetailinventory,
  t_opnameheader, t_opnamedetail, t_auditevent,
  erp_user_permission, t_userpermission, t_usercapability,
  sync_state, sync_skipped;

INSERT INTO m_employee SELECT * FROM keep_employee;
INSERT INTO m_user SELECT * FROM keep_user;
INSERT INTO erp_user_permission SELECT * FROM keep_erp_perm;
INSERT INTO t_userpermission SELECT * FROM keep_perm;
INSERT INTO t_usercapability SELECT * FROM keep_cap;

SELECT 'kept' AS what, (SELECT count(*) FROM m_user) AS users, (SELECT count(*) FROM erp_user_permission) AS erp_permissions,
       (SELECT count(*) FROM t_userpermission) AS permissions, (SELECT count(*) FROM t_usercapability) AS capabilities;

\if :commit
  COMMIT;
  \echo 'Wipe committed. Next: delete sync-cache.json on SRV-PC and run hk-sync.exe --setup, then --full.'
\else
  ROLLBACK;
  \echo 'Rolled back (preview). Run again with -v commit=1 to apply.'
\endif
