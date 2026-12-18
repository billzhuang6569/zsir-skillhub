# Server compatibility contracts

These additions are opt-in. Existing request defaults and response shapes remain available.

- `/health` and `/ready` expose `capabilities: string[]`. Official instances advertise
  `marketplace.presence-delta.v1`, `marketplace.category-counts.v1`, and
  `marketplace.install-intent-handoff.v1`. Both profiles advertise
  `skills.formal-version-limits.v1` and `library.receipt-pages.v1`.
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

These contracts require server-side validation and PostgreSQL tests; they do not
claim desktop, CLI, or production acceptance.
