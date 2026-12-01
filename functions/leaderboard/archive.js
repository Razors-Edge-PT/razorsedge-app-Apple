// Privacy removals, and the results of months that are over.
//
// A closed month keeps its original points, rankings and awards for good. No
// edit, rebuild, formula change or recovery may change them (board_formula.js).
// The only exception is the athlete's own privacy:
//
//   * opting out removes them from every board, closed months included;
//   * deleting the account removes them too, and keeps no copy.
//
// Both work in every release, whatever its role, and on every board.
//
// ── Opting back in ──────────────────────────────────────────────────────────
// A live board is rebuilt from the athlete's training. A closed month cannot
// be: its formula may be gone, and their training may have changed. So opting
// out first saves exactly what is being removed, in the SAME transaction:
//
//   users/{uid}/showcase/archivedEntries          (server-written, private)
//       boards.{periodKey} = { entry, age, silver }
//
// Opting back in puts those documents back unchanged and deletes the copy.
// Nothing is re-scored, and the release that closed the month makes no
// difference. Only months that were over when the athlete opted out are saved,
// including one that was still settling, because it can close before they
// return. A month that ended while they were hidden never included them.

'use strict';

const admin = require('firebase-admin');

const ageFs = require('./age_firestore');
const { isMonthPeriod } = require('./reducer');
const {
  isLeaderboardEligibleUid,
  isLeaderboardVisible,
} = require('./eligibility');
const {
  BOARD_FORMULA_FIELD,
  boardRef,
  currentMonthKey,
  isBoardPeriod,
} = require('./board_formula');

function db() {
  return admin.firestore();
}
function userRef(uid) {
  return db().collection('users').doc(uid);
}
function savedRef(uid) {
  return userRef(uid).collection('showcase').doc('archivedEntries');
}
function entryRef(periodKey, uid) {
  return boardRef(periodKey).collection('entries').doc(uid);
}
const data = (snap) => (snap.exists ? snap.data() : null);

/**
 * Every board id. listDocuments() also finds a board whose own document is
 * missing but still has entries.
 */
async function listBoards() {
  const ids = async (name) =>
    (await db().collection(name).listDocuments()).map((r) => r.id).filter(isBoardPeriod);
  const [boards, ageBoards] = await Promise.all([ids('leaderboards'), ids(ageFs.AGE_COLLECTION)]);
  return { boards, ageBoards };
}

/**
 * Removes [uid]'s entries, age entries and silver from every board, and
 * deletes [alsoDelete], in ONE transaction.
 *
 * It reads the athlete's choice again in that transaction and returns null,
 * changing nothing, if it no longer applies: they are visible again or, with
 * [deleted], the account exists. A late opt-out can then never undo an opt-in.
 *
 * Returns { boards, entries, ageEntries, silver }, each a list of board ids.
 */
async function removeFromBoards(uid, { nowMs, deleted, alsoDelete }) {
  const { boards, ageBoards } = await listBoards();
  const currentMonth = currentMonthKey(nowMs);
  return db().runTransaction(async (tx) => {
    const [userSnap, savedSnap] = await tx.getAll(userRef(uid), savedRef(uid));
    const applies = deleted
      ? !userSnap.exists
      : !isLeaderboardEligibleUid(uid) || !isLeaderboardVisible(data(userSnap));
    if (!applies) return null;

    const get = async (refs) => (refs.length ? tx.getAll(...refs) : []);
    const entries = new Map();
    const ages = new Map();
    const entrySnaps = await get(boards.map((p) => entryRef(p, uid)));
    const ageSnaps = await get(ageBoards.map((p) => ageFs.ageEntryRef(p, uid)));
    const ageBoardSnaps = await get(ageBoards.map((p) => ageFs.ageBoardRef(p)));
    entrySnaps.forEach((s, i) => s.exists && entries.set(boards[i], s.data()));
    ageSnaps.forEach((s, i) => s.exists && ages.set(ageBoards[i], s.data()));
    const silver = ageBoards.filter((p, i) =>
      (((data(ageBoardSnaps[i]) || {}).silverUids) || []).includes(uid));

    const saved = Object.assign({}, (data(savedSnap) || {}).boards);
    let save = false;
    if (!deleted && isLeaderboardEligibleUid(uid)) {
      for (const [p, entry] of entries) {
        if (!isMonthPeriod(p) || p >= currentMonth) continue;
        saved[p] = { entry, age: ages.get(p) || null, silver: silver.includes(p) };
        save = true;
      }
    }

    for (const p of entries.keys()) tx.delete(entryRef(p, uid));
    for (const p of ages.keys()) tx.delete(ageFs.ageEntryRef(p, uid));
    for (const p of silver) {
      tx.set(ageFs.ageBoardRef(p),
        { silverUids: admin.firestore.FieldValue.arrayRemove(uid) }, { merge: true });
    }
    for (const ref of alsoDelete || []) tx.delete(ref);
    if (deleted) tx.delete(savedRef(uid));
    else if (save) {
      tx.set(savedRef(uid), {
        boards: saved,
        savedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    }
    return { boards, entries: [...entries.keys()], ageEntries: [...ages.keys()], silver };
  });
}

/**
 * Puts back what opting out removed from [uid]'s finished months, exactly as
 * it was, and deletes the copy. Does nothing unless they are visible now.
 * Returns the months whose medals need a refresh.
 *
 * Only months that were over are ever saved, so each one is closed or still
 * settling. A settling month can be updated again by the rebuild that opting
 * in also requests. A month whose board has since moved to another formula is
 * never given an entry from the old one.
 */
async function restoreArchivedEntries(uid) {
  if (!isLeaderboardEligibleUid(uid)) return [];
  return db().runTransaction(async (tx) => {
    const [userSnap, savedSnap] = await tx.getAll(userRef(uid), savedRef(uid));
    if (!savedSnap.exists || !userSnap.exists || !isLeaderboardVisible(userSnap.data())) return [];

    const saved = savedSnap.get('boards') || {};
    const restore = [];
    for (const p of Object.keys(saved).filter(isMonthPeriod).sort()) {
      const [board, entry] = await tx.getAll(boardRef(p), entryRef(p, uid));
      const formula = board.exists ? board.get(BOARD_FORMULA_FIELD) : undefined;
      const sameFormula = !formula || formula === saved[p].entry.formulaVersion;
      if (sameFormula && !entry.exists) restore.push(p);
    }
    for (const p of restore) {
      const { entry, age, silver } = saved[p];
      tx.set(entryRef(p, uid), entry);
      if (age) tx.set(ageFs.ageEntryRef(p, uid), age);
      if (silver) {
        tx.set(ageFs.ageBoardRef(p),
          { silverUids: admin.firestore.FieldValue.arrayUnion(uid) }, { merge: true });
      }
    }
    tx.delete(savedRef(uid));
    return restore;
  });
}

module.exports = { savedRef, listBoards, removeFromBoards, restoreArchivedEntries };
