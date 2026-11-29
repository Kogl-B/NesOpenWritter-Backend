BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "blog_comments"
  ADD COLUMN "deletedAt" TIMESTAMP(3),
  ADD COLUMN "deletedByRole" TEXT,
  ADD CONSTRAINT "blog_comments_removal_check" CHECK (
    ("deletedAt" IS NULL AND "deletedByRole" IS NULL)
    OR ("deletedAt" IS NOT NULL AND "deletedByRole" IS NOT NULL
      AND "deletedByRole" IN ('user', 'author', 'admin', 'moderator') AND body = '')
  );

COMMIT;
