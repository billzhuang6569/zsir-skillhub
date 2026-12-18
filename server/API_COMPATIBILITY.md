# Server compatibility contracts

These additions are opt-in. Existing request defaults and response shapes remain available.

- `/health` and `/ready` expose `capabilities: string[]`. Official instances advertise
  `marketplace.presence-delta.v1`, `marketplace.category-counts.v1`, and
  `marketplace.install-intent-handoff.v1`. Both profiles advertise
  `skills.formal-version-limits.v1` and `library.receipt-pages.v1`.
- `teams.skill-share-pinned.v1` is available on both profiles.
  `GET /api/skills/:id/share-state/:teamId` reads the author's current team
  membership and share as `{ shared, versionId, version, shareRevision, membershipId }`.
  A legacy unpinned share returns `shared: true` with a null version ID.
  `GET /api/teams` also returns the caller's membership ID for each team.
  - `POST /api/skills/:id/shares/pinned` accepts
    `{ teamId, versionId, expectedShareRevision, membershipId, clientOperationId }`.
    The first successful pin returns 201. A current pin of the same UUID
    returns 200. A changed revision, membership, or different existing pin
    returns 409. Resuming after a conflict requires fresh user confirmation.
  - `PUT /api/skills/:id/shares/pinned/:teamId` additionally requires
    `expectedVersionId` (UUID or null) and accepts `mergedProposalIds`.
    Clients send confirmation fields only to these capability-gated routes.
  - Mutations with an operation ID return the historical `receipt` and current
    `current` share state separately. Recheck both after a lost response.
    A recorded rejection returns its original HTTP status and machine code.
    Receipt queries use `GET /api/operations/share.pin/:id` or
    `GET /api/operations/share.push/:id`. A pending claim returns 409 with
    `Retry-After`; a reused ID with a different intent returns
    `OPERATION_DIGEST_MISMATCH`.
  - The legacy push route accepts a CLI `clientOperationId`, retains
    `expectedVersionId` and binds the receipt to the sorted proposal set.
    Legacy requests use the first Server-observed share revision and
    membership ID, including across lease renewal. Changes before the request
    first reaches a compatible Server can only be detected using the legacy
    `expectedVersionId`. The pinned route also protects the time between
    client confirmation and the first request. All writes advance the same
    revision.
  - A verified dependency snapshot for a historical version remains attached
    to that version across team pushes, for authorized members who acquired it.
- Both profiles match desktop releases by exact target and architecture in the
  current manifest. From v0.36.3 the official manifest contains `darwin/aarch64`,
  `darwin/x86_64` and `windows/x86_64`. Older four-entry manifests remain readable.
  Official-only Admin `GET /api/admin/v1/releases` lists the declared entries only.
  - `GET /api/app-updates/:target/:arch/:currentVersion` returns 200 with signed
    updater metadata only for a newer matching release. A missing match or a
    current or newer client gets 204, with no fallback to a historical release.
  - `GET /api/app-releases/latest` returns 200 with one matching installer.
    `GET /api/app-releases/latest/download` records the download start and returns
    307 to that installer. Both default to macOS Apple Silicon. Omitting only
    `arch` for `target=windows` selects x64. `latest/dmg` selects Apple Silicon.
  - With the three-entry manifest, Windows ARM64 update checks and both latest
    endpoints with `?target=windows&arch=aarch64` return an empty 204 with
    `Cache-Control: no-store`, no Location and no download count. Clients must
    handle 204 before parsing JSON. A missing manifest also returns 204, while
    an invalid manifest returns 503.
- `POST /api/marketplace/presence/sync`: `{ deviceId, activeListingIds, mode?: "snapshot" | "delta", removedListingIds?: string[] }`.
  Each ID array permits up to 500 UUIDs. Default `snapshot` replaces the device's
  complete presence; `delta` changes only explicitly supplied IDs. IDs cannot be
  both active and removed. A large library sends incremental additions/removals
  in chunks, including explicit removals during reconciliation. There is no
  batch-end operation and an interrupted upload never deactivates absent IDs.
  In delta mode, the response `{ activeListingIds, syncedAt }` contains the
  complete active set for that device after this transaction, sorted by ID.
  The 500 limit applies to each request array, not the response; it may contain
  more than 500 IDs. This also permits reconciliation on the first delta call
  without trusting a locally persisted prior snapshot. Snapshot responses keep
  the existing validated IDs from the complete request.
  Clients must check `marketplace.presence-delta.v1` first: older servers ignore
  extra fields and would interpret a delta as a complete snapshot. Without the
  capability, libraries above 500 must skip this optional statistic.
- `POST /api/marketplace/:skillId/install-intents` optionally accepts `intentId`
  to reuse a web intent without incrementing click counts. The ID must belong to
  the path Skill and, when already bound, the current user. A missing ID returns
  404 so old links can fall back to the existing idempotency-key creation.
- `PATCH /api/marketplace/install-intents/:id`: `{ status, listingSkillId?: UUID }`.
  New clients send the listing ID and reuse the web intent ID directly. A wrong
  listing returns 409 and a wrong user returns 403. Anonymous web intent IDs are
  unguessable handoff capabilities and bind to the first authenticated completer.
  Completed intents cannot be downgraded by delayed failure/cancellation replies.
  Legacy clients may omit the listing ID and retain anonymous completion.
- `GET /api/skills/:id/versions?includeLimits=true` returns
  `{ versions: FormalVersion[], maxFormalVersions: number }`. Without the flag it
  returns the existing array. `SKILL_VERSION_LIMIT_REACHED` remains the stable
  409 code at both the preflight and locked quota checks.
- `GET /api/marketplace/category-counts` returns
  `{ total: number, categories: Array<{ name: string, count: number }> }`.
  Counts include only public approved, nondeleted, nonwithdrawn listings, use the
  managed category name when assigned and otherwise the submission category,
  and include enabled empty categories with zero. Unclassified listings count
  toward `total` only. These are whole-store counts, independent of list filters.
- `GET /api/library/:id/receipts?limit=500&cursor=<opaque>` supports `limit` 1–500.
  It retains `{ entryId, entryRevision, versionPolicy, versionHighWater,
  versionMappingDigest, receipts }` and adds `nextCursor: string | null`.
  `Receipt.label` remains `string | null`; null revisions do not allocate numbers.
  Pages sort by `createdAt ASC, id ASC`. The cursor binds the entry ID, revision,
  number high water and mapping digest. Any change returns 409 with
  `code: "RECEIPT_SNAPSHOT_CHANGED"`; discard all collected pages and start again.
  No `limit`/`cursor` retains the old complete response and `label ASC, id ASC`
  ordering, with no `nextCursor` field. `/api/library` remains a complete snapshot.
- `skills.avatar-selection.v1` enables the authenticated
  `/api/skill-avatars/selection` routes in both profiles and read modes.
  `GET /selection/:kind/:id` returns `avatarUrl`, `avatarStatus`,
  `avatarSource`, `selectionRevision` and `restorePending`.
  `POST /selection/upload` takes `clientOperationId`, the displayed
  `expectedRevision`, `target`, and the existing cropped `image` object.
  `POST /selection/reset` takes the same intent without the image. The target is
  `{kind: "author", skillId}` or
  `{kind: "entry", entryId, expectedRevision, expectedAuthorSkillId}`. The
  nested revision and nullable author ID describe the library entry at
  confirmation. The outer revision describes the avatar choice, starting at 0
  for targets without a manual choice. An active owned entry with an author
  binding uses the author's avatar choice.
  - A completed response includes `clientOperationId`, the immutable
    `resultRef` (including the applied or conflicting revision), and the
    latest `current` avatar display. A 202 response includes the pending lease
    and `Retry-After`. The same operation ID binds the exact original intent.
    Use `GET /api/operations/avatar.upload/:clientOperationId` or
    `GET /api/operations/avatar.reset/:clientOperationId` to reconcile a lost response.
    A 409 stale revision includes the current choice. A changed or deleted target,
    mismatched digest or expired receipt requires a fresh user confirmation.
  - If the generated default is unavailable, reset retains the current image
    while the selected job runs. A successful completion advances the revision
    again. A failed attempt keeps the prior image. The image can be replaced
    by a newer user selection while the job is running.
  - Legacy custom uploads and resets against an authored Skill or editable
    library entry use the same choice revision with a baseline captured by
    the Server. Device-only keys keep their existing API. Marketplace public
    views use the approved snapshot. Only unpublished, staged uploads
    whose receipt has conflicted or expired are eligible for automatic cleanup.
  - After an ambiguous Picem POST, the uploader can retry the same bytes with
    the same provider idempotency key. Picem asset reads and deletion require
    a known asset ID. When no ID is recovered, the Server retains the reservation
    and operation receipt for reconciliation and logs only an aggregate
    unresolved count. Cleanup skips records without a provider ID or storage key.

- Both profiles advertise `library.prepare-receipt-version.v1`. The product
  Bearer route `POST /api/library/:id/prepare-receipt-version` accepts
  `{ expectedRevision, expectedAuthorSkillId, versionReceiptId, label, cardSha256, contentHash, executablePaths }`.
  Send the confirmed entry revision and author binding, the exact numbered
  receipt ID and label, the receipt's stored ZIP digest, and the frozen
  snapshot's canonical content hash and sorted executable paths. The Server
  checks the stored ZIP bytes and reads declarations from that package.
  The response is `{ entryId, entryRevision, skillId, versionReceiptId, versionId, version, cardSha256 }`.
  201 creates a version and binds its receipt atomically. 200 reads back an
  exact existing binding while the entry and author Skill are active. Replay may
  return a later entry revision. The library receipt is the durable result.
  Use `GET /api/library/:id/receipts` to reconcile a lost response.
  - 409 codes include `ENTRY_CHANGED`, `ENTRY_DELETED`,
    `ENTRY_AUTHOR_UNAVAILABLE`, `VERSION_RECEIPT_MISMATCH`,
    `VERSION_PACKAGE_MISMATCH`, `VERSION_LABEL_CONFLICT`,
    `VERSION_OUT_OF_ORDER` and `SKILL_VERSION_LIMIT_REACHED`.
    Storage quota returns 413 `SKILL_STORAGE_LIMIT_REACHED`.
    Retry transient failures after reading the original receipt. A legacy
    publish may bind it to an equivalent ZIP with a different digest. Confirm the
    bound formal UUID, label and canonical content before treating that result as
    complete. Missing capability or route stops this workflow.
  - This endpoint prepares a version. A separate request controls team sharing.
    The legacy `POST /api/skills/:id/versions` contract still accepts its
    previous payload and exact replays. A reserved receipt that would move the
    author version backwards now returns 409 `VERSION_OUT_OF_ORDER`.

These contracts require server-side validation and PostgreSQL tests; they do not
claim desktop, CLI, or production acceptance.
