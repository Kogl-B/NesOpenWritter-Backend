BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "blog_profiles"
  ADD COLUMN "studio" JSONB NOT NULL DEFAULT '{}',
  ADD COLUMN "coverImage" TEXT,
  ADD COLUMN "avatarImage" TEXT,
  ADD COLUMN "backgroundImage" TEXT;

CREATE TABLE "blog_goals" (
  "id" TEXT PRIMARY KEY,
  "authorId" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "title" TEXT NOT NULL,
  "description" TEXT NOT NULL DEFAULT '',
  "targetCents" INTEGER NOT NULL CHECK ("targetCents" > 0),
  "active" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "blog_goals_authorId_active_createdAt_idx" ON "blog_goals"("authorId", "active", "createdAt");

ALTER TABLE "blog_wallet_donations" ALTER COLUMN "postId" DROP NOT NULL;
ALTER TABLE "blog_wallet_donations"
  ADD COLUMN "goalId" TEXT REFERENCES "blog_goals"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "blog_wallet_donations_goalId_idx" ON "blog_wallet_donations"("goalId");

CREATE TABLE "blog_direct_messages" (
  "id" TEXT PRIMARY KEY,
  "authorId" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "readerId" TEXT NOT NULL REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "senderId" TEXT NOT NULL,
  "clientId" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "blog_direct_messages_participants_check" CHECK (
    "authorId" <> "readerId" AND "senderId" IN ("authorId", "readerId")
  )
);
CREATE UNIQUE INDEX "blog_direct_messages_senderId_clientId_key" ON "blog_direct_messages"("senderId", "clientId");
CREATE INDEX "blog_direct_messages_pair_time_idx" ON "blog_direct_messages"("authorId", "readerId", "createdAt", "id");

COMMIT;
