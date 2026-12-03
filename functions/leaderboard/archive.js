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
// ── Cleaning up ─────────────────────────────────────────────────────────────
// Removing the entries is one transaction. Their medals, and the published
// snapshots that still name the athlete, are cleaned up after it, and that can
// stop part-way. A retry would find no entries, so it could not tell which
// boards are left. So the removal also saves them, in the SAME transaction:
//
//   leaderboardWithdrawals/{uid} = { uid, periods, token }       (server only)
//
// Each new removal adds to the list. firestore_store.js finishWithdrawal()
// deletes it only when everything is done. `token` changes with every removal,
// so finishing one can never delete what a later one still needs.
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

const { randomUUID } = require('node:crypto');

const admin = require('firebase-admin');

const ageFs = require('./age_firestore');
const closing = require('./closing');
const medalsFs = require('./medals_firestore');
const { medalSnapshotNames, MEDALS_COLLECTION } = require('./medals');
const { isMonthPeriod } = require('./reducer');
const {
  isLeaderboardEligibleUid,
  isLeaderboardVisible,
} = require('./eligibility');
const {
  BOARD_FORMULA_FIELD,
  boardRef,
  currentMonthKey,
  closingTimeOf,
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
/** What is left to clean up after [uid] was removed. See "Cleaning up". */
function pendingRef(uid) {
  return pendingCol().doc(uid);
}
function pendingCol() {
  return db().collection('leaderboardWithdrawals');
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
  const [raw, ageBoards, medals] = await Promise.all([ids('leaderboards'), ids(ageFs.AGE_COLLECTION), ids(MEDALS_COLLECTION)]);
  return { boards: [...new Set([...raw, ...medals])], ageBoards };
}

/** Delete obsolete private closing evidence even if the deletion event is
 * delivered after the same UID was recreated. Page commits read the parent,
 * just like the closer. New-incarnation evidence always survives. */
async function eraseClosingEvidence(uid) {
  const user = userRef(uid);
  const id = admin.firestore.FieldPath.documentId();
  for (const prefix of [closing.RECORD_PREFIX, closing.MONTH_END_PREFIX, 'archivedEntries']) {
    let after = null;
    for (;;) {
      const page = await db().runTransaction(async (tx) => {
        const account = await tx.get(user);
        const current = account.exists ? closing.stamp(account.createTime) : null;
        let q = user.collection('showcase').orderBy(id).endAt(prefix + '\uf8ff').limit(100);
        q = after ? q.startAfter(after) : q.startAt(prefix);
        const docs = (await tx.get(q)).docs;
        for (const d of docs) {
          if (prefix === 'archivedEntries' && d.id !== prefix) continue;
          if (d.id === 'archivedEntries' && current) {
            const copies = d.get('boards') || {};
            const keep = Object.fromEntries(Object.entries(copies).filter(([, copy]) => copyBelongs(copy, d, account)));
            if (Object.keys(keep).length === Object.keys(copies).length) continue;
            if (Object.keys(keep).length) tx.update(d.ref, { boards: keep });
            else tx.delete(d.ref);
          } else if (!current || d.get('accountCreated') !== current) tx.delete(d.ref);
        }
        return docs.length === 100 ? docs[docs.length - 1].id : null;
      });
      if (!page) break;
      after = page;
    }
  }
}

/**
 * Removes [uid]'s entries, age entries and silver from every board, deletes
 * [alsoDelete], and saves which boards are left to clean up, in ONE
 * transaction.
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
  // Medals can still name someone whose entry has already gone. Nothing can
  // add them to more medals without an entry, which is read below.
  return db().runTransaction(async (tx) => {
    const [userSnap, savedSnap, pendingSnap] =
      await tx.getAll(userRef(uid), savedRef(uid), pendingRef(uid));
    if (!deleted && isLeaderboardEligibleUid(uid) && isLeaderboardVisible(data(userSnap))) return null;
    const replacement = deleted && userSnap.exists;
    // A delayed deletion can remove the previous incarnation's rows without
    // touching new training. No replacement can join a competition that
    // closed before its account was created.
    const obsolete = (p, snap) => !replacement ||
      (isMonthPeriod(p) && closingTimeOf(p) <= userSnap.createTime.toMillis()) ||
      closing.isBefore(snap.updateTime, userSnap.createTime);

    const get = async (refs) => (refs.length ? tx.getAll(...refs) : []);
    const entries = new Map();
    const ages = new Map();
    const entrySnaps = await get(boards.map((p) => entryRef(p, uid)));
    const ageSnaps = await get(ageBoards.map((p) => ageFs.ageEntryRef(p, uid)));
    const ageBoardSnaps = await get(ageBoards.map((p) => ageFs.ageBoardRef(p)));
    const medals = await get(boards.map(medalsFs.medalsRef));
    const named = boards.filter((p, i) => medals[i].exists && medalSnapshotNames(medals[i].data(), uid) &&
      (obsolete(p, medals[i]) || (entrySnaps[i].exists && obsolete(p, entrySnaps[i]))));
    entrySnaps.forEach((s, i) => s.exists && obsolete(boards[i], s) && entries.set(boards[i], s.data()));
    ageSnaps.forEach((s, i) => s.exists && obsolete(ageBoards[i], s) && ages.set(ageBoards[i], s.data()));
    const silver = ageBoards.filter((p, i) =>
      (((data(ageBoardSnaps[i]) || {}).silverUids) || []).includes(uid) &&
      (obsolete(p, ageBoardSnaps[i]) || ages.has(p)));
    if (replacement && !entries.size && !ages.size && !silver.length && !named.length) return null;

    const saved = Object.assign({}, (data(savedSnap) || {}).boards);
    let save = false;
    if (!deleted && isLeaderboardEligibleUid(uid)) {
      for (const [p, entry] of entries) {
        if (!isMonthPeriod(p) || p >= currentMonth ||
            closing.isBefore(entrySnaps[boards.indexOf(p)].updateTime, userSnap.createTime)) continue;
        saved[p] = { entry, age: ages.get(p) || null, silver: silver.includes(p), accountCreated: closing.stamp(userSnap.createTime) };
        save = true;
      }
    }

    for (const p of entries.keys()) tx.delete(entryRef(p, uid));
    for (const p of ages.keys()) tx.delete(ageFs.ageEntryRef(p, uid));
    for (const p of silver) {
      tx.set(ageFs.ageBoardRef(p),
        { silverUids: admin.firestore.FieldValue.arrayRemove(uid) }, { merge: true });
    }
    if (!replacement) for (const ref of alsoDelete || []) tx.delete(ref);
    const before = (data(pendingSnap) || {}).periods;
    // A damaged list cannot say what was left, so every board is cleaned.
    const left = pendingSnap.exists && !Array.isArray(before) ? [...boards, ...ageBoards] : before || [];
    tx.set(pendingRef(uid), {
      uid,
      periods: [...new Set([
        ...left, ...entries.keys(), ...ages.keys(), ...silver, ...named,
      ])].filter(isBoardPeriod).sort(),
      token: randomUUID(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    });
    if (deleted && !replacement) tx.delete(savedRef(uid));
    else if (save) {
      tx.set(savedRef(uid), {
        boards: saved,
        savedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    }
    return { boards, entries: [...entries.keys()], ageEntries: [...ages.keys()], silver };
  });
}

// Old releases did not stamp saved entries. A saved document first created
// during this account lifetime supplies provenance for its unstamped copies.
function copyBelongs(copy, saved, account) {
  if (!account.exists || !saved.exists) return false;
  return copy.accountCreated ? copy.accountCreated === closing.stamp(account.createTime) :
    !closing.isBefore(saved.createTime, account.createTime);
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
      if (!copyBelongs(saved[p], savedSnap, userSnap)) continue;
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

module.exports = {
  copyBelongs, savedRef, pendingRef, pendingCol, listBoards, eraseClosingEvidence, removeFromBoards, restoreArchivedEntries,
};
