import 'dart:async';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter/foundation.dart';

import 'e1rm.dart';

/// Each athlete's chosen E1RM formula per exercise, for every block.
///
/// There is ONE stored choice, at
/// `users/{uid}/block_planner/exercise_formulas` → `byId[exerciseId]`. The
/// WES2 settings cog and Block Planner 2 both edit it. It belongs to the
/// athlete, not to a block, so neither block settings nor a block's Save ever
/// touches it. The existing rules for `block_planner` let the athlete, their
/// assigned coach and the super admin read and write it. Nothing else does,
/// and competition scoring never reads it.
///
/// Firestore keeps it in step across devices. A change made offline applies
/// here at once and is sent when the device reconnects.
class ExerciseFormulaPreferences extends ChangeNotifier {
  ExerciseFormulaPreferences({
    FirebaseFirestore? firestore,
    @visibleForTesting
    Stream<Map<String, dynamic>?> Function(String uid)? source,
    @visibleForTesting
    Future<void> Function(String uid, Map<String, dynamic> data)? writer,
    this.readyWait = const Duration(seconds: 2),
    this.saveWait = const Duration(seconds: 8),
  })  : _db = firestore,
        _source = source,
        _writer = writer;

  static ExerciseFormulaPreferences shared = ExerciseFormulaPreferences();

  /// The longest [ready] waits for an athlete's first result.
  final Duration readyWait;

  /// The longest [save] waits for the server.
  final Duration saveWait;

  final FirebaseFirestore? _db;
  final Stream<Map<String, dynamic>?> Function(String uid)? _source;
  final Future<void> Function(String uid, Map<String, dynamic> data)? _writer;

  final Map<String, Map<String, E1rmFormula>> _values =
      <String, Map<String, E1rmFormula>>{};
  final Map<String, int> _revision = <String, int>{};
  final Map<String, StreamSubscription<Map<String, dynamic>?>> _subscriptions =
      <String, StreamSubscription<Map<String, dynamic>?>>{};
  final Map<String, Completer<void>> _firstResult = <String, Completer<void>>{};
  bool _disposed = false;

  DocumentReference<Map<String, dynamic>> _document(String uid) =>
      (_db ?? FirebaseFirestore.instance)
          .collection('users')
          .doc(uid)
          .collection('block_planner')
          .doc('exercise_formulas');

  static String _key(String id) => id.trim().toLowerCase();

  /// Goes up whenever [uid]'s choices change, so anything calculated from
  /// them (such as the history index) can tell that it is out of date.
  int revision(String? uid) => _revision[uid] ?? 0;

  E1rmFormula forExercise(String? uid, String? id) =>
      (id == null ? null : _values[uid]?[_key(id)]) ?? E1rmFormula.goodlift;

  /// Keeps [uid]'s choices up to date from now on. Safe to call repeatedly. A
  /// failed watch is dropped, and the next call starts a new one.
  void watch(String? uid) {
    if (_disposed || uid == null || uid.isEmpty) return;
    if (_subscriptions.containsKey(uid)) return;
    final Stream<Map<String, dynamic>?> stream;
    try {
      stream = _source?.call(uid) ??
          _document(uid)
              .snapshots()
              .map((DocumentSnapshot<Map<String, dynamic>> s) => s.data());
    } catch (_) {
      return; // Calculations also run without Firebase (unit tests).
    }
    final Completer<void> first = _firstResult[uid] = Completer<void>();
    _subscriptions[uid] = stream.listen((Map<String, dynamic>? data) {
      _apply(uid, _parse(data));
      if (!first.isCompleted) first.complete();
    }, onError: (Object error) {
      // Signed out, or access was removed. What this device can no longer read
      // must not stay in use, so this athlete goes back to the default.
      debugPrint('Exercise formula preferences unavailable: $error');
      // ignore: discarded_futures
      _subscriptions.remove(uid)?.cancel();
      _apply(uid, const <String, E1rmFormula>{});
      if (!first.isCompleted) first.complete();
    });
  }

  /// Completes once [uid]'s choices are known, so the first suggestion already
  /// uses them instead of showing a GoodLift one that then changes. Never
  /// fails, and never waits longer than [readyWait]: if the choices arrive
  /// later, listeners are told and everything is recalculated.
  Future<void> ready(String? uid) {
    watch(uid);
    final Completer<void>? first = _firstResult[uid];
    if (first == null || first.isCompleted) return Future<void>.value();
    return first.future.timeout(readyWait, onTimeout: () {});
  }

  static Map<String, E1rmFormula> _parse(Map<String, dynamic>? data) {
    final Object? raw = data?['byId'];
    return <String, E1rmFormula>{
      if (raw is Map)
        for (final MapEntry<dynamic, dynamic> e in raw.entries)
          if (e.key is String)
            _key(e.key as String): E1rmFormula.fromStored(e.value),
    };
  }

  void _apply(String uid, Map<String, E1rmFormula> next) {
    if (_disposed) return;
    if (mapEquals(_values[uid] ?? const <String, E1rmFormula>{}, next)) return;
    _values[uid] = next;
    _revision[uid] = revision(uid) + 1;
    notifyListeners();
  }

  /// Saves [uid]'s formula for one exercise, in every block.
  ///
  /// Firestore applies the change on this device at once, then sends it. The
  /// returned future fails if the server refuses the change within [saveWait]
  /// (Firestore then restores the old choice). Offline the server cannot
  /// reply, so after [saveWait] it completes normally: the change is queued,
  /// and no screen is left waiting.
  Future<void> save(String uid, String id, E1rmFormula formula) {
    if (uid.isEmpty || id.trim().isEmpty) {
      throw ArgumentError('Missing exercise identity');
    }
    watch(uid);
    final Map<String, dynamic> data = <String, dynamic>{
      'byId': <String, dynamic>{_key(id): formula.name},
    };
    // A nested merge changes this one exercise only, so edits to different
    // exercises on two devices never overwrite each other.
    final Future<void> write = _writer?.call(uid, data) ??
        _document(uid).set(data, SetOptions(merge: true));
    return write.timeout(saveWait, onTimeout: () {});
  }

  @override
  void dispose() {
    _disposed = true;
    for (final StreamSubscription<Map<String, dynamic>?> sub
        in _subscriptions.values) {
      // ignore: discarded_futures
      sub.cancel();
    }
    _subscriptions.clear();
    for (final Completer<void> first in _firstResult.values) {
      if (!first.isCompleted) first.complete();
    }
    super.dispose();
  }
}
