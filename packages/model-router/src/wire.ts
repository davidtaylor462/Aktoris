/**
 * Internal tool names are `server.tool`; provider APIs only allow [A-Za-z0-9_-], so "." travels as "__".
 */
export const toWireName = (name: string): string => name.replaceAll(".", "__");
export const fromWireName = (name: string): string => name.replaceAll("__", ".");
