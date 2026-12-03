-- Add lease timestamp for active Stripe refund submission attempts
ALTER TABLE "Refund" ADD COLUMN "inFlightUntil" TIMESTAMP(3);

-- Clean up any pre-existing duplicate or superseded unsubmitted PENDING rows
-- before creating the partial unique indexes (only touches stripeRefundId IS NULL).
WITH ranked_unsubmitted AS (
    SELECT
        "id",
        ROW_NUMBER() OVER (
            PARTITION BY "orderId"
            ORDER BY "createdAt" DESC, "id" DESC
        ) AS rn
    FROM "Refund"
    WHERE "status" = 'PENDING' AND "stripeRefundId" IS NULL
)
UPDATE "Refund" r
SET "status" = 'FAILED', "updatedAt" = CURRENT_TIMESTAMP
FROM ranked_unsubmitted u
WHERE r."id" = u."id" AND u.rn > 1;

UPDATE "Refund" r
SET "status" = 'FAILED', "updatedAt" = CURRENT_TIMESTAMP
WHERE r."isAutomatic" = true
  AND r."status" = 'PENDING'
  AND r."stripeRefundId" IS NULL
  AND EXISTS (
      SELECT 1
      FROM "Refund" other
      WHERE other."orderId" = r."orderId"
        AND other."id" <> r."id"
        AND other."isAutomatic" = true
        AND other."status" IN ('PENDING', 'SUCCEEDED')
        AND other."stripeRefundId" IS NOT NULL
  );

-- Enforce at most one unsubmitted PENDING refund attempt per order at any time
CREATE UNIQUE INDEX "Refund_orderId_unsubmitted_pending_key"
    ON "Refund"("orderId")
    WHERE "status" = 'PENDING' AND "stripeRefundId" IS NULL;

-- Enforce at most one active (PENDING or SUCCEEDED) automatic user withdrawal per order
CREATE UNIQUE INDEX "Refund_orderId_active_automatic_key"
    ON "Refund"("orderId")
    WHERE "isAutomatic" = true AND "status" IN ('PENDING', 'SUCCEEDED');
