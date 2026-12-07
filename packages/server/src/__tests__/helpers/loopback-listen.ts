import net from 'node:net';

// On macOS a wildcard listener can share an ephemeral port with another process's
// IPv4 loopback listener. SuperTest 7.3.2 binds its own server to 127.0.0.1.
// Hand-rolled listen(0, callback) tests need the same isolation.
if (process.platform === 'darwin') {
  const originalListen = net.Server.prototype.listen;
  net.Server.prototype.listen = function patchedListen(this: net.Server, ...args: unknown[]) {
    const [port, maybeCallback] = args;
    if (typeof port === 'number' && port === 0 && args.length === 2 && typeof maybeCallback === 'function') args.splice(1, 0, '127.0.0.1');
    return (originalListen as (...a: unknown[]) => net.Server).apply(this, args);
  } as typeof net.Server.prototype.listen;
}
