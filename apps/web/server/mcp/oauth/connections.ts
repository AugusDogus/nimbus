import { runMcp } from "./run";
import {
  listConnectionsEffect,
  revokeConnectionEffect,
  revokeUserConnectionsEffect,
  liveConnectionUserEffect,
} from "../../implementation/mcp-connections";
export * from "../../implementation/mcp-connections";
export const listConnections = (
  ...args: Parameters<typeof listConnectionsEffect>
) => runMcp(listConnectionsEffect(...args));
export const revokeConnection = (
  ...args: Parameters<typeof revokeConnectionEffect>
) => runMcp(revokeConnectionEffect(...args));
export const revokeUserConnections = (
  ...args: Parameters<typeof revokeUserConnectionsEffect>
) => runMcp(revokeUserConnectionsEffect(...args));
export const liveConnectionUser = (
  ...args: Parameters<typeof liveConnectionUserEffect>
) => runMcp(liveConnectionUserEffect(...args));
