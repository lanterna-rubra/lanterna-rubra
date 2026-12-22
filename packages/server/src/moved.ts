/**
 * The settings that were variables of the environment and are fields of the control repo's
 * `lanterna-rubra.yml`: what an organization decides is written and reviewed there. The
 * variables are not read. A process that is given one does not start, and is told the field.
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

/** What is wrong with a process that was given such a variable, whatever its value. */
export function movedProblem(variable: MovedVariable): string {
  return `${variable}: no longer read. This setting is ${MOVED_SETTINGS[variable]} in the control repo's lanterna-rubra.yml: write it there, and take the variable out.`;
}
