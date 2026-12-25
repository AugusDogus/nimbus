import { runMcp } from "./run";
import {
  listConnectionsEffect,
  revokeConnectionEffect,
} from "../../implementation/mcp-connections";
export * from "../../implementation/mcp-connections";
export const listConnections = (
  ...args: Parameters<typeof listConnectionsEffect>
) => runMcp(listConnectionsEffect(...args));
export const revokeConnection = (
  ...args: Parameters<typeof revokeConnectionEffect>
) => runMcp(revokeConnectionEffect(...args));
