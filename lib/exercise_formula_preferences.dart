import 'dart:async';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter/foundation.dart';

import 'e1rm.dart';

/// Athlete-wide training settings. The existing private block_planner
/// collection grants the same access to an assigned coach as the two editors.
class ExerciseFormulaPreferences extends ChangeNotifier {
  ExerciseFormulaPreferences({FirebaseFirestore? firestore}) : _db = firestore;
  static ExerciseFormulaPreferences shared = ExerciseFormulaPreferences();
  final FirebaseFirestore? _db;
  final _values = <String, Map<String, E1rmFormula>>{};
  final _revision = <String, int>{};
  final _subscriptions = <String, StreamSubscription<dynamic>>{};

  DocumentReference<Map<String, dynamic>> _document(String uid) =>
      (_db ?? FirebaseFirestore.instance).collection('users').doc(uid)
          .collection('block_planner').doc('exercise_formulas');

  int revision(String? uid) => _revision[uid] ?? 0;

  E1rmFormula forExercise(String? uid, String? id) =>
      _values[uid]?[id?.trim().toLowerCase()] ?? E1rmFormula.goodlift;

  void watch(String? uid) {
    if (uid == null || uid.isEmpty || _subscriptions.containsKey(uid)) return;
    DocumentReference<Map<String, dynamic>> doc;
    try {
      doc = _document(uid);
    } catch (_) {
      return; // Headless calculations also work without an initialized Firebase.
    }
    _subscriptions[uid] = doc.snapshots().listen((snap) {
      final raw = snap.data()?['byId'];
      final next = <String, E1rmFormula>{
        if (raw is Map)
          for (final entry in raw.entries)
            if (entry.key is String)
              (entry.key as String).toLowerCase(): E1rmFormula.fromStored(entry.value),
      };
      if (mapEquals(_values[uid] ?? const {}, next)) return;
      _values[uid] = next;
      _revision[uid] = revision(uid) + 1;
      notifyListeners();
    }, onError: (Object error) {
      _subscriptions.remove(uid)?.cancel();
      if (_values.remove(uid) != null) {
        _revision[uid] = revision(uid) + 1;
        notifyListeners();
      }
      debugPrint('Exercise formula preferences unavailable: $error');
    });
  }

  Future<void> save(String uid, String id, E1rmFormula formula) {
    if (uid.isEmpty || id.trim().isEmpty) throw ArgumentError('Missing exercise identity');
    watch(uid);
    // A nested merge updates only this leaf, including concurrent edits to
    // other exercises. Firestore snapshots include optimistic offline writes.
    return _document(uid).set({
      'byId': {id.trim().toLowerCase(): formula.name}
    }, SetOptions(merge: true));
  }

  @override
  void dispose() {
    for (final sub in _subscriptions.values) { sub.cancel(); }
    super.dispose();
  }
}
