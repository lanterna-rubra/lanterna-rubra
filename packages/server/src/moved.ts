import type { Configuration } from "@lanterna-rubra/declarative";

/**
 * The settings that were variables of the environment and are now fields of the control repo's
 * `lanterna-rubra.yml`: what an organization decides is written and reviewed there. Until 1.0
 * a variable still holds where the file does not have the field; from 1.0 it is not read.
 */
export const MOVED_SETTINGS = {
  LR_PROVIDER_POINTS_PER_MINUTE: "connections[].pacePerMinute",
  LR_AZURE_DEVOPS_REQUESTS_PER_MINUTE: "connections[].pacePerMinute",
  LR_WRITE_REQUESTS_PER_MINUTE: "remediation.requestsPerMinute",
  LR_WRITE_REQUESTS_PER_HOUR: "remediation.requestsPerHour",
  LR_SIGNIN_USERS: "access.signIn.users",
  LR_SIGNIN_ORG_MEMBERS: "access.signIn.organizationMembers",
  LR_SESSION_IDLE_MINUTES: "access.session.idleMinutes",
  LR_SESSION_MAX_HOURS: "access.session.maxHours",
  LR_BADGES: "access.badges",
} as const;

export type MovedVariable = keyof typeof MOVED_SETTINGS;

/** Whether the file has the field a variable became. For a pace: on every connection of that provider, and there is one. */
export function fileHas(config: Configuration, variable: MovedVariable): boolean {
  const paced = (provider: string) => {
    const connections = config.connections.filter((connection) => connection.provider === provider);
    return connections.length > 0 && connections.every((connection) => connection.pacePerMinute !== undefined);
  };
  switch (variable) {
    case "LR_PROVIDER_POINTS_PER_MINUTE":
      return paced("github");
    case "LR_AZURE_DEVOPS_REQUESTS_PER_MINUTE":
      return paced("azure-devops");
    case "LR_WRITE_REQUESTS_PER_MINUTE":
      return config.remediation.requestsPerMinute !== undefined;
    case "LR_WRITE_REQUESTS_PER_HOUR":
      return config.remediation.requestsPerHour !== undefined;
    case "LR_SIGNIN_USERS":
      return config.access.signIn.users !== undefined;
    case "LR_SIGNIN_ORG_MEMBERS":
      return config.access.signIn.organizationMembers !== undefined;
    case "LR_SESSION_IDLE_MINUTES":
      return config.access.session.idleMinutes !== undefined;
    case "LR_SESSION_MAX_HOURS":
      return config.access.session.maxHours !== undefined;
    case "LR_BADGES":
      return config.access.badges !== undefined;
  }
}

/**
 * What a process says at start of each such variable it was given: where the setting is now,
 * and whether the variable still decides anything — by the configuration a run last read, where
 * there is one.
 */
export function movedWarnings(given: readonly MovedVariable[], config: Configuration | undefined): string[] {
  return given.map((variable) => {
    const field = MOVED_SETTINGS[variable];
    return config !== undefined && fileHas(config, variable)
      ? `${variable} is set, and not used: the control repo's lanterna-rubra.yml has ${field}, which holds. Take the variable out; from 1.0 a process that is given it does not start.`
      : `${variable} is set. This setting is now ${field} in the control repo's lanterna-rubra.yml; the variable holds until the file has the field. Move it there; from 1.0 a process that is given the variable does not start.`;
  });
}
