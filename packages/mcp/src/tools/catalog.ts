import { registerCleanupTools } from "./cleanup";
import { registerRegistryAndDnsTools, registerSourceCredentialTools } from "./credentials";
import { registerEnvTools, registerStorageTools } from "./env";
import { registerAsyncExecTools, registerExecTools } from "./exec";
import { registerProjectAdminTools, registerProjectTools } from "./projects";
import { registerRunTools } from "./runs";
import { registerServerTools } from "./server";
import { registerUpdateTools } from "./update";

export const coreTools = [
  { name: "Projects", register: registerProjectTools },
  { name: "Deployments & runs", register: registerRunTools },
  { name: "Container commands", register: registerExecTools },
  { name: "Environment & cron", register: registerEnvTools },
  { name: "Source credentials", register: registerSourceCredentialTools },
];

export const advancedTools = [
  { name: "Project administration", register: registerProjectAdminTools },
  { name: "Long-running commands", register: registerAsyncExecTools },
  { name: "Volumes & files", register: registerStorageTools },
  { name: "Registry credentials & DNS", register: registerRegistryAndDnsTools },
  { name: "Server & observability", register: registerServerTools },
  { name: "Self-update", register: registerUpdateTools },
  { name: "Cleanup", register: registerCleanupTools },
];
