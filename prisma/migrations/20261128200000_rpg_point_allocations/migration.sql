CREATE TABLE "rpg_point_allocations" (
  "characterId" TEXT NOT NULL,
  "calculatorId" TEXT NOT NULL,
  "points" INTEGER NOT NULL CHECK ("points" > 0),
  CONSTRAINT "rpg_point_allocations_pkey" PRIMARY KEY ("characterId", "calculatorId"),
  CONSTRAINT "rpg_point_allocations_characterId_fkey"
    FOREIGN KEY ("characterId") REFERENCES "characters"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "rpg_point_allocations_calculatorId_fkey"
    FOREIGN KEY ("calculatorId") REFERENCES "calculators"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "rpg_point_allocations_calculatorId_idx" ON "rpg_point_allocations"("calculatorId");
