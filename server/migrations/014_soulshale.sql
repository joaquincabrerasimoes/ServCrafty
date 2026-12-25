-- v0.8.0: Soulshale, a Minecraft Java server written in Rust (server type SOULSHALE).
-- `soulshale` holds its own settings (lib/soulshale.ts): {"worldFormat": "soulshale" | "anvil"}; NULL for every other type.

ALTER TABLE servers DROP CONSTRAINT IF EXISTS servers_type_check;
ALTER TABLE servers ADD CONSTRAINT servers_type_check CHECK (type IN
  ('VANILLA','PAPER','PURPUR','FOLIA','SPIGOT','BUKKIT','FABRIC','QUILT','FORGE','NEOFORGE','BEDROCK','CURSEFORGE','MODRINTH',
   'TERRARIA','TSHOCK','TMODLOADER','STEAMCMD','SOULSHALE'));
ALTER TABLE servers ADD COLUMN IF NOT EXISTS soulshale jsonb;
