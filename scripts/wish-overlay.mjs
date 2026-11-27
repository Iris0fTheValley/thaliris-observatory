// Stdio entry point for the DSH Wish MCP overlay.
process.env.WISH_CLIENT_KIND = 'dsh';
await import('../server/src/wish/mcp.ts');
