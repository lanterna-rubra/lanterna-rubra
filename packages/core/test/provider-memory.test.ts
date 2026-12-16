import { providerConformance } from "../src/conformance.ts";
import { MemoryProvider } from "../src/index.ts";

providerConformance("in-memory", async (estate) => {
  const provider = new MemoryProvider(estate.owner, {
    pageSize: 4,
    directory: { members: estate.members, teams: estate.teams },
    repositories: estate.repositories.map((repository) => ({
      name: repository.name,
      files: repository.files,
      archived: repository.archived,
      fork: repository.fork,
      empty: repository.empty,
      topics: repository.topics,
      properties: repository.properties,
      settings: {
        ...(repository.description ? { description: repository.description } : {}),
        ...(repository.protected ? { defaultBranch: { protected: true, requiredApprovals: 1 } } : {}),
      },
    })),
  });
  return {
    provider,
    push: (name, changes) => provider.push(name, changes),
    rename: (from, to) => provider.rename(from, to),
    remove: (name) => provider.remove(name),
  };
});
