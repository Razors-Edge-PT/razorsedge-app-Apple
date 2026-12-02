import 'dart:async';
import 'dart:convert';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'e1rm.dart';

/// What [ExerciseFormulaPreferences.save] knows when it returns.
enum FormulaSave {
  /// The server has accepted the change.
  saved,

  /// It is saved on this device, and will be sent when there is a connection.
  /// The server can still refuse it: see [ExerciseFormulaPreferences.takeRefusal].
  queued,
}

/// One change to a saved formula, until the server has answered.
@immutable
class FormulaChange {
  const FormulaChange({
    required this.actor,
    required this.uid,
    required this.exerciseId,
    required this.formula,
    this.exerciseName,
  });

  /// Who made the change: the athlete, or their coach.
  final String actor;

  /// The athlete it belongs to.
  final String uid;
  final String exerciseId;
  final E1rmFormula formula;
  final String? exerciseName;

  bool sameTarget(FormulaChange other) =>
      actor == other.actor && uid == other.uid && exerciseId == other.exerciseId;

  /// What to tell [actor] when the server refuses it after [save] returned.
  String get refusalMessage {
    final String name = (exerciseName ?? '').trim();
    if (actor == uid) {
      return 'Your E1RM formula change${name.isEmpty ? '' : ' for $name'} was '
          'not saved. Your previous choice is still in use.';
    }
    return "Your change to an athlete's E1RM formula"
        '${name.isEmpty ? '' : ' for $name'} was not saved. You may no longer '
        'have access to that athlete.';
  }

  Map<String, dynamic> toJson() => <String, dynamic>{
        'actor': actor,
        'uid': uid,
        'exerciseId': exerciseId,
        'formula': formula.name,
        if (exerciseName != null) 'exerciseName': exerciseName,
      };

  static FormulaChange? fromJson(Object? json) {
    if (json is! Map) return null;
    final Object? actor = json['actor'];
    final Object? uid = json['uid'];
    final Object? id = json['exerciseId'];
    final Object? name = json['exerciseName'];
    if (actor is! String || uid is! String || id is! String) return null;
    return FormulaChange(
      actor: actor,
      uid: uid,
      exerciseId: id,
      formula: E1rmFormula.fromStored(json['formula']),
      exerciseName: name is String ? name : null,
    );
  }
}

/// One result from the saved-formula document. [confirmed] means the server
/// sent it, and this device has no unsent change to it.
typedef FormulaSnapshot = ({Map<String, dynamic>? data, bool confirmed});

/// Remembers changes on this device until the server has answered them.
class FormulaChangeLog {
  const FormulaChangeLog();

  static const String key = 'e1rm_formula_changes_v1';

  Future<String?> read() async =>
      (await SharedPreferences.getInstance()).getString(key);

  Future<void> write(String? json) async {
    final SharedPreferences prefs = await SharedPreferences.getInstance();
    if (json == null) {
      await prefs.remove(key);
    } else {
      await prefs.setString(key, json);
    }
  }
}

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
/// here at once and is sent when the device reconnects. If the server then
/// refuses it, perhaps because a coach has lost access, Firestore puts back
/// the old choice and [takeRefusal] reports it, even after a restart.
class ExerciseFormulaPreferences extends ChangeNotifier {
  ExerciseFormulaPreferences({
    FirebaseFirestore? firestore,
    @visibleForTesting
    Stream<Map<String, dynamic>?> Function(String uid)? source,
    @visibleForTesting
    Stream<FormulaSnapshot> Function(String uid)? snapshots,
    @visibleForTesting
    Future<void> Function(String uid, Map<String, dynamic> data)? writer,
    @visibleForTesting String? Function()? actor,
    @visibleForTesting FormulaChangeLog changeLog = const FormulaChangeLog(),
    this.readyWait = const Duration(seconds: 2),
    this.saveWait = const Duration(seconds: 8),
  })  : _db = firestore,
        _source = source,
        _snapshots = snapshots,
        _writer = writer,
        _actorOf = actor,
        _log = changeLog;

  static ExerciseFormulaPreferences shared = ExerciseFormulaPreferences();

  /// The longest [ready] waits for an athlete's first result.
  final Duration readyWait;

  /// The longest [save] waits for the server.
  final Duration saveWait;

  final FirebaseFirestore? _db;
  final Stream<Map<String, dynamic>?> Function(String uid)? _source;
  final Stream<FormulaSnapshot> Function(String uid)? _snapshots;
  final Future<void> Function(String uid, Map<String, dynamic> data)? _writer;
  final String? Function()? _actorOf;
  final FormulaChangeLog _log;

  /// Fires when a change is queued, sent or refused. It is separate from this
  /// object's own notifications, which make screens recalculate everything.
  final ValueNotifier<int> syncChanges = ValueNotifier<int>(0);

  /// Changes the server has not answered, and changes it refused after [save]
  /// returned. Both are kept on this device too.
  final List<FormulaChange> _waiting = <FormulaChange>[];
  final List<FormulaChange> _refused = <FormulaChange>[];

  /// Waiting changes from before a restart. They have no write to wait for, so
  /// a confirmed result settles them (see [_settleRestored]).
  final Set<FormulaChange> _restored = Set<FormulaChange>.identity();

  /// Waiting changes whose [save] has returned [FormulaSave.queued].
  final Set<FormulaChange> _queued = Set<FormulaChange>.identity();
  Future<void>? _loading;
  Future<void> _logWrites = Future<void>.value();

  /// Who was signed in when each athlete's LATEST result arrived, if that
  /// result was confirmed. It can arrive before the log of earlier changes has
  /// been read, and there may never be another (see [resume]). A cached or
  /// unsent result removes it, because it is not the server's answer.
  final Map<String, String?> _confirmedFor = <String, String?>{};

  /// Who was signed in when the server definitively refused to let them read
  /// an athlete's choices (permission denied). Like [_confirmedFor], it can
  /// arrive before the log of earlier changes has been read, and the next
  /// watch may never answer, so it is kept until [resume] has applied it. A
  /// later confirmed result replaces it. A temporary failure never sets it.
  final Map<String, String?> _deniedFor = <String, String?>{};

  final Map<String, Map<String, E1rmFormula>> _values =
      <String, Map<String, E1rmFormula>>{};
  final Map<String, int> _revision = <String, int>{};
  final Map<String, StreamSubscription<FormulaSnapshot>> _subscriptions =
      <String, StreamSubscription<FormulaSnapshot>>{};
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
    final Stream<FormulaSnapshot> stream;
    try {
      stream = _snapshots?.call(uid) ??
          _source?.call(uid).map(
              (Map<String, dynamic>? d) => (data: d, confirmed: false)) ??
          // Metadata changes too: the server accepting a change alters no data.
          _document(uid).snapshots(includeMetadataChanges: true).map(
              (DocumentSnapshot<Map<String, dynamic>> s) => (
                    data: s.data(),
                    confirmed: !s.metadata.isFromCache &&
                        !s.metadata.hasPendingWrites,
                  ));
    } catch (_) {
      return; // Calculations also run without Firebase (unit tests).
    }
    final Completer<void> first = _firstResult[uid] = Completer<void>();
    _subscriptions[uid] = stream.listen((FormulaSnapshot snapshot) {
      _apply(uid, _parse(snapshot.data));
      if (snapshot.confirmed) {
        _confirmedFor[uid] = _actor;
        _deniedFor.remove(uid);
        _settleRestored(uid);
      } else {
        _confirmedFor.remove(uid);
      }
      if (!first.isCompleted) first.complete();
    }, onError: (Object error) {
      // Signed out, or access was removed. What this device can no longer read
      // must not stay in use, so this athlete goes back to the default.
      debugPrint('Exercise formula preferences unavailable: $error');
      // ignore: discarded_futures
      _subscriptions.remove(uid)?.cancel();
      _confirmedFor.remove(uid);
      _apply(uid, const <String, E1rmFormula>{});
      if (isPermissionDenied(error)) {
        _deniedFor[uid] = _actor;
        _refuseRestored(uid);
      }
      if (!first.isCompleted) first.complete();
    });
  }

  static bool isPermissionDenied(Object error) =>
      error is FirebaseException && error.code == 'permission-denied';

  String? get _actor {
    if (_actorOf != null) return _actorOf();
    try {
      return FirebaseAuth.instance.currentUser?.uid;
    } catch (_) {
      return null; // No Firebase (unit tests).
    }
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
  /// reply, so after [saveWait] it completes with [FormulaSave.queued] and no
  /// screen is left waiting. If the server refuses it after that,
  /// [takeRefusal] reports it. [exerciseName] is only for that message.
  Future<FormulaSave> save(String uid, String id, E1rmFormula formula,
      {String? exerciseName}) {
    if (uid.isEmpty || id.trim().isEmpty) {
      throw ArgumentError('Missing exercise identity');
    }
    watch(uid);
    final Map<String, dynamic> data = <String, dynamic>{
      'byId': <String, dynamic>{_key(id): formula.name},
    };
    final FormulaChange change = FormulaChange(
      actor: _actor ?? uid,
      uid: uid,
      exerciseId: _key(id),
      formula: formula,
      exerciseName: exerciseName,
    );
    // A nested merge changes this one exercise only, so edits to different
    // exercises on two devices never overwrite each other.
    final Future<void> write = _writer?.call(uid, data) ??
        _document(uid).set(data, SetOptions(merge: true));
    // A new choice replaces any earlier change to the same exercise.
    _update(() {
      _refused.removeWhere(change.sameTarget);
      _waiting.removeWhere(change.sameTarget);
      _waiting.add(change);
    });

    bool returned = false;
    return write.then<FormulaSave>((_) {
      _update(() => _waiting.removeWhere((c) => identical(c, change)));
      return FormulaSave.saved;
    }, onError: (Object error, StackTrace stack) {
      // Whoever called save() hears about it, unless they have moved on.
      if (returned) {
        _refuse(change);
        return FormulaSave.queued;
      }
      _update(() => _waiting.removeWhere((c) => identical(c, change)));
      Error.throwWithStackTrace(error, stack);
    }).timeout(saveWait, onTimeout: () {
      returned = true;
      _update(() => _queued.add(change));
      return FormulaSave.queued;
    });
  }

  // ── Changes the server has not answered ─────────────────────────────────

  /// Whether the signed-in user's change to this exercise is on this device
  /// only. False while a normal save is still on its way.
  bool isQueued(String? uid, String? id) {
    if (uid == null || id == null) return false;
    final String actor = _actor ?? uid;
    return _waiting.any((FormulaChange c) =>
        (_queued.contains(c) || _restored.contains(c)) &&
        c.actor == actor &&
        c.uid == uid &&
        c.exerciseId == _key(id));
  }

  /// The next change of the signed-in user's that the server refused after
  /// [save] returned, or null. Taking it removes it, so show it.
  FormulaChange? takeRefusal() {
    final String? actor = _actor;
    final int i = _refused.indexWhere((FormulaChange c) => c.actor == actor);
    if (i < 0) return null;
    final FormulaChange change = _refused[i];
    _update(() => _refused.removeAt(i));
    return change;
  }

  /// Follows up the signed-in user's changes from before a restart. Never
  /// fails. Call it once the user is signed in.
  Future<void> resume() async {
    await (_loading ??= _load());
    if (_disposed) return;
    final String? actor = _actor;
    for (final FormulaChange c in _restored.toList()) {
      if (c.actor != actor) continue;
      // An open screen may already be watching this athlete, and may have
      // received the server's answer while the log was still being read: a
      // confirmed value, or a definitive refusal. Either settles the change
      // now, once, for whoever made it. Nothing else may ever answer.
      watch(c.uid);
      if (_confirmedFor[c.uid] == actor) {
        _settleRestored(c.uid);
      } else if (_deniedFor[c.uid] == actor) {
        _refuseRestored(c.uid);
      }
    }
  }

  Future<void> _load() async {
    try {
      final Object? json = jsonDecode(await _log.read() ?? '{}');
      if (_disposed || json is! Map) return;
      List<FormulaChange> read(String key) => <FormulaChange>[
            if (json[key] is List)
              for (final Object? item in json[key] as List<dynamic>)
                if (FormulaChange.fromJson(item) case final FormulaChange c) c,
          ];
      _update(() {
        for (final FormulaChange c in read('waiting')) {
          // Anything chosen since the app started is newer.
          if (_waiting.any(c.sameTarget)) continue;
          _waiting.add(c);
          _restored.add(c);
        }
        for (final FormulaChange c in read('refused')) {
          if (!_waiting.any(c.sameTarget)) _refused.add(c);
        }
      });
    } catch (error) {
      debugPrint('Earlier formula changes could not be read: $error');
    }
  }

  /// Settles [uid]'s changes from before a restart, now that the server's
  /// value is known and nothing here is unsent. A different value means the
  /// change was refused, or someone has changed it since. Either way, it is
  /// not in use.
  void _settleRestored(String uid) {
    for (final FormulaChange c in _restoredFor(uid)) {
      if (forExercise(uid, c.exerciseId) == c.formula) {
        _update(() => _waiting.remove(c));
      } else {
        _refuse(c);
      }
    }
  }

  /// [uid]'s choices can no longer be read, so earlier changes were refused.
  void _refuseRestored(String uid) => _restoredFor(uid).forEach(_refuse);

  List<FormulaChange> _restoredFor(String uid) {
    final String? actor = _actor;
    return <FormulaChange>[
      for (final FormulaChange c in _waiting)
        if (c.uid == uid && c.actor == actor && _restored.contains(c)) c,
    ];
  }

  /// Reports [change], unless a newer choice has replaced it.
  void _refuse(FormulaChange change) {
    final int i =
        _waiting.indexWhere((FormulaChange c) => identical(c, change));
    if (i < 0) return;
    _update(() => _refused.add(_waiting.removeAt(i)));
  }

  /// Makes one change to the lists above, then saves and announces it.
  void _update(VoidCallback change) {
    if (_disposed) return;
    change();
    _restored.removeWhere((FormulaChange c) => !_waiting.contains(c));
    _queued.removeWhere((FormulaChange c) => !_waiting.contains(c));
    // In order, after reading what an earlier run left, and using the lists as
    // they are by then. Never blocks a save.
    final Future<void> loaded = _loading ??= _load();
    _logWrites = _logWrites.then((_) => loaded).then((_) {
      if (_disposed) return Future<void>.value();
      return _log.write(_waiting.isEmpty && _refused.isEmpty
          ? null
          : jsonEncode(<String, dynamic>{
              'waiting': <dynamic>[for (final c in _waiting) c.toJson()],
              'refused': <dynamic>[for (final c in _refused) c.toJson()],
            }));
    }).catchError((Object error) {
      debugPrint('Formula changes could not be remembered: $error');
    });
    syncChanges.value += 1;
  }

  @override
  void dispose() {
    _disposed = true;
    syncChanges.dispose();
    for (final StreamSubscription<FormulaSnapshot> sub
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
