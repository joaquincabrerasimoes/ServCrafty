-- How many servers of a user may run at the same time (NULL = no limit). max_servers stays the limit on created servers.
ALTER TABLE users ADD COLUMN max_running_servers integer;
-- The configuration of the server when the backup was made: with the files, enough to create the server again.
ALTER TABLE backups ADD COLUMN manifest jsonb;
