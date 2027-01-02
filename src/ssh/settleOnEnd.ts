import type SftpClient from 'ssh2-sftp-client';

/**
 * Makes every operation of an SFTP client settle when `end()` is called.
 *
 * ssh2-sftp-client ignores the connection's close once `end()` was called, and
 * ssh2 drops a request written to a closed channel without calling back. An
 * operation running at that moment could therefore stay pending for good: an
 * upload never returned, and a listing wedged the Remote Files panel
 * (register C-14 and AR-7). Here `end()` first rejects whatever still runs.
 *
 * `connect` is left alone: SftpService aborts it with a reason of its own.
 */
export function settleOnEnd(client: SftpClient): SftpClient {
  let rejectRunning: (error: Error) => void = () => undefined;
  const ended = new Promise<never>((_resolve, reject) => { rejectRunning = reject; });
  ended.catch(() => undefined); // nobody has to be waiting when a session ends

  return new Proxy(client, {
    get(target, property) {
      const member: unknown = Reflect.get(target, property, target);
      if (typeof member !== 'function') {
        return member;
      }
      if (property === 'end') {
        return (...parameters: unknown[]): unknown => {
          rejectRunning(new Error('The connection was closed before the operation finished'));
          return member.apply(target, parameters);
        };
      }
      return (...parameters: unknown[]): unknown => {
        const result: unknown = member.apply(target, parameters);
        return property !== 'connect' && result instanceof Promise
          ? Promise.race([result, ended])
          : result;
      };
    },
  });
}
