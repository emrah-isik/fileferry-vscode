// FileFerry deployment review webview.
// Shows what an approval would cover. It cannot approve anything: "Continue"
// only brings the approval dialog back. Every text is set with textContent.

const vscode = acquireVsCodeApi();

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label, className, message) {
  const node = element('button', className, label);
  node.type = 'button';
  node.addEventListener('click', () => vscode.postMessage(message));
  return node;
}

function list(title, items, className) {
  const section = element('section', className);
  section.append(element('h3', '', title));
  const ul = element('ul', '');
  items.forEach(item => ul.append(element('li', '', item)));
  section.append(ul);
  return section;
}

function fileRow(file, serverIndex) {
  const row = element('tr', file.action === 'delete' ? 'delete' : 'upload');
  row.append(element('td', 'action', file.action === 'delete' ? 'Delete' : 'Upload'));
  const path = element('td', 'path');
  path.append(element('div', '', file.remotePath));
  if (file.localPath) path.append(element('div', 'local', file.localPath));
  row.append(path);
  const flags = element('td', 'flags');
  file.flags.forEach(flag => flags.append(element('span', 'flag', flag)));
  row.append(flags);
  const open = element('td', 'open');
  open.append(button(file.action === 'delete' ? 'Show' : 'Diff', 'action-btn secondary', {
    command: 'open', server: serverIndex, file: file.index, action: file.action,
  }));
  row.append(open);
  return row;
}

function serverSection(server, index) {
  const section = element('section', 'server');
  section.append(element('h2', '', server.name));
  section.append(element('pre', 'destination', server.destination));
  const table = element('table', '');
  const body = element('tbody', '');
  server.files.forEach(file => body.append(fileRow(file, index)));
  table.append(body);
  section.append(table);
  if (server.commands.length > 0) {
    section.append(list('Commands that run during this deploy', server.commands, 'commands'));
  }
  if (server.changedSettings.length > 0) {
    section.append(list('Settings changed since the last deploy', server.changedSettings, 'changed-settings'));
  }
  return section;
}

function render(review) {
  const app = document.getElementById('app');
  app.replaceChildren();
  app.append(element('h1', '', 'Review the deploy'));
  app.append(element('p', 'workspace', `Workspace: ${review.workspace}`));
  if (review.changes.length > 0) {
    app.append(list('Changed since you last saw this', review.changes, 'changes'));
  }
  review.servers.forEach((server, index) => app.append(serverSection(server, index)));
  const actions = element('div', 'actions');
  actions.append(element('p', '', 'Nothing is deployed from this page. Continue checks everything again and brings the question back.'));
  actions.append(button('Continue', 'action-btn', { command: 'continue' }));
  actions.append(button('Cancel Deploy', 'action-btn secondary', { command: 'cancel' }));
  app.append(actions);
}

window.addEventListener('message', ({ data }) => {
  if (data.command === 'show') render(data.review);
});

vscode.postMessage({ command: 'ready' });
