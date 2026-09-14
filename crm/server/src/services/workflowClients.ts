import prisma from './prisma';

/**
 * A workflow client has to be unambiguous in the "Viewing" switcher, so two
 * rows may never share a CRM link or a display name. The DB enforces the CRM
 * link (unique index on clientId); the name check lives here because it is
 * case-insensitive and Postgres unique indexes are not.
 *
 * Returns a human-readable reason when `name`/`clientId` would collide with an
 * existing row, or null when the pair is free. Pass `excludeId` when checking
 * a rename so the row does not collide with itself.
 */
export async function findClientConflict(
  name: string,
  clientId: string | null,
  excludeId?: string
): Promise<string | null> {
  const not = excludeId ? { id: { not: excludeId } } : {};

  if (clientId) {
    const linked = await prisma.workflowClient.findFirst({
      where: { clientId, ...not },
      select: { name: true },
    });
    if (linked) {
      return `That CRM client is already linked to the workflow client "${linked.name}".`;
    }
  }

  const sameName = await prisma.workflowClient.findFirst({
    where: { name: { equals: name.trim(), mode: 'insensitive' }, ...not },
    select: { name: true, isInternal: true },
  });
  if (sameName) {
    const kind = sameName.isInternal ? ' (an internal workspace)' : '';
    return `A workflow client named "${sameName.name}"${kind} already exists. Rename one of them so the two can be told apart.`;
  }

  return null;
}

