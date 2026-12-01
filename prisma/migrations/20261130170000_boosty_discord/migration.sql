CREATE TABLE "boosty_discord_config" (
  "id" TEXT PRIMARY KEY DEFAULT 'main', "enabled" BOOLEAN NOT NULL DEFAULT false,
  "guildId" TEXT NOT NULL DEFAULT '', "clientId" TEXT NOT NULL DEFAULT '', "clientSecretCipher" TEXT NOT NULL DEFAULT '',
  "roles" JSONB NOT NULL DEFAULT '[]', "boostyUrl" TEXT NOT NULL DEFAULT '', "sourceWebhookId" TEXT,
  "webhookName" TEXT NOT NULL DEFAULT '', "revision" INTEGER NOT NULL DEFAULT 1, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE TABLE "boosty_discord_links" (
  "userId" TEXT PRIMARY KEY REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "discordId" TEXT NOT NULL UNIQUE, "displayName" TEXT NOT NULL, "tokenCipher" TEXT NOT NULL, "clientId" TEXT NOT NULL,
  "configRevision" INTEGER NOT NULL DEFAULT 0, "status" TEXT NOT NULL DEFAULT 'pending', "plan" TEXT,
  "verifiedAt" TIMESTAMP(3), "validUntil" TIMESTAMP(3), "nextCheckAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastAttemptAt" TIMESTAMP(3), "syncId" TEXT, "syncUntil" TIMESTAMP(3), "lastError" TEXT NOT NULL DEFAULT '',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "boosty_discord_links_status_nextCheckAt_idx" ON "boosty_discord_links"("status", "nextCheckAt");
CREATE TABLE "boosty_discord_flows" (
  "stateHash" TEXT PRIMARY KEY, "userId" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "sessionId" TEXT NOT NULL, "configRevision" INTEGER NOT NULL, "redirectUri" TEXT NOT NULL,
  "claimedAt" TIMESTAMP(3), "expiresAt" TIMESTAMP(3) NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "boosty_discord_flows_userId_idx" ON "boosty_discord_flows"("userId");
CREATE INDEX "boosty_discord_flows_expiresAt_idx" ON "boosty_discord_flows"("expiresAt");
