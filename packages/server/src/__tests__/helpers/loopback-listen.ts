import net from 'node:net';

/**
 * Bind ephemeral test servers to IPv4 loopback on macOS, where a wildcard
 * listener can share its port with another process bound to 127.0.0.1.
 * SuperTest already binds its own server explicitly to 127.0.0.1.
 */
if (process.platform === 'darwin') {
  const originalListen = net.Server.prototype.listen;
  net.Server.prototype.listen = function patchedListen(this: net.Server, ...args: unknown[]) {
    const [port, maybeCallback] = args;
    if (typeof port === 'number' && port === 0 && args.length === 2 && typeof maybeCallback === 'function') args.splice(1, 0, '127.0.0.1');
    return (originalListen as (...a: unknown[]) => net.Server).apply(this, args);
  } as typeof net.Server.prototype.listen;
}
