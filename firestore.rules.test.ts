/**
 * Phase 0 Security Rules Test Specification for Product Database Clone.
 * Maps the 12 Dirty Dozen attack payloads and positive owner workflows
 * against firestore.rules.
 */

export interface SecurityTestCase {
  id: string;
  description: string;
  actor: { uid: string; emailVerified: boolean } | null;
  operation: "get" | "list" | "create" | "update" | "delete";
  path: string;
  expected: "ALLOW" | "DENY";
  payloadNote: string;
}

export const securityTestCases: SecurityTestCase[] = [
  {
    id: "D01-unauth-read",
    description: "Unauthenticated user cannot list or read repair records",
    actor: null,
    operation: "list",
    path: "/users/alice/repairs",
    expected: "DENY",
    payloadNote: "No auth token",
  },
  {
    id: "D02-cross-tenant-list",
    description: "Signed-in user bob cannot list alice activations",
    actor: { uid: "bob", emailVerified: true },
    operation: "list",
    path: "/users/alice/activations",
    expected: "DENY",
    payloadNote: "uid bob !== path userId alice",
  },
  {
    id: "D03-identity-spoofing",
    description: "User alice cannot create a repair doc with ownerId set to bob",
    actor: { uid: "alice", emailVerified: true },
    operation: "create",
    path: "/users/alice/repairs/imp_abc_2",
    expected: "DENY",
    payloadNote: "request.resource.data.ownerId = 'bob'",
  },
  {
    id: "D04-unverified-email-write",
    description: "User with email_verified=false cannot write workflow settings",
    actor: { uid: "alice", emailVerified: false },
    operation: "create",
    path: "/users/alice/meta/workflow",
    expected: "DENY",
    payloadNote: "request.auth.token.email_verified == false",
  },
  {
    id: "D05-extra-key-injection",
    description: "Reject unknown keys such as isAdmin on ModelReleaseDate",
    actor: { uid: "alice", emailVerified: true },
    operation: "create",
    path: "/users/alice/releaseDates/rel_test",
    expected: "DENY",
    payloadNote: "Extra field isAdmin: true violates hasOnly",
  },
  {
    id: "D06-timestamp-spoofing",
    description: "Reject forged createdAt timestamp != request.time",
    actor: { uid: "alice", emailVerified: true },
    operation: "create",
    path: "/users/alice/meta/workspace",
    expected: "DENY",
    payloadNote: "Client-supplied past timestamp instead of serverTimestamp()",
  },
  {
    id: "D07-activation-source-tampering",
    description: "Reject updating immutable activation fields (barcode_1, seqId)",
    actor: { uid: "alice", emailVerified: true },
    operation: "update",
    path: "/users/alice/activations/imp_abc_2",
    expected: "DENY",
    payloadNote: "Update modifies barcode_1 outside merge/slot allowlist",
  },
  {
    id: "D08-repair-mutation",
    description: "Reject any update to append-only RepairRecord",
    actor: { uid: "alice", emailVerified: true },
    operation: "update",
    path: "/users/alice/repairs/imp_abc_2",
    expected: "DENY",
    payloadNote: "Repairs are immutable once imported",
  },
  {
    id: "D09-unauthorized-delete",
    description: "Reject deletion of workspace records or meta documents",
    actor: { uid: "alice", emailVerified: true },
    operation: "delete",
    path: "/users/alice/repairs/imp_abc_2",
    expected: "DENY",
    payloadNote: "Delete is disabled across all workspace collections",
  },
  {
    id: "D10-enum-and-date-poisoning",
    description: "Reject invalid phoneType enum or non-ISO releaseDate",
    actor: { uid: "alice", emailVerified: true },
    operation: "create",
    path: "/users/alice/releaseDates/rel_bad",
    expected: "DENY",
    payloadNote: "phoneType: 'Tablet', releaseDate: '2025/01/01'",
  },
  {
    id: "D11-oversized-string-dos",
    description: "Reject workflow filter > 120 chars or models list > 1000 items",
    actor: { uid: "alice", emailVerified: true },
    operation: "update",
    path: "/users/alice/meta/workflow",
    expected: "DENY",
    payloadNote: "filters.model.size() == 500",
  },
  {
    id: "D12-invalid-id-and-catchall",
    description: "Reject invalid doc IDs and unmatched paths including /test/connection",
    actor: { uid: "alice", emailVerified: true },
    operation: "get",
    path: "/test/connection",
    expected: "DENY",
    payloadNote: "Default catch-all deny rule",
  },
  {
    id: "P01-owner-create-release-date",
    description: "Verified owner can create valid ModelReleaseDate",
    actor: { uid: "alice", emailVerified: true },
    operation: "create",
    path: "/users/alice/releaseDates/rel_m1",
    expected: "ALLOW",
    payloadNote: "Valid schema, ownerId == alice, serverTimestamp()",
  },
  {
    id: "P02-owner-merge-and-slots-update",
    description: "Verified owner can update matched_repair and slot fields on ActivationRecord",
    actor: { uid: "alice", emailVerified: true },
    operation: "update",
    path: "/users/alice/activations/imp_abc_2",
    expected: "ALLOW",
    payloadNote: "affectedKeys().hasOnly(['matched_repair_id','matched_repair','activation_slot','repair_slot','age_slot','updatedAt'])",
  },
];
