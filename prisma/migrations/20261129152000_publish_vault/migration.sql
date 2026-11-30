-- The local legacy runtime may already have created this table.
CREATE TABLE IF NOT EXISTS "publish_vaults" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "platform" TEXT NOT NULL,
  "loginSeal" TEXT NOT NULL,
  "passwordSeal" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "publish_vaults_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "publish_vaults_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "publish_vaults_userId_platform_key" ON "publish_vaults"("userId", "platform");
CREATE INDEX IF NOT EXISTS "publish_vaults_userId_idx" ON "publish_vaults"("userId");
