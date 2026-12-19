# Firestore Security Specification — Product Database Clone

## Architecture & Tenant Isolation
Every workspace record is strictly isolated under `/users/{userId}/...`, where `{userId}` MUST equal `request.auth.uid`. Every document also stores an immutable `ownerId` field matching `userId`. All writes require a verified Google account (`request.auth.token.email_verified == true`) and server-verified timestamps (`request.time`).

## Data Invariants
1. **Default Deny**: Any unmatched path (including `/test/connection` and root collections) denies all reads and writes.
2. **Strict Tenant Ownership**: A user may only `get` or `list` documents under `/users/{request.auth.uid}/...`; cross-user `get`, `list`, `create`, `update`, and `delete` are denied.
3. **Immutable Ownership & Timestamps**: `ownerId` and `createdAt` are set once on create (`ownerId == userId`, `createdAt == request.time`, `updatedAt == request.time`) and cannot change on update.
4. **Immutable Imported Records**: `repairs` and `replacements` are append-only (`allow update: if false; allow delete: if false;`).
5. **Action-Scoped Activation Updates**: `activations` documents allow updates ONLY to `matched_repair_id`, `matched_repair`, `activation_slot`, `repair_slot`, `age_slot`, and `updatedAt` — source activation columns, `seqId`, `ownerId`, and `createdAt` are strictly immutable.
6. **Strict Schema Enforcement**: Every document create enforces exact `hasAll` and `hasOnly` key sets, strict primitive types, enum membership (`phoneType` in `['Feature Phone', 'Smart Phone']`), calendar date format (`^\d{4}-\d{2}-\d{2}$`), numeric bounds (`seqId >= 1`, `source_row in 2..1048576`), and explicit `.size()` bounds on every string and list.
7. **No Unauthenticated or Unverified Writes**: Unauthenticated users and users without `email_verified == true` cannot write any document.

## The Dirty Dozen — Required Security Denials
1. **Unauthenticated read**: Unauthenticated client attempts `get` or `list` on `/users/alice/repairs`. -> MUST DENY.
2. **Cross-tenant read/list**: Authenticated user `bob` attempts `get` or `list` on `/users/alice/activations`. -> MUST DENY.
3. **Identity spoofing on create**: Authenticated user `alice` creates `/users/alice/repairs/imp_1` with `ownerId: "bob"`. -> MUST DENY.
4. **Unverified email write**: Authenticated user `alice` with `email_verified: false` attempts to write `/users/alice/meta/workflow`. -> MUST DENY.
5. **Extra/shadow field injection**: `alice` creates `/users/alice/releaseDates/rel_1` with extra key `isAdmin: true`. -> MUST DENY.
6. **Timestamp spoofing**: `alice` creates `/users/alice/meta/workspace` with backdated `createdAt` (`createdAt != request.time`). -> MUST DENY.
7. **Immutable source tampering on activation update**: `alice` updates `barcode_1` or `seqId` on `/users/alice/activations/imp_1`. -> MUST DENY.
8. **Immutable repair mutation**: `alice` attempts to update `/users/alice/repairs/imp_1`. -> MUST DENY.
9. **Unauthorized deletion**: `alice` attempts to delete `/users/alice/repairs/imp_1` or `/users/alice/meta/workspace`. -> MUST DENY.
10. **Invalid enum / date poisoning**: `alice` creates `/users/alice/releaseDates/rel_1` with `phoneType: "Tablet"` or `releaseDate: "not-a-date"`. -> MUST DENY.
11. **Oversized string DoS**: `alice` creates `/users/alice/meta/workflow` with `filters.model` > 120 chars or `models` list > 1000 items. -> MUST DENY.
12. **Invalid document ID / catch-all probe**: `alice` attempts to write `/users/alice/repairs/bad$id` or read `/test/connection` or `/users/alice/unknown/doc`. -> MUST DENY.
