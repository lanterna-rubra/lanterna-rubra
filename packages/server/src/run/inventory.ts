import {
  directoryHash,
  exclusionReason,
  noOwners,
  providerMetadataAttributes,
  type ProviderRepository,
  repoDescriptorHash,
  repoInfoOf,
  type ScmProvider,
  type ScopeExclusions,
  settingsHash,
} from "@lanterna-rubra/core";
import { completeInventory, failInventory, type RepositoryUpsert, saveDirectory, upsertRepositories } from "@lanterna-rubra/store";

import type { ConnectionRef, CoreDeps } from "../deps.ts";

export interface InventoryResult {
  connectionId: string;
  repositories: number;
  inScope: number;
  deleted: number;
  /** API requests the sync made, by kind. */
  requests: Record<string, number>;
  /** Set when the listing could not be completed; the previous inventory was left in place. */
  error?: string;
  /** Set when members and teams could not be read; the previous directory was left in place. */
  directoryError?: string;
}

async function toUpsert(
  deps: CoreDeps,
  provider: ScmProvider,
  connection: ConnectionRef,
  repository: ProviderRepository,
  exclusions: ScopeExclusions,
): Promise<RepositoryUpsert> {
  const attributes = providerMetadataAttributes.resolve(repository, {
    id: connection.id,
    organization: connection.organization,
    project: connection.project,
  });
  const info = repoInfoOf(provider.id, repository, attributes);
  const row: RepositoryUpsert = {
    providerId: repository.id,
    name: repository.name,
    fullName: repository.fullName,
    url: repository.url,
    visibility: repository.visibility,
    archived: repository.archived,
    disabled: repository.disabled,
    empty: repository.empty,
    fork: repository.fork,
    topics: info.topics,
    languages: info.languages,
    attributes,
    settings: repository.settings as unknown as Record<string, unknown>,
    settingsHash: settingsHash(repository.settings),
    descriptorHash: repoDescriptorHash(info),
    excludedReason: exclusionReason(repository, exclusions),
    // Owners are not part of what a recipe sees, so they change no fingerprint.
    owners: await (deps.ownership ?? noOwners).resolve(repository, { id: connection.id, organization: connection.organization }),
  };
  if (repository.defaultBranch !== undefined) row.defaultBranch = repository.defaultBranch;
  if (repository.headSha !== undefined) row.headSha = repository.headSha;
  if (repository.createdAt !== undefined) row.createdAt = repository.createdAt;
  if (repository.pushedAt !== undefined) row.pushedAt = repository.pushedAt;
  return row;
}

function requestDelta(before: Record<string, number>, after: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [kind, count] of Object.entries(after)) {
    const delta = count - (before[kind] ?? 0);
    if (delta > 0) out[kind] = delta;
  }
  return out;
}

/**
 * Stage 2 of a run for one connection: list every repository with its settings, and take a
 * snapshot of the organization directory — head commits, settings and membership captured
 * together, so that the plan is computed from one picture.
 *
 * A listing that fails part way changes nothing that matters: rows seen so far are refreshed,
 * nothing is marked deleted, and the error is returned for the run record.
 */
export async function syncConnection(
  deps: CoreDeps,
  provider: ScmProvider,
  connection: ConnectionRef,
  exclusions: ScopeExclusions,
): Promise<InventoryResult> {
  const seenAt = new Date();
  const before = { ...provider.usage().requests };
  const result: InventoryResult = { connectionId: connection.id, repositories: 0, inScope: 0, deleted: 0, requests: {} };
  try {
    for await (const page of provider.listRepositories()) {
      const rows = await Promise.all(page.map((repository) => toUpsert(deps, provider, connection, repository, exclusions)));
      await upsertRepositories(deps.db, connection.id, rows, seenAt);
      result.repositories += rows.length;
      result.inScope += rows.filter((row) => row.excludedReason === null).length;
    }
    result.deleted = (await completeInventory(deps.db, connection.id, seenAt)).deleted;
  } catch (error) {
    result.error = (error as Error).message;
    await failInventory(deps.db, connection.id, result.error);
    deps.log.warn("inventory sync failed; the previous inventory stays in place", { connection: connection.id, error: result.error });
  }
  try {
    const directory = await provider.getDirectorySnapshot();
    await saveDirectory(deps.db, connection.id, directory, directoryHash(directory));
  } catch (error) {
    result.directoryError = (error as Error).message;
    deps.log.warn("directory sync failed; the previous snapshot stays in place", {
      connection: connection.id,
      error: result.directoryError,
    });
  }
  result.requests = requestDelta(before, provider.usage().requests);
  return result;
}

/** Refresh one repository, for a rescan. Returns false when the provider no longer has it. */
export async function syncRepository(
  deps: CoreDeps,
  provider: ScmProvider,
  connection: ConnectionRef,
  fullName: string,
  exclusions: ScopeExclusions,
): Promise<boolean> {
  const repository = await provider.getRepository(fullName);
  if (!repository) return false;
  await upsertRepositories(deps.db, connection.id, [await toUpsert(deps, provider, connection, repository, exclusions)], new Date());
  return true;
}
