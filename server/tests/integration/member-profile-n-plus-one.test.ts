/**
 * Regression guard for issue #4673: N+1 DB queries in bulk agent PUT/POST.
 *
 * Before the fix, each new agent in a bulk PUT triggered a separate
 * SELECT against organization_domains with the same orgId. This test
 * asserts that only one domain lookup occurs regardless of agent count.
 */

// vi.mock is hoisted by Vitest before imports — auth stub must come first.
vi.mock('../../src/middleware/auth.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/middleware/auth.js')>(
    '../../src/middleware/auth.js'
  );
  return {
    ...actual,
    requireAuth: (_req: any, _res: any, next: any) => next(),
    requireAdmin: (_req: any, _res: any, next: any) => next(),
  };
});

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import type { Pool } from 'pg';
import { initializeDatabase, closeDatabase } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { MemberDatabase } from '../../src/db/member-db.js';
import { BrandDatabase } from '../../src/db/brand-db.js';
import { OrganizationDatabase } from '../../src/db/organization-db.js';
import { createMemberProfileRouter } from '../../src/routes/member-profiles.js';

const TEST_PREFIX = 'org_n1';

describe('N+1 regression: bulk PUT agent hostname verification', () => {
  let pool: Pool;
  let app: express.Application;
  let memberDb: MemberDatabase;
  let brandDb: BrandDatabase;
  let orgDb: OrganizationDatabase;

  beforeAll(async () => {
    pool = initializeDatabase({
      connectionString:
        process.env.DATABASE_URL || 'postgresql://adcp:localdev@localhost:5432/adcp_registry',
      max: 5,
    });
    await runMigrations();

    memberDb = new MemberDatabase();
    brandDb = new BrandDatabase();
    orgDb = new OrganizationDatabase();

    let currentUserId = 'user_n1';
    let currentOrgId: string | null = null;

    const fakeWorkos = {
      userManagement: {
        listOrganizationMemberships: async () => ({
          data: currentOrgId
            ? [{ organizationId: currentOrgId, userId: currentUserId, status: 'active' }]
            : [],
        }),
      },
      organizations: {
        getOrganization: async (orgId: string) => ({ id: orgId, name: `Org ${orgId}` }),
      },
    } as any;

    app = express();
    app.use(express.json());

    (app as any).setCurrentUser = (id: string, orgId?: string | null) => {
      currentUserId = id;
      currentOrgId = orgId ?? null;
    };
    app.use((req, _res, next) => {
      (req as any).user = {
        id: currentUserId,
        email: `${currentUserId}@example.com`,
        firstName: 'Test',
        lastName: 'User',
      };
      next();
    });

    app.use(
      '/api/me/member-profile',
      createMemberProfileRouter({
        workos: fakeWorkos,
        memberDb,
        brandDb,
        orgDb,
        invalidateMemberContextCache: () => {},
      }),
    );
  });

  afterAll(async () => {
    for (const table of [
      'organization_domains',
      'member_profiles',
      'organization_memberships',
    ]) {
      await pool.query(
        `DELETE FROM ${table} WHERE workos_organization_id LIKE $1`,
        [`${TEST_PREFIX}%`],
      );
    }
    await pool.query(
      `DELETE FROM users WHERE primary_organization_id LIKE $1`,
      [`${TEST_PREFIX}%`],
    );
    await pool.query(
      `DELETE FROM organizations WHERE workos_organization_id LIKE $1`,
      [`${TEST_PREFIX}%`],
    );
    await closeDatabase();
  });

  it('issues exactly one organization_domains query for a bulk PUT with three new agents', async () => {
    const orgId = `${TEST_PREFIX}_bulk_put`;
    const userId = `${TEST_PREFIX}_user`;
    const domain = 'n1-bulk-put.n1test.local';

    await pool.query(
      `INSERT INTO organizations (
         workos_organization_id, name, is_personal, membership_tier,
         subscription_status, subscription_amount, subscription_interval,
         created_at, updated_at
       ) VALUES ($1, $2, true, $3, $4, $5, $6, NOW(), NOW())
       ON CONFLICT (workos_organization_id) DO UPDATE SET
         membership_tier = EXCLUDED.membership_tier,
         subscription_status = EXCLUDED.subscription_status,
         subscription_amount = EXCLUDED.subscription_amount,
         subscription_interval = EXCLUDED.subscription_interval`,
      [orgId, `Test Org ${orgId}`, 'individual_professional', 'active', 25000, 'year'],
    );

    await pool.query(
      `INSERT INTO organization_domains
         (workos_organization_id, domain, verified, is_primary, source, created_at, updated_at)
       VALUES ($1, $2, true, true, 'workos', NOW(), NOW())
       ON CONFLICT (domain) DO UPDATE SET
         workos_organization_id = EXCLUDED.workos_organization_id,
         verified = true, is_primary = true, source = 'workos'`,
      [orgId, domain],
    );

    await pool.query(
      `INSERT INTO users (workos_user_id, email, primary_organization_id, created_at, updated_at)
       VALUES ($1, $2, $3, NOW(), NOW())
       ON CONFLICT (workos_user_id) DO UPDATE SET primary_organization_id = EXCLUDED.primary_organization_id`,
      [userId, `${userId}@example.com`, orgId],
    );
    await pool.query(
      `INSERT INTO organization_memberships
         (workos_user_id, workos_organization_id, role, email, created_at, updated_at)
       VALUES ($1, $2, 'admin', $3, NOW(), NOW())
       ON CONFLICT (workos_user_id, workos_organization_id) DO NOTHING`,
      [userId, orgId, `${userId}@example.com`],
    );

    // Empty profile so all agents in the PUT are new (none grandfathered).
    await memberDb.createProfile({
      workos_organization_id: orgId,
      display_name: 'N+1 Test Org',
      slug: 'n1-bulk-put',
      is_public: true,
      agents: [],
    });

    const querySpy = vi.spyOn(pool as any, 'query');

    (app as any).setCurrentUser(userId, orgId);
    const res = await request(app)
      .put('/api/me/member-profile')
      .send({
        agents: [
          { url: `https://agent1.${domain}/mcp` },
          { url: `https://agent2.${domain}/mcp` },
          { url: `https://agent3.${domain}/mcp` },
        ],
      });

    expect(res.status).toBe(200);

    const domainLookups = querySpy.mock.calls.filter(([q]) => {
      const text = typeof q === 'string' ? q : (q as any)?.text ?? '';
      return typeof text === 'string' && text.includes('organization_domains');
    });

    // Before fix: 3 (one per agent — the N+1). After fix: 1.
    expect(domainLookups).toHaveLength(1);

    querySpy.mockRestore();
  });
});
