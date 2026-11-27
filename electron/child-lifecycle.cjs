// On Windows child.kill() terminates immediately. IPC closure (also delivered on a parent
// crash) lets the Node backend and Vite run their own shutdown handlers first.
process.once('disconnect', () => {
  if (!process.emit('SIGTERM', 'SIGTERM')) process.exit(0);
});
