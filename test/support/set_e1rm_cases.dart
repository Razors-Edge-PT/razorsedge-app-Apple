/// One set, and the E1RM that every training screen must show for it (CR07).
///
/// Each is one rep at 0 RIR, so its E1RM is exactly the load that was lifted:
/// the bodyweight AND the added load on a bodyweight exercise.
class SetE1rmCase {
  const SetE1rmCase(
    this.name,
    this.set,
    this.e1rmKg, {
    this.bodyweightKg = 80,
    this.ordinary = false,
  });

  final String name;

  /// The set exactly as it is saved.
  final Map<String, dynamic> set;

  /// Null when it can't be known. A dash is shown, never a guess.
  final double? e1rmKg;

  /// Recorded on or before that day, or null when none was.
  final double? bodyweightKg;

  /// Bench Press. The others are Pull-Up.
  final bool ordinary;

  /// Whether it can also be typed in. Only the old screen saved totals.
  bool get canBeTyped => set.containsKey('setIndex');

  @override
  String toString() => name;
}

const String kCasePullId = 'RFyjAjezFs8Rf7CQoaXz';
const String kCasePullName = 'Pull-Up';
const String kCaseBenchId = 'ex_bench';
const String kCaseBenchName = 'Bench Press';

Map<String, dynamic> _wes2(num weight) => <String, dynamic>{
      'setIndex': 0, 'weight': weight, 'reps': 1, 'rir': 0,
    };

Map<String, dynamic> _old(num total, [num? typedAdded]) => <String, dynamic>{
      'weight': total,
      'reps': 1,
      'rir': 0,
      if (typedAdded != null) 'weightAdded': typedAdded,
    };

final List<SetE1rmCase> kSetE1rmCases = <SetE1rmCase>[
  SetE1rmCase('+0 kg', _wes2(0), 80),
  SetE1rmCase('+20 kg', _wes2(20), 100),
  SetE1rmCase('+20 kg at another bodyweight', _wes2(20), 92.5,
      bodyweightKg: 72.5),
  SetE1rmCase('an old total', _old(95), 95),
  SetE1rmCase('an assisted old total', _old(60), 60),
  SetE1rmCase('an old total with its typed added load', _old(95, 20), 100),
  SetE1rmCase('+0 kg with no weigh-in', _wes2(0), null, bodyweightKg: null),
  SetE1rmCase('+20 kg with no weigh-in', _wes2(20), null, bodyweightKg: null),
  SetE1rmCase('an old total with no weigh-in', _old(60), 60,
      bodyweightKg: null),
  SetE1rmCase('an ordinary lift', _wes2(100), 100, ordinary: true),
  SetE1rmCase('an ordinary lift with no weigh-in', _wes2(100), 100,
      bodyweightKg: null, ordinary: true),
];
