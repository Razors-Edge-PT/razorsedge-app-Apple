'use strict';

// Does one thing as the release this process has loaded (see
// recovery_release.js), then prints the result as JSON:
//   act.js log <uid> <dateKey> <workout JSON>
//   act.js visible <uid> <true|false>
//   act.js worker <uid>

const world = require('./world');

const actions = {
  log: (uid, dateKey, json) => world.log(uid, dateKey, JSON.parse(json)),
  visible: async (uid, value) => {
    const result = await world.setVisible(uid, value === 'true');
    await world.showcase.runRebuildFor(uid);
    return result;
  },
  worker: async (uid) => ((await world.showcase.runRebuildFor(uid)).job || {}).status,
};

const [name, ...args] = process.argv.slice(2);
actions[name](...args)
  .then((result) => {
    process.stdout.write(`${JSON.stringify({ formula: world.NEW(), result: result || null })}\n`);
    process.exit(0);
  })
  .catch((err) => {
    process.stderr.write(`${err && err.stack}\n`);
    process.exit(2);
  });
