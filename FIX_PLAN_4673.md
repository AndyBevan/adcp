# Plan: Fix N+1 DB queries in bulk agent PUT/POST (issue #4673)

## Context

`verifyAgentHostname(orgId, agentUrl)` runs `SELECT domain FROM organization_domains WHERE workos_organization_id = $1 AND verified = true` on every call. In the bulk PUT and bulk POST handlers in `member-profiles.ts`, this is called inside a per-agent loop — always with the same `targetOrgId`. With N new agents, you get N identical DB queries for the same data.

The fix is to lift the domain lookup out of the loop: fetch once, then run the hostname-matching logic (which is pure) against the cached result.

---

## Step 1 — Write a failing test that documents the N+1

**New file:** `server/tests/integration/member-profile-n-plus-one.test.ts`

Pattern: follow `agent-visibility-e2e.test.ts` exactly.
- `vi.mock('../../src/middleware/auth.js', ...)` — stub `requireAuth`/`requireAdmin` as pass-through
- `initializeDatabase` + `runMigrations` in `beforeAll`
- Real Postgres, `supertest` for HTTP
- `createMemberProfileRouter({ workos: fakeWorkos, memberDb, brandDb, orgDb, invalidateMemberContextCache: () => {} })`

**Test scenario:**
1. Seed org with `membership_tier = 'individual_professional'`
2. Seed one verified domain (e.g. `n1test.example`)
3. Provision user + org membership rows
4. Create an empty member profile
5. Spy on `pool.query` via `vi.spyOn(pool as any, 'query')`
6. `PUT /api/me/member-profile` with 3 new agent URLs on that domain
7. Count spy calls whose SQL text includes `'organization_domains'`

**Assertion (desired / post-fix behavior):**
```typescript
const domainLookups = querySpy.mock.calls.filter(([q]) =>
  (typeof q === 'string' ? q : q?.text ?? '').includes('organization_domains')
);
expect(domainLookups).toHaveLength(1); // one lookup regardless of agent count
```

This test **fails before the fix** (it finds 3 calls, not 1), confirming the N+1. After the fix it passes and acts as a regression guard.

**Cleanup in `afterAll`:** delete rows `WHERE workos_organization_id LIKE 'org_n1_%'`; call `closeDatabase()`.

---

## Step 2 — Refactor `agent-hostname-verification.ts`

**File:** `server/src/services/agent-hostname-verification.ts`

Extract and export two new functions:

```typescript
// New: DB lookup only — exported for bulk callers
export async function lookupVerifiedDomains(orgId: string): Promise<string[]> {
  const pool = getPool();
  const r = await pool.query<{ domain: string }>(
    `SELECT domain FROM organization_domains
     WHERE workos_organization_id = $1 AND verified = true`,
    [orgId],
  );
  return r.rows.map((row) => row.domain.toLowerCase());
}

// New: pure hostname check against pre-fetched domains
export function checkAgentHostname(
  agentUrl: string,
  verifiedDomains: string[],
): AgentHostnameVerification { /* ... existing matching logic ... */ }
```

Rewrite `verifyAgentHostname` to compose them:
```typescript
export async function verifyAgentHostname(orgId, agentUrl) {
  // parse hostname (unchanged)
  const verifiedDomains = await lookupVerifiedDomains(orgId);
  return checkAgentHostname(agentUrl, verifiedDomains);
}
```

All existing callers (`member-agents.ts`, `member-tools.ts`, single-agent paths in `member-profiles.ts`) continue to work unchanged.

---

## Step 3 — Update bulk loops in `member-profiles.ts`

**File:** `server/src/routes/member-profiles.ts`

Two sites to fix:

**Bulk POST (~line 975):** before the per-agent `for` loop, add:
```typescript
const verifiedDomains = await lookupVerifiedDomains(targetOrgId);
```
Inside the loop, replace:
```typescript
const verification = await verifyAgentHostname(targetOrgId, agentUrl);
```
with:
```typescript
const verification = checkAgentHostname(agentUrl, verifiedDomains);
```

**Bulk PUT (~line 1284):** same change — `lookupVerifiedDomains` once before loop, `checkAgentHostname` inside.

Add `lookupVerifiedDomains` and `checkAgentHostname` to the import from `agent-hostname-verification.js`.

---

## Verification

1. Run the new test — it should **fail** before Step 2/3 (3 domain queries observed, not 1).
2. Apply Steps 2 and 3.
3. Run the new test — it should **pass** (1 domain query for 3 agents).
4. Run the existing `agent-hostname-verification.test.ts` — all existing tests should still pass (no regressions).
5. Run `agent-visibility-e2e.test.ts` to confirm bulk PUT still works end-to-end.

```bash
cd server
npx vitest run tests/integration/member-profile-n-plus-one.test.ts
npx vitest run tests/integration/agent-hostname-verification.test.ts
npx vitest run tests/integration/agent-visibility-e2e.test.ts
```
