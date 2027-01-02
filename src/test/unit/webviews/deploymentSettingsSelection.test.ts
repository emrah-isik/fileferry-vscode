import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

// Runs the webview script without a real document: every element lookup gives
// null or an empty stand-in, so only its state handling is exercised.
// Register AR-5: which server the Deployment Settings screen shows.
const script = fs.readFileSync(
  path.join(__dirname, '..', '..', '..', '..', 'webview-ui', 'deployment-settings', 'main.js'), 'utf-8'
);

function openPanel() {
  let receive: (event: { data: unknown }) => void = () => undefined;
  const posted: Array<Record<string, unknown>> = [];
  const context = vm.createContext({
    acquireVsCodeApi: () => ({ postMessage: (message: Record<string, unknown>) => posted.push(message) }),
    window: { addEventListener: (_type: string, listener: typeof receive) => { receive = listener; } },
    document: { getElementById: () => null, querySelectorAll: () => [], querySelector: () => null },
  });
  vm.runInContext(`${script}\nfunction renderDetailPanel() {}\nthis.panelState = () => state;`, context);
  return {
    posted,
    send: (data: unknown) => receive({ data }),
    state: () => (context as unknown as { panelState(): Record<string, unknown> }).panelState(),
  };
}

const config = { defaultServerId: 'a', servers: { First: { id: 'a' }, Second: { id: 'b' } } };

describe('Deployment Settings: selected server', () => {
  it('shows the requested server on opening, and the first one without a request', () => {
    const requested = openPanel();
    requested.send({ command: 'init', config, credentials: [], selectedServerId: 'b' });
    expect(requested.state().selectedServerName).toBe('Second');

    const plain = openPanel();
    plain.send({ command: 'init', config, credentials: [] });
    expect(plain.state().selectedServerName).toBe('First');
  });

  it('switches when asked while open', () => {
    const panel = openPanel();
    panel.send({ command: 'init', config, credentials: [] });
    panel.send({ command: 'selectServer', id: 'b' });
    expect(panel.state().selectedServerName).toBe('Second');
  });

  it('asks before leaving unsaved mapping edits', () => {
    const panel = openPanel();
    panel.send({ command: 'init', config, credentials: [] });
    panel.state().mappingsDirty = true;
    panel.send({ command: 'selectServer', id: 'b' });
    expect(panel.state().selectedServerName).toBe('First');
    expect(panel.posted).toContainEqual(expect.objectContaining({ command: 'confirmDiscardMappings' }));
  });

  it('leaves the form alone when that server is already shown, or is unknown', () => {
    const panel = openPanel();
    panel.send({ command: 'init', config, credentials: [] });
    panel.state().mappingsDirty = true;
    panel.posted.length = 0;
    panel.send({ command: 'selectServer', id: 'a' });
    panel.send({ command: 'selectServer', id: 'missing' });
    expect(panel.posted).toEqual([]);
    expect(panel.state().selectedServerName).toBe('First');
  });
});
