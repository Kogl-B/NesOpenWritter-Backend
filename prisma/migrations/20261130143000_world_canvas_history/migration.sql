CREATE TABLE "world_canvas_revisions" (
 "id" TEXT NOT NULL PRIMARY KEY,
 "projectId" TEXT NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
 "actorId" TEXT REFERENCES "users"("id") ON DELETE SET NULL,
 "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 "label" TEXT NOT NULL,
 "hash" TEXT NOT NULL,
 "sizeBytes" INTEGER NOT NULL,
 "data" BYTEA NOT NULL
);
CREATE INDEX "world_canvas_revisions_projectId_createdAt_idx" ON "world_canvas_revisions"("projectId","createdAt");
