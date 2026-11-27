function observeBackendRestart(child, hooks) {
  const onMessage = async message => {
    if (message?.type !== 'observatory:restart-backend' || !hooks.canRestart(child)) return;
    let replacement;
    hooks.begin();
    try {
      await hooks.stop(child);
      if (hooks.quitting()) return;
      replacement = hooks.spawn();
      await hooks.ready(replacement);
    } catch (error) {
      if (replacement) await hooks.stop(replacement);
      if (!hooks.quitting()) hooks.failed(error);
    } finally {
      hooks.end();
    }
  };
  child.on('message', onMessage);
  const remove = () => child.off('message', onMessage);
  child.once('exit', remove);
  child.once('error', remove);
}

module.exports = { observeBackendRestart };
