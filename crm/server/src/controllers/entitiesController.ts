import { Response } from 'express';
import prisma from '../services/prisma';
import { softDelete, logUpdate } from '../services/audit';
import { AuthRequest } from '../types';
import {
  getClientScope,
  entityScope,
  contactScope,
  initiativeScope,
  interactionScope,
} from '../services/clientScope';
import { findClientConflict } from '../services/workflowClients';

/**
 * For a client login, returns true when the given entity is NOT in the client's
 * scope (not their own entity and not tagged with the client name). Returns
 * false for internal staff (no scoping).
 */
async function clientBlocksEntity(req: AuthRequest, id: string): Promise<boolean> {
  const scope = await getClientScope(req);
  if (!scope) return false;
  if (!scope.clientId) return true;
  const ok = await prisma.entity.findFirst({
    where: { AND: [{ id }, { OR: entityScope(scope) }] },
    select: { id: true },
  });
  return !ok;
}

function parseEntityArrayFields(entity: any) {
  return {
    ...entity,
    tags: JSON.parse(entity.tags || '[]'),
    committee: JSON.parse(entity.committee || '[]'),
    subcommittee: JSON.parse(entity.subcommittee || '[]'),
    contractVehicles: JSON.parse(entity.contractVehicles || '[]'),
  };
}

export async function getEntities(req: AuthRequest, res: Response) {
  const { type, search, q } = req.query;
  const where: any = {};
  if (type) where.entityType = type as string;
  const searchTerm = (search || q) as string | undefined;
  if (searchTerm) where.name = { contains: searchTerm };

  try {
    const scope = await getClientScope(req);
    if (scope) {
      if (!scope.clientId) return res.json([]);
      where.AND = [{ OR: entityScope(scope) }];
    }
    const entities = await prisma.entity.findMany({
      where,
      include: {
        _count: { select: { contacts: true, initiatives: true, interactions: true } },
        interactions: {
          select: { date: true },
          orderBy: { date: 'desc' },
          take: 1,
        },
      },
      orderBy: { name: 'asc' },
    });

    return res.json(entities.map(e => ({
      ...parseEntityArrayFields(e),
      lastInteraction: e.interactions[0]?.date || null,
    })));
  } catch (err) {
    return res.status(500).json({ error: 'Server error' });
  }
}

export async function getEntity(req: AuthRequest, res: Response) {
  const { id } = req.params;
  try {
    const scope = await getClientScope(req);
    if (scope && await clientBlocksEntity(req, id)) {
      return res.status(404).json({ error: 'Entity not found' });
    }
    // For a client login every nested roll-up is filtered to the client's own
    // records, so the page looks the same but shows only their data.
    const contactWhere: any = scope ? { OR: contactScope(scope) } : undefined;
    const initiativesWhere: any = scope
      ? { AND: [{ primaryEntityId: id }, { OR: initiativeScope(scope) }] }
      : { primaryEntityId: id };
    const initiativeLinksWhere: any = scope ? { initiative: { OR: initiativeScope(scope) } } : undefined;

    const entity = await prisma.entity.findUnique({
      where: { id },
      include: {
        contacts: {
          where: contactWhere,
          include: {
            interactions: {
              include: { interaction: { select: { date: true } } },
              orderBy: { interaction: { date: 'desc' } },
              take: 1,
            },
          },
        },
        initiatives: {
          where: initiativesWhere,
          include: { _count: { select: { contacts: true } } },
        },
        initiativeLinks: {
          where: initiativeLinksWhere,
          include: {
            initiative: {
              include: {
                primaryEntity: { select: { id: true, name: true, entityType: true } },
                _count: { select: { contacts: true } },
              },
            },
          },
        },
        tasks: {
          include: {
            contact: { select: { id: true, firstName: true, lastName: true } },
            initiative: { select: { id: true, title: true } },
          },
          orderBy: { dueDate: 'asc' },
        },
        createdBy: { select: { firstName: true, lastName: true } },
        updatedBy: { select: { firstName: true, lastName: true } },
      },
    });

    if (!entity) return res.status(404).json({ error: 'Entity not found' });

    // Roll-up interactions: include both interactions where this entity is
    // tagged directly, AND interactions tagged only with a staffer (contact)
    // who works for this entity. So a meeting note logged against a
    // congressional staffer surfaces on the office's page automatically.
    const interactionWhere: any = {
      deletedAt: null,
      OR: [
        { entityId: id },
        { contacts: { some: { contact: { entityId: id } } } },
      ],
    };
    if (scope) interactionWhere.AND = [{ OR: interactionScope(scope) }];

    const interactions = await prisma.interaction.findMany({
      where: interactionWhere,
      include: {
        contacts: { include: { contact: { select: { id: true, firstName: true, lastName: true } } } },
        initiative: { select: { id: true, title: true } },
        _count: { select: { attachments: true } },
      },
      orderBy: { date: 'desc' },
    });

    // Tasks are firm-internal; a client sees them empty everywhere.
    const tasks = scope ? [] : (entity as any).tasks;

    return res.json({ ...parseEntityArrayFields(entity), tasks, interactions });
  } catch (err) {
    return res.status(500).json({ error: 'Server error' });
  }
}

export async function createEntity(req: AuthRequest, res: Response) {
  const {
    name, entityType, website, description, address, tags,
    memberName, chamber, state, district, committee, party, subcommittee,
    parentAgency, subComponent, governmentType, budgetLineItem,
    industry, contractVehicles, capabilityDescription,
  } = req.body;

  if (!name || !entityType) {
    return res.status(400).json({ error: 'Name and entity type required' });
  }

  try {
    // Self-tag every Client with its own name so the tag is real, persisted
    // data — shows up in the Tags page and tag autocompletes immediately.
    let initialTags: string[] = Array.isArray(tags) ? [...tags] : [];
    if (entityType === 'Client' && !initialTags.some(t => t.toLowerCase() === name.toLowerCase())) {
      initialTags.push(name);
    }

    const entity = await prisma.entity.create({
      data: {
        name,
        entityType,
        website: website || null,
        description: description || null,
        address: address || null,
        tags: JSON.stringify(initialTags),
        memberName: memberName || null,
        chamber: chamber || null,
        state: state || null,
        district: district || null,
        committee: JSON.stringify(committee || []),
        party: party || null,
        subcommittee: JSON.stringify(subcommittee || []),
        parentAgency: parentAgency || null,
        subComponent: subComponent || null,
        governmentType: governmentType || null,
        budgetLineItem: budgetLineItem || null,
        industry: industry || null,
        contractVehicles: JSON.stringify(contractVehicles || []),
        capabilityDescription: capabilityDescription || null,
        createdByUserId: req.user!.userId,
        updatedByUserId: req.user!.userId,
      },
    });
    // Companion WorkflowClient: every CRM Entity with type 'Client' should
    // have a matching WorkflowClient so initiatives for that client can be
    // managed in the workflow tool. Soft-link via WorkflowClient.clientId.
    if (entity.entityType === 'Client') {
      try {
        // Checking clientId alone never matched here — the entity is brand new,
        // so nothing can link to it yet. A second CRM client with an existing
        // name would therefore mint a second workflow client and leave two
        // identical entries in the "Viewing" switcher. Skip the mirror on any
        // conflict and leave a breadcrumb; the CRM entity is still created, and
        // an admin can link or rename it in the workflow tool.
        const conflict = await findClientConflict(entity.name, entity.id);
        if (conflict) {
          console.warn(
            `[createEntity] skipped WorkflowClient mirror for "${entity.name}" (${entity.id}): ${conflict}`
          );
        } else {
          await prisma.workflowClient.create({
            data: { name: entity.name.trim(), clientId: entity.id },
          });
        }
      } catch (mirrorErr) {
        console.error('[createEntity] WorkflowClient mirror failed:', mirrorErr);
        // Non-fatal — the CRM entity was still created.
      }
    }

    return res.status(201).json(parseEntityArrayFields(entity));
  } catch (err) {
    return res.status(500).json({ error: 'Server error' });
  }
}

export async function updateEntity(req: AuthRequest, res: Response) {
  const { id } = req.params;
  const data = req.body;

  const jsonFields = ['tags', 'committee', 'subcommittee', 'contractVehicles'];
  const updateData: any = { updatedByUserId: req.user!.userId };

  for (const [key, value] of Object.entries(data)) {
    if (jsonFields.includes(key) && Array.isArray(value)) {
      updateData[key] = JSON.stringify(value);
    } else if (value !== undefined) {
      updateData[key] = value;
    }
  }

  try {
    const before = await prisma.entity.findUnique({ where: { id } });
    if (!before || before.deletedAt) return res.status(404).json({ error: 'Not found' });
    const entity = await prisma.entity.update({ where: { id }, data: updateData });
    await logUpdate({
      entityType: 'Entity',
      id,
      userId: req.user?.userId || null,
      before: before as unknown as Record<string, unknown>,
      after: entity as unknown as Record<string, unknown>,
    });
    return res.json(parseEntityArrayFields(entity));
  } catch (err) {
    return res.status(500).json({ error: 'Server error' });
  }
}

export async function deleteEntity(req: AuthRequest, res: Response) {
  const { id } = req.params;
  try {
    const existing = await prisma.entity.findUnique({ where: { id } });
    if (!existing || existing.deletedAt) return res.status(404).json({ error: 'Not found' });
    await softDelete({
      modelName: 'entity',
      entityType: 'Entity',
      id,
      userId: req.user?.userId || null,
      snapshot: existing as unknown as Record<string, unknown>,
    });
    return res.json({ message: 'Entity moved to recycle bin' });
  } catch (err) {
    console.error('[deleteEntity]', err);
    return res.status(500).json({ error: 'Server error' });
  }
}

/**
 * One-time backfill: every CRM Entity with entityType='Client' should have
 * its own name in its tags array. Idempotent.
 */
export async function backfillClientSelfTags(_req: AuthRequest, res: Response) {
  try {
    const clients = await prisma.entity.findMany({
      where: { entityType: 'Client' },
      select: { id: true, name: true, tags: true },
    });
    let updated = 0;
    for (const c of clients) {
      const current: string[] = JSON.parse(c.tags || '[]');
      if (current.some(t => t.toLowerCase() === c.name.toLowerCase())) continue;
      const next = [...current, c.name];
      await prisma.entity.update({
        where: { id: c.id },
        data: { tags: JSON.stringify(next) },
      });
      updated++;
    }
    return res.json({ updated, scanned: clients.length });
  } catch (err) {
    console.error('[backfillClientSelfTags]', err);
    return res.status(500).json({ error: 'Server error' });
  }
}

export async function getEntityContacts(req: AuthRequest, res: Response) {
  const { id } = req.params;
  try {
    if (await clientBlocksEntity(req, id)) return res.json([]);
    const scope = await getClientScope(req);
    const where: any = { entityId: id };
    if (scope) where.AND = [{ OR: contactScope(scope) }];
    const contacts = await prisma.contact.findMany({
      where,
      orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }],
    });
    return res.json(contacts.map(c => ({
      ...c,
      tags: JSON.parse(c.tags || '[]'),
      issuePortfolios: JSON.parse((c as any).issuePortfolios || '[]'),
    })));
  } catch (err) {
    return res.status(500).json({ error: 'Server error' });
  }
}

export async function getEntityInitiatives(req: AuthRequest, res: Response) {
  const { id } = req.params;
  try {
    if (await clientBlocksEntity(req, id)) return res.json([]);
    const scope = await getClientScope(req);
    const primaryWhere: any = scope
      ? { AND: [{ primaryEntityId: id }, { OR: initiativeScope(scope) }] }
      : { primaryEntityId: id };
    const linkedWhere: any = scope
      ? { entityId: id, initiative: { OR: initiativeScope(scope) } }
      : { entityId: id };
    const [primary, linked] = await Promise.all([
      prisma.initiative.findMany({
        where: primaryWhere,
        include: { _count: { select: { contacts: true } } },
      }),
      prisma.initiativeEntity.findMany({
        where: linkedWhere,
        include: {
          initiative: { include: { _count: { select: { contacts: true } } } },
        },
      }),
    ]);
    const linkedInitiatives = linked.map(l => ({ ...l.initiative, relationshipNote: l.relationshipNote }));
    const all = [...primary, ...linkedInitiatives.filter(l => !primary.find(p => p.id === l.id))];
    return res.json(all);
  } catch (err) {
    return res.status(500).json({ error: 'Server error' });
  }
}

export async function getEntityInteractions(req: AuthRequest, res: Response) {
  const { id } = req.params;
  try {
    if (await clientBlocksEntity(req, id)) return res.json([]);
    const scope = await getClientScope(req);
    const where: any = {
      deletedAt: null,
      OR: [
        { entityId: id },
        { contacts: { some: { contact: { entityId: id } } } },
      ],
    };
    if (scope) where.AND = [{ OR: interactionScope(scope) }];
    const interactions = await prisma.interaction.findMany({
      where,
      include: {
        contacts: { include: { contact: { select: { id: true, firstName: true, lastName: true } } } },
        initiative: { select: { id: true, title: true } },
        _count: { select: { attachments: true } },
      },
      orderBy: { date: 'desc' },
    });
    return res.json(interactions);
  } catch (err) {
    return res.status(500).json({ error: 'Server error' });
  }
}
