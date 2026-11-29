CREATE TABLE "profile_avatar_photos" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "profile_avatar_photos_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "profile_avatar_photos_userId_fkey" FOREIGN KEY ("userId")
        REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "profile_avatar_photos_userId_createdAt_id_idx"
    ON "profile_avatar_photos"("userId", "createdAt", "id");
