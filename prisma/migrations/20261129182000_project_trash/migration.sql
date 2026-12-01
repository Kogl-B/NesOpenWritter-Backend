ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3);
CREATE INDEX IF NOT EXISTS "projects_deletedAt_ownerId_idx" ON "projects"("deletedAt", "ownerId");
