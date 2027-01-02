// A process of its own that runs for the deployment claim, started by
// sharedClaims.test.ts. Compiles the TypeScript it loads on the fly.
const fs = require('fs');
const typescript = require('typescript');

require.extensions['.ts'] = (module, fileName) => {
  const { outputText } = typescript.transpileModule(fs.readFileSync(fileName, 'utf-8'), {
    compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2020, esModuleInterop: true },
  });
  module._compile(outputText, fileName);
};
const { SharedClaims } = require('../../deployment/sharedClaims.ts');

const [workspace, logFile, rounds] = process.argv.slice(2);
(async () => {
  const claims = new SharedClaims(workspace);
  for (let round = 0; round < Number(rounds); round++) {
    const claim = await claims.claim();
    if (claim) {
      fs.appendFileSync(logFile, `start ${process.pid}\n`);
      await new Promise(resolve => setTimeout(resolve, 2));
      await claim.check();
      fs.appendFileSync(logFile, `end ${process.pid}\n`);
      await claim.release(true);
    }
    await new Promise(resolve => setTimeout(resolve, Math.random() * 3));
  }
})().catch(error => {
  fs.appendFileSync(logFile, `error ${error.message}\n`);
  process.exit(1);
});
