CREATE TABLE "payment_settings" (
  "id" TEXT NOT NULL DEFAULT 'main', "accounts" JSONB NOT NULL DEFAULT '[]',
  "updatedAt" TIMESTAMP(3) NOT NULL, CONSTRAINT "payment_settings_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "payment_orders" (
  "id" TEXT NOT NULL, "userId" TEXT NOT NULL, "requestId" TEXT NOT NULL,
  "provider" TEXT NOT NULL, "purpose" TEXT NOT NULL, "currency" TEXT NOT NULL,
  "amountCents" INTEGER NOT NULL CHECK ("amountCents" > 0),
  "targetCents" INTEGER NOT NULL CHECK ("targetCents" > 0),
  "plan" TEXT, "months" INTEGER NOT NULL DEFAULT 1 CHECK ("months" IN (1,3,6,12)),
  "status" TEXT NOT NULL DEFAULT 'pending', "providerId" TEXT, "paymentReference" TEXT,
  "invoiceUrl" TEXT, "bankDetails" JSONB, "priceQuote" JSONB,
  "creditedCents" INTEGER NOT NULL DEFAULT 0 CHECK ("creditedCents" >= 0 AND "creditedCents" <= "targetCents"),
  "appliedAt" TIMESTAMP(3), "reversedAt" TIMESTAMP(3), "reviewedBy" TEXT,
  "reviewNote" TEXT NOT NULL DEFAULT '', "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL, CONSTRAINT "payment_orders_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "payment_orders_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "payment_orders_userId_requestId_key" ON "payment_orders"("userId", "requestId");
CREATE UNIQUE INDEX "payment_orders_provider_paymentReference_key" ON "payment_orders"("provider", "paymentReference");
CREATE INDEX "payment_orders_userId_createdAt_idx" ON "payment_orders"("userId", "createdAt");
CREATE INDEX "payment_orders_provider_status_createdAt_idx" ON "payment_orders"("provider", "status", "createdAt");
