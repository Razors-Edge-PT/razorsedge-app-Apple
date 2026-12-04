import 'package:fake_cloud_firestore/fake_cloud_firestore.dart';
import 'package:localtest222/exercise_formula_preferences.dart';
import 'package:localtest222/e1rm.dart';
// The original low-rep reference used traditional Brzycki. Selecting that
// personal curve must reproduce its training rules and field provenance.
//
// The golden values were captured from origin/main (fdc94e41) by the
// two-tree parity harness over every rep model × progression model × date ×
// typed-input shape (7,680 cases; zero differences outside the approved
// strict-before same-day-history cases). This suite pins a representative
// sample of those cases — every rep model, two progression models, three
// dates without same-day history, four input shapes, plus bodyweight and
// timed exercises — comparing every set's values, the set count and the
// provenance of every field.

import 'package:flutter_test/flutter_test.dart';
import 'package:localtest222/WES2_hint_service.dart';
import 'package:localtest222/WES2_models.dart';
import 'package:localtest222/periodization_model_utils.dart';

import 'support/wes2_origin_main_golden.dart';
import 'support/wes2_parity_fixture.dart';

/// JavaScript `String(number)` formatting, as used when the golden was
/// captured (95.0 → "95", 1.25 → "1.25").
String _num(Object? v) {
  if (v == null) return '-';
  if (v is double && v == v.truncateToDouble()) return v.toInt().toString();
  return v.toString();
}

String _field(Wes2FieldState<Object> f) => <String>[
      _num(f.actualValue),
      _num(f.hintValue),
      f.origin.name,
      f.hintOrigin.name,
    ].join(',');

String _encode(Wes2ExerciseRow r) =>
    '${r.setCount}#${r.sets.map((s) => '${_field(s.weight)};${_field(s.reps)};${_field(s.rir)}').join('|')}';

/// The ONLY golden cases the 1.2 kg E1RM tolerance changes (DECISIONS.md
/// S-19). The generated golden itself is left exactly as captured.
///
/// All five are the same Set 2. Chin-Up Set 1 is +96.25 typed × 1 @ 2.5 at the
/// default 80 kg bodyweight. A previous RIR above 2.0 means no drop-off, so the
/// target is 176.25 × 36 / 33.5 = 189.4030. Set 2 is planned at RIR 3:
///   • before: +92.5 × 1 = 188.1818, a miss of 1.2212 (over 1.2);
///   • now: +87.5 × 2 = 188.4375, a miss of 0.9655. It is the first weight
///     below the old +90 limit, and the first within tolerance.
/// Sets 3 to 5 differ only because each follows from the set before it.
const Map<String, List<(String, String)>> _toleranceChanges =
    <String, List<(String, String)>>{
  'DUP, By Exposure': _steppedRir,
  'DUP, Signature': <(String, String)>[
    ('92.5x1@3', '87.5x2@3'),
    ('90x1@3.5', '85x2@3.5'),
    ('90x1@3.5', '85x2@3.5'),
    ('90x1@3.5', '85x2@3.5'),
  ],
  'DUP, By Week': _steppedRir,
  'Linear, Classic': _constantRir,
  'Linear, by Exposure': _constantRir,
};

const List<(String, String)> _steppedRir = <(String, String)>[
  ('92.5x1@3', '87.5x2@3'),
  ('90x1@3.5', '85x2@3.5'),
  ('87.5x1@4', '82.5x2@4'),
  ('85x1@4.5', '80x2@4.5'),
];

const List<(String, String)> _constantRir = <(String, String)>[
  ('92.5x1@3', '87.5x2@3'),
  ('92.5x1@3', '87.5x2@3'),
  ('92.5x1@3', '87.5x2@3'),
  ('92.5x1@3', '87.5x2@3'),
];

String _toleranceKey(String repModel) =>
    'A|Chin-Up|$repModel|Smart Progression|2026-01-25|s1:w';

/// A set of generated hints such as `87.5x2@3`, in the golden's encoding.
String _hints(String set) {
  final List<String> p = set.split(RegExp('[x@]'));
  return p.map((String v) => '-,$v,modelHint,modelHint').join(';');
}

/// The golden with the changed sets swapped in. Fails if the golden does not
/// hold the documented old values, so this list cannot hide anything else.
String _expected(String key, String golden) {
  for (final MapEntry<String, List<(String, String)>> e
      in _toleranceChanges.entries) {
    if (key != _toleranceKey(e.key)) continue;
    final List<String> sets = golden.split('|');
    expect(sets.length, e.value.length + 1);
    for (int i = 0; i < e.value.length; i++) {
      expect(sets[i + 1], _hints(e.value[i].$1), reason: '$key set ${i + 2}');
      sets[i + 1] = _hints(e.value[i].$2);
    }
    return sets.join('|');
  }
  return golden;
}

const Map<String, Ex> _exercises = <String, Ex>{
  'Parity Cable Pull': kPlain,
  'Chin-Up': kChin,
  'Weighted Plank': kPlank,
};

void main() {
  setUpAll(() async {
    final prefs = ExerciseFormulaPreferences(firestore: FakeFirebaseFirestore());
    ExerciseFormulaPreferences.shared = prefs;
    for (final ex in _exercises.values) {
      await prefs.save(kUid, ex.id, E1rmFormula.brzycki);
    }
    await Future<void>.delayed(Duration.zero);
    PeriodizationModelUtils.historyUid = kUid;
  });
  tearDownAll(() {
    PeriodizationModelUtils.clearHistorySnapshot();
    ExerciseFormulaPreferences.shared.dispose();
    ExerciseFormulaPreferences.shared = ExerciseFormulaPreferences();
  });

  tearDown(() {
    PeriodizationModelUtils.savedWorkoutsList = <Map<String, dynamic>>[];
    PeriodizationModelUtils.topSetsByExercise.clear();
  });

  test('every documented tolerance change is a golden case', () {
    expect(_toleranceChanges, hasLength(5));
    for (final String repModel in _toleranceChanges.keys) {
      expect(kOriginMainGolden, contains(_toleranceKey(repModel)));
    }
  });

  for (final MapEntry<String, String> g in kOriginMainGolden.entries) {
    test(g.key, () {
      final List<String> p = g.key.split('|');
      final Ex ex = _exercises[p[1]]!;
      final Typed input = kInputs.firstWhere((Typed t) => t.name == p[5]);
      final List<int> ymd = p[4].split('-').map(int.parse).toList();
      PeriodizationModelUtils.savedWorkoutsList = historyFor(ex);
      PeriodizationModelUtils.topSetsByExercise.clear();
      final Wes2ExerciseRow out = Wes2HintServiceImpl(
        exerciseSettings: <String, dynamic>{ex.id: settingsFor(p[2], p[3])},
        blockStartDate: kBlockStart,
        blockEndDate: kBlockEnd,
        uid: kUid,
      ).resolveRow(
        row: rowFor(ex, input),
        prescriptions: Wes2Prescriptions.none,
        uid: kUid,
        date: DateTime(ymd[0], ymd[1], ymd[2]),
      );
      expect(_encode(out), _expected(g.key, g.value));
    });
  }
}
