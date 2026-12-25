-- What the files of a backup belong to (type, Minecraft version, loader, ...), so a restore can bring it back too.
ALTER TABLE backups ADD COLUMN server_version jsonb;
