ALTER TABLE "currencies" ADD COLUMN "factionId" TEXT, ADD COLUMN "factionName" TEXT;
CREATE INDEX "currencies_factionId_idx" ON "currencies"("factionId");
ALTER TABLE "currencies" ADD CONSTRAINT "currencies_factionId_fkey"
  FOREIGN KEY ("factionId") REFERENCES "dictionary_entries"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "resources" ADD COLUMN "imageUrl" TEXT;
CREATE TABLE "trade_route_resources" (
  "routeId" TEXT NOT NULL,
  "resourceId" TEXT NOT NULL,
  CONSTRAINT "trade_route_resources_pkey" PRIMARY KEY ("routeId", "resourceId"),
  CONSTRAINT "trade_route_resources_routeId_fkey"
    FOREIGN KEY ("routeId") REFERENCES "trade_routes"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "trade_route_resources_resourceId_fkey"
    FOREIGN KEY ("resourceId") REFERENCES "resources"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "trade_route_resources_resourceId_idx" ON "trade_route_resources"("resourceId");
