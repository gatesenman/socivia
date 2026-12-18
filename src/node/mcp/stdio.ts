#!/usr/bin/env node
/**
 * The vault as a stdio MCP server, for tools on this computer that start a server as a
 * subprocess. The pass token comes from the HOMENODE_PASS_TOKEN environment variable; issue one
 * on the Passes page of the app. The app does not have to be running.
 */
import { createApp } from '../app.js';
import { serveMcpOverStdio } from '../interop/adapters/mcp-server.js';

const token = process.env.HOMENODE_PASS_TOKEN;
if (!token) {
  process.stderr.write('Set HOMENODE_PASS_TOKEN to a pass token issued on the Passes page.\n');
  process.exit(2);
}
const app = await createApp();
const pass = app.passes.findByToken(token);
if (!pass || !pass.active) {
  process.stderr.write('That pass token is unknown, revoked or expired.\n');
  app.close();
  process.exit(2);
}
serveMcpOverStdio(app, pass.id);
process.on('SIGINT', () => {
  app.close();
  process.exit(0);
});
