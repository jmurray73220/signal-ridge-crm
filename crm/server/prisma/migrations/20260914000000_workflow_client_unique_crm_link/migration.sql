-- One CRM client may back at most one WorkflowClient.
-- Postgres treats NULLs as distinct in a unique index, so internal
-- workspaces (clientId IS NULL) are unconstrained and may still coexist.
--
-- NOTE: this fails if duplicate non-null clientId rows already exist.
-- Merge them first (see prisma/merge-workflow-clients.ts).
CREATE UNIQUE INDEX "WorkflowClient_clientId_key" ON "WorkflowClient"("clientId");
