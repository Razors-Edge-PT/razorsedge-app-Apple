'use strict';

// Model the December competition calendar. Firestore still pins every read
// to its real server timestamp and the receipt retains its full precision.
const path = require('node:path');
if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('emulator only');
const guard = require(path.resolve(path.dirname(process.argv[1]), '../leaderboard/board_formula'));
const offset = Date.parse('2026-12-15T00:00:00Z') - Date.now();
const { commitMs } = guard.clock;
guard.clock.now = () => Date.now() + offset;
guard.clock.commitMs = (ts) => commitMs(ts) + offset;
