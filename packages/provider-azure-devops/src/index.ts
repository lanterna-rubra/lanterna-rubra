export {
  API_VERSION,
  authorizationFor,
  AzureDevOpsClient,
  type AzureDevOpsClientOptions,
  type AzureDevOpsCredential,
  type AzureDevOpsResponse,
  personalAccessToken,
  RATE_RESOURCE,
} from "./client.ts";
export {
  appliesTo,
  branchOf,
  normalizeRepository,
  normalizeSettings,
  POLICY_TYPES,
  type PolicyConfiguration,
  type PolicyScope,
  type RepositoryItem,
} from "./inventory.ts";
export {
  AZURE_DEVOPS_TRAITS,
  AzureDevOpsProvider,
  type AzureDevOpsProviderOptions,
  contentClient,
  downloadRepository,
  isAzureDevOpsUrl,
  parseRepositoryReference,
  treeModes,
} from "./provider.ts";
export { repositoryPath, splitFullName } from "./names.ts";
export {
  AZURE_DEVOPS_RESOURCE,
  clientAssertion,
  type ServicePrincipalCredential,
  type ServicePrincipalOptions,
  servicePrincipal,
} from "./principal.ts";
export { AzureDevOpsWriter, pullOf, pullRequestsOf, selfOf, writeAccessOf } from "./writer.ts";
export { type EntryModes, type ExtractZipOptions, extractZip } from "./zip.ts";
