Harmony Kitchen Sync
====================

Copies the store's current system (SQL Server on the ERP PC) into the new app's database every
5 minutes, so the new ERP and POS can be tried out on real data. It only reads from SQL Server.
Nothing entered in the new app goes back to the current system.

Install (once, on the PC that stays on all day)
1. Copy this whole folder to the PC, for example to C:\HarmonySync.
2. Right-click install.bat, choose "Run as administrator".
   A settings screen opens in the browser.
3. Fill in the SQL Server and Supabase details and press "Test connections".
4. When the test passes, press "Save and start sync". From then on the sync starts by itself
   whenever Windows starts. You can close the browser tab and the black window.

The first run copies everything and replaces what the new app's database holds for those tables.

Change settings later
- Run install.bat as administrator again, change the values, and press "Save and start sync".

Check that it is working
- Open hk-sync.log in this folder. Each pass logs the tables that changed.
- "waiting for databases" means SQL Server or the internet is not reachable yet.

Stop or remove
- Right-click uninstall.bat, choose "Run as administrator".

Start over from scratch
- Run uninstall.bat, delete sync-cache.json, then run install.bat again.

After the store moves to the new app (current system becomes a backup)
1. Make a full backup of db_Harmony in SQL Server Management Studio (Tasks, Back Up, Full, Copy-only).
2. Create a login with write access for the sync (in SSMS, New Query, use your own password):
     CREATE LOGIN hk_sync_writer WITH PASSWORD = 'your-password', CHECK_EXPIRATION = OFF, DEFAULT_DATABASE = db_Harmony;
     USE db_Harmony;
     CREATE USER hk_sync_writer FOR LOGIN hk_sync_writer;
     ALTER ROLE db_datareader ADD MEMBER hk_sync_writer;
     ALTER ROLE db_datawriter ADD MEMBER hk_sync_writer;
     GRANT ALTER ON SCHEMA::dbo TO hk_sync_writer;
3. Run install.bat as administrator. Under Direction choose "New app to current system, once a night",
   set the time (after closing), enter hk_sync_writer and its password, and press "Save and start sync".
   The screen shows what tonight's copy would change before anything is written.
From then on, every night the current system is made to match the new app for the synced tables.
Nothing is copied from the current system into the new app any more.

Optional nightly backup file of the new app's database: install the PostgreSQL command line tools and add
to hk-sync.env:
     PG_DUMP=C:\Program Files\PostgreSQL\17\bin\pg_dump.exe
     BACKUP_DIR=D:\HarmonyBackup
     BACKUP_KEEP_DAYS=30
Files are named hk-YYYY-MM-DD.dump and can be restored with pg_restore.
