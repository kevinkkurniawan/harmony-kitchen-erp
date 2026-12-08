# Cutover night: store moves to the new app

Rehearsed end to end on 8 Dec 2026 against a restore of the store's backup (local SQL Server + Postgres copies):
wipe, fresh full copy, then a reverse dry run finds no differences.

Before the night
- `hk_sync_writer` login exists on SRV-PC (see `../README.md`, "After the store moves to the new app").
- The new `hk-sync.exe` (this branch, `npm run build`) is ready to copy to SRV-PC.
- Every staff member who uses the new app knows they'll need a password set the next morning.

After the store closes
1. Nobody uses the old POS/ERP from now on.
2. **Back up legacy:** SSMS, `db_Harmony`, Tasks, Back Up, Full, Copy-only, new file name, verify. Copy it off SRV-PC.
3. **Back up the new app:** `pg_dump --format=custom --no-owner --no-privileges --schema=public -f hk-precutover.dump "<Supabase connection string>"`,
   then `pg_restore --list hk-precutover.dump` to check the file reads.
4. **Stop the old sync** on SRV-PC: `uninstall.bat` as administrator.
5. **Wipe the new app**, keeping the admin account:
   `psql "<connection string>" -v keep_user=admin -f wipe-new-app.sql` (preview: counts, then rolls back), then the same
   with `-v commit=1`.
6. **Fresh full copy:** on SRV-PC replace `hk-sync.exe` with the new one, delete `sync-cache.json`, then run
   `hk-sync.exe --setup` and `hk-sync.exe --full`. Check `hk-sync.log`: every table "written", nothing "FAILED".
7. **Check:** `hk-sync.exe --reverse --dry-run` should show 0 to insert / update / delete for every table.
8. **Turn the direction around:** `install.bat` as administrator, Direction "New app to current system, once a night",
   time after closing, login `hk_sync_writer`, "Save and start sync".
9. Set passwords for staff in the new app (the sync never copies passwords).

Undo
- New app: `pg_restore --clean --if-exists --no-owner -d "<connection string>" hk-precutover.dump`.
- Legacy: SSMS, Restore Database from the step 2 file.
