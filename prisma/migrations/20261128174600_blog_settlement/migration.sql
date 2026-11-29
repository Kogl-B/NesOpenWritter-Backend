BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "author_levels" ADD COLUMN "illustration" TEXT NOT NULL DEFAULT '';
ALTER TABLE "blog_wallet_donations"
  ADD COLUMN "feeCents" INTEGER NOT NULL DEFAULT 0,
  ADD CONSTRAINT "blog_wallet_donations_fee_range" CHECK ("feeCents" >= 0 AND "feeCents" <= "amountCents");
ALTER TABLE "blog_audience_events"
  ADD COLUMN "feeCents" INTEGER NOT NULL DEFAULT 0,
  ADD CONSTRAINT "blog_audience_events_fee_range" CHECK ("feeCents" >= 0 AND "feeCents" <= "amountCents");

COMMIT;
