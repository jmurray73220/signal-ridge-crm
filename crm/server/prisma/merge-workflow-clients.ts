/**
 * Inspect and merge duplicate WorkflowClient rows.
 *
 * Duplicates happen when the same client reached the workflow tool by two
 * routes — e.g. a row created by hand before the CRM link existed, then a
 * second one created by the CRM backfill, which used to match on clientId
 * alone and so could not see the first. The tool now prevents that; this
 * script cleans up rows that predate the fix.
 *
 * Report every duplicate group (read-only, safe to run any time):
 *   npx ts-node prisma/merge-workflow-clients.ts
 *
 * Merge one group — moves every track, SOW, document and user off <dropId>
 * onto <keepId>, then deletes <dropId>:
 *   npx ts-node prisma/merge-workflow-clients.ts --merge <keepId> <dropId>
 *
 * NOTE: dev and prod share one database. This writes to production.
 */
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function report() {
  const clients = await prisma.workflowClient.findMany({
    orderBy: [{ name: 'asc' }, { createdAt: 'asc' }],
    include: {
      _count: { select: { tracks: true, sows: true, documents: true, users: true } },
    },
  });

  console.log(`${clients.length} workflow clients total.\n`);

  const groups = new Map<string, typeof clients>();
  for (const c of clients) {
    const k = c.name.trim().toLowerCase();
    if (!groups.has(k)) groups.set(k, [] as unknown as typeof clients);
    groups.get(k)!.push(c);
  }

  const dupes = [...groups.entries()].filter(([, v]) => v.length > 1);
  const linkDupes = new Map<string, typeof clients>();
  for (const c of clients) {
    if (!c.clientId) continue;
    if (!linkDupes.has(c.clientId)) linkDupes.set(c.clientId, [] as unknown as typeof clients);
    linkDupes.get(c.clientId)!.push(c);
  }
  const dupeLinks = [...linkDupes.entries()].filter(([, v]) => v.length > 1);

  if (dupes.length === 0 && dupeLinks.length === 0) {
    console.log('No duplicates. Nothing to merge.');
    return;
  }

  for (const [name, rows] of dupes) {
    console.log(`=== duplicate name: "${name}" (${rows.length} rows) ===`);
    for (const c of rows) {
      const cnt = c._count;
      const total = cnt.tracks + cnt.sows + cnt.documents + cnt.users;
      // Print the CRM entity id, not just its name: two rows can each hold a
      // valid link to *different* entities that happen to share a name, which
      // means the duplicate is in the CRM rather than here.
      let crm = 'none';
      if (c.clientId) {
        const e = await prisma.entity.findUnique({
          where: { id: c.clientId },
          select: {
            id: true,
            name: true,
            entityType: true,
            createdAt: true,
            _count: {
              select: {
                contacts: true,
                interactions: true,
                tasks: true,
                initiatives: true,
                briefingDocsAsClient: true,
              },
            },
          },
        });
        if (!e) {
          crm = `DANGLING id=${c.clientId}`;
        } else {
          const ec = e._count;
          const crmTotal =
            ec.contacts + ec.interactions + ec.tasks + ec.initiatives + ec.briefingDocsAsClient;
          crm =
            `"${e.name}" (${e.entityType}) id=${e.id} created=${e.createdAt.toISOString()}\n` +
            `         crm records: contacts=${ec.contacts} interactions=${ec.interactions} ` +
            `tasks=${ec.tasks} initiatives=${ec.initiatives} briefings=${ec.briefingDocsAsClient}` +
            `${crmTotal === 0 ? '  <- EMPTY CRM RECORD' : ''}`;
        }
      }
      console.log(
        `  ${c.id}\n` +
          `    name="${c.name}" internal=${c.isInternal} created=${c.createdAt.toISOString()}\n` +
          `    crm=${crm}\n` +
          `    tracks=${cnt.tracks} sows=${cnt.sows} docs=${cnt.documents} users=${cnt.users}` +
          `  ${total === 0 ? '<- EMPTY, safe to drop' : ''}`
      );
    }
    console.log('');
  }

  for (const [crmId, rows] of dupeLinks) {
    console.log(
      `=== duplicate CRM link ${crmId}: ${rows.map((r) => `${r.name}(${r.id})`).join(', ')} ===`
    );
  }

  console.log('Merge with: npx ts-node prisma/merge-workflow-clients.ts --merge <keepId> <dropId>');
}

async function merge(keepId: string, dropId: string) {
  if (keepId === dropId) throw new Error('keepId and dropId are the same row');

  const [keep, drop] = await Promise.all([
    prisma.workflowClient.findUnique({ where: { id: keepId } }),
    prisma.workflowClient.findUnique({ where: { id: dropId } }),
  ]);
  if (!keep) throw new Error(`keep row not found: ${keepId}`);
  if (!drop) throw new Error(`drop row not found: ${dropId}`);

  console.log(`Merging "${drop.name}" (${drop.id}) into "${keep.name}" (${keep.id})…`);

  const result = await prisma.$transaction(async (tx) => {
    const tracks = await tx.workflowTrack.updateMany({
      where: { workflowClientId: dropId },
      data: { workflowClientId: keepId },
    });
    const sows = await tx.workflowSOW.updateMany({
      where: { workflowClientId: dropId },
      data: { workflowClientId: keepId },
    });
    const documents = await tx.workflowDocument.updateMany({
      where: { workflowClientId: dropId },
      data: { workflowClientId: keepId },
    });
    const users = await tx.user.updateMany({
      where: { workflowClientId: dropId },
      data: { workflowClientId: keepId },
    });

    // Carry the CRM link over if the surviving row lacks one, so the merged
    // client still mirrors its CRM record.
    if (!keep.clientId && drop.clientId) {
      await tx.workflowClient.update({
        where: { id: keepId },
        data: { clientId: drop.clientId },
      });
    }

    await tx.workflowClient.delete({ where: { id: dropId } });
    return { tracks: tracks.count, sows: sows.count, documents: documents.count, users: users.count };
  });

  console.log(
    `Moved ${result.tracks} tracks, ${result.sows} SOWs, ${result.documents} documents, ` +
      `${result.users} users. Deleted ${dropId}.`
  );
}

(async () => {
  const argv = process.argv.slice(2);
  if (argv[0] === '--merge') {
    const [, keepId, dropId] = argv;
    if (!keepId || !dropId) throw new Error('usage: --merge <keepId> <dropId>');
    await merge(keepId, dropId);
  } else {
    await report();
  }
})()
  .catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
