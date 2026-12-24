-- LFG training tool (marketing-site easter egg). Standalone; no CRM relations.
-- CreateTable
CREATE TABLE "LfgDocument" (
    "key" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LfgDocument_pkey" PRIMARY KEY ("key")
);
