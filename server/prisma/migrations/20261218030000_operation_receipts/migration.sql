CREATE TABLE "operation_receipts" (
    "ownerId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "clientOperationId" TEXT NOT NULL,
    "digest" TEXT NOT NULL,
    "leaseGeneration" INTEGER NOT NULL CHECK ("leaseGeneration" > 0),
    "leaseUntil" TIMESTAMP(3),
    "resultRef" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "operation_receipts_pkey" PRIMARY KEY ("ownerId", "kind", "clientOperationId"),
    CONSTRAINT "operation_receipts_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "operation_receipts_digest_check" CHECK ("digest" ~ '^[a-f0-9]{64}$'),
    CONSTRAINT "operation_receipts_expiry_check" CHECK ("createdAt" < "expiresAt"),
    CONSTRAINT "operation_receipts_state_check" CHECK (
        ("leaseUntil" IS NOT NULL AND "leaseUntil" <= "expiresAt" AND "resultRef" IS NULL)
        OR ("leaseUntil" IS NULL AND "resultRef" IS NOT NULL AND jsonb_typeof("resultRef") = 'object')
    )
);
