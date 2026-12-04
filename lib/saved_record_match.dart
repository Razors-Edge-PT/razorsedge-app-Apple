/// How saved workout records relate to each other, to read only.
///
/// WES2 saves each day's workout under its date. Older screens used random ids,
/// and an old summary screen could save another copy of a day, without its
/// exercise ids, and sometimes of the NEXT day. So a record can be a copy, or
/// hold training that is nowhere else, and its best set can't show which. Every
/// set is compared, and how often it appears.
///
/// A match is never proof that a record can be changed or deleted.
///
/// Pinned mirror of `functions/showcase/saved_records.js`. Both suites assert
/// `functions/showcase/saved_record_vectors.json`.
library;

import 'bodyweight_load.dart';
import 'profile/core/nz_calendar.dart';

/// How a record compares with the records it could be a copy of.
enum RecordMatch {
  /// It holds exactly the same sets as another record for its day, and every
  /// exercise in both is proven to be the same one by its id.
  exact,

  /// As [exact], but an exercise can only be matched by its name. Two
  /// different exercises can share a name, so it is never called a copy.
  ambiguous,

  /// It holds the same sets as a record for the day before or after, which may
  /// be where they belong. Its exercises may match only by name.
  wrongDay,

  /// It shares a set with a record for its day, or for the day before or
  /// after, but they are not the same.
  similar,

  /// It shares nothing with them.
  unique,
}

/// One set that was lifted, as it is compared.
class _Set {
  _Set(this.ids, this.name, this.exact, this.load);

  /// The row's ids, in order. Usually one. An old row has none, and a damaged
  /// one can have two.
  final List<String> ids;
  final String name;

  /// Everything that makes two sets the same. [load] is only the weight and
  /// reps.
  final String exact;
  final String load;

  /// The exercise, or null when only its name can say.
  String? get id => ids.length == 1 ? ids.single : null;
  String get identity => ids.isEmpty ? 'name:$name' : 'id:${ids.join('/')}';
}

String _text(Object? v) => v == null ? '' : '$v'.trim().toLowerCase();

double? _number(Object? v) {
  final double? n = v is num
      ? v.toDouble()
      : (v is String ? double.tryParse(v.trim()) : null);
  // -0.0 and 0.0 are the same load, but are written differently.
  return n == null || !n.isFinite ? null : (n == 0 ? 0.0 : n);
}

/// The names older screens saved a set's values under.
const Map<String, String> _legacyNames = <String, String>{
  'weight': 'actualWeight',
  'reps': 'actualReps',
  'rir': 'actualRir',
};

/// A saved set's [field] ('weight', 'reps' or 'rir') as it is stored: under
/// its name, or, only when that is missing, under the name older screens used
/// (CR09.a). Only reads: the set is never changed.
Object? savedSetField(Map<dynamic, dynamic> set, String field) =>
    set[field] ?? set[_legacyNames[field]];

/// A saved set's weight, reps or RIR as a number, as scoring and [RecordMatch]
/// read it. Null when it has none: a missing RIR is not a RIR of 0.
double? savedSetWeight(Map<dynamic, dynamic> set) =>
    _number(savedSetField(set, 'weight'));
double? savedSetReps(Map<dynamic, dynamic> set) =>
    _number(savedSetField(set, 'reps'));
double? savedSetRir(Map<dynamic, dynamic> set) =>
    _number(savedSetField(set, 'rir'));

List<_Set> _setsOf(Object? exercises) {
  final List<_Set> out = <_Set>[];
  if (exercises is! List) return out;
  for (final Object? row in exercises) {
    if (row is! Map || row['sets'] is! List) continue;
    final List<String> ids = (<String>{
      _text(row['exerciseId']),
      _text(row['id']),
    }..remove(''))
        .toList()
      ..sort();
    for (final Object? s in row['sets'] as List<Object?>) {
      if (s is! Map) continue;
      // The names older screens saved are read as scoring reads them.
      final double? weight = savedSetWeight(s);
      final double? reps = savedSetReps(s);
      if (weight == null && reps == null) continue; // nothing was lifted
      final String unit = _text(s['unit'] ?? row['unit']);
      out.add(_Set(
        ids,
        _text(row['name']),
        <Object?>[
          BodyweightLoadBasis.ofSetMap(s),
          unit.isEmpty ? 'kg' : unit,
          weight,
          _number(s['weightAdded']) ?? _number(s['addedWeight']),
          reps,
          // A missing RIR is not a RIR of 0.
          savedSetRir(s),
        ].join('|'),
        '$weight x $reps',
      ));
    }
  }
  return out;
}

Map<String, int> _count(Iterable<String> keys) {
  final Map<String, int> out = <String, int>{};
  for (final String k in keys) {
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

/// The same sets, each the same number of times, with the same ids. Every
/// set must have exactly one id: a name alone never proves an exercise.
bool _sameIds(List<_Set> a, List<_Set> b) {
  if (a.length != b.length) return false;
  if (a.any((_Set s) => s.id == null) || b.any((_Set s) => s.id == null)) {
    return false;
  }
  final Map<String, int> left =
      _count(b.map((_Set s) => '${s.identity}|${s.exact}'));
  return _count(a.map((_Set s) => '${s.identity}|${s.exact}'))
      .entries
      .every((MapEntry<String, int> e) => left[e.key] == e.value);
}

/// The same sets, each the same number of times. Two sets may match by name,
/// unless both have ids and they differ.
bool _sameNames(List<_Set> a, List<_Set> b) {
  if (a.length != b.length) return false;
  // First pair up everything with the same id. That never prevents a match.
  final Map<String, int> paired =
      _count(b.where((_Set s) => s.id != null).map((_Set s) => '${s.id}|${s.exact}'));
  final List<_Set> restA = <_Set>[];
  final Map<String, int> used = <String, int>{};
  for (final _Set s in a) {
    final String key = '${s.id}|${s.exact}';
    final int n = used[key] ?? 0;
    if (s.id != null && n < (paired[key] ?? 0)) {
      used[key] = n + 1;
    } else {
      restA.add(s);
    }
  }
  final List<_Set> restB = <_Set>[];
  for (final _Set s in b) {
    final String key = '${s.id}|${s.exact}';
    final int n = used[key] ?? 0;
    if (s.id != null && n > 0) {
      used[key] = n - 1;
    } else {
      restB.add(s);
    }
  }
  String byName(_Set s) => '${s.name}|${s.exact}';
  final Map<String, int> allA = _count(restA.map(byName));
  final Map<String, int> allB = _count(restB.map(byName));
  final Map<String, int> idsA =
      _count(restA.where((_Set s) => s.id != null).map(byName));
  final Map<String, int> idsB =
      _count(restB.where((_Set s) => s.id != null).map(byName));
  // What has an id on one side needs a partner without one on the other.
  return allA.length == allB.length &&
      allA.entries.every((MapEntry<String, int> e) =>
          allB[e.key] == e.value &&
          (idsA[e.key] ?? 0) + (idsB[e.key] ?? 0) <= e.value);
}

bool _sharesASet(List<_Set> a, List<_Set> b) {
  Iterable<String> keys(_Set s) => <String>[
        if (s.id != null) 'id:${s.id}|${s.load}',
        if (s.name.isNotEmpty) 'name:${s.name}|${s.load}',
      ];
  final Set<String> theirs = b.expand(keys).toSet();
  return a.expand(keys).any(theirs.contains);
}

RecordMatch _match(
    List<_Set> record, List<List<_Set>> sameDay, List<List<_Set>> nearby) {
  if (record.isEmpty) return RecordMatch.unique;
  if (sameDay.any((o) => _sameIds(record, o))) return RecordMatch.exact;
  if (sameDay.any((o) => _sameNames(record, o))) return RecordMatch.ambiguous;
  if (nearby.any((o) => _sameIds(record, o) || _sameNames(record, o))) {
    return RecordMatch.wrongDay;
  }
  if (sameDay.followedBy(nearby).any((o) => _sharesASet(record, o))) {
    return RecordMatch.similar;
  }
  return RecordMatch.unique;
}

final RegExp _dayKey = RegExp(r'^\d{4}-\d{2}-\d{2}$');

/// A day, perhaps with a time, perhaps with its time zone. It is checked in
/// full, because Dart would turn 99:99 into a time on a later day.
final RegExp _stamp = RegExp(r'^(\d{4}-\d{2}-\d{2})'
    r'(?:[T ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?'
    r'([zZ]|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?)?$');

/// Whether a record with this id is the one WES2 and scoring use for its date.
bool isDayRecord(String id) => _dayKey.hasMatch(id);

/// [key]'s calendar day, or null when there is no such day. Dart would turn
/// 30 February into 2 March.
DateTime? _realDay(String key) {
  final DateTime? day = _dayKey.hasMatch(key) ? DateTime.tryParse(key) : null;
  return day != null && bodyweightDateKeyOf(day) == key ? day : null;
}

/// The day a record is for, as `YYYY-MM-DD`, or null when it can't be known. It
/// is never guessed. [date] is its stored date, with any Timestamp already
/// changed to a DateTime. A moment in time (a Timestamp, or a date with a
/// time zone) is read in New Zealand, as the server reads it, on every device.
/// A date with no time zone is already a local one.
String? recordDayKey(String id, Object? date) {
  if (isDayRecord(id)) return _realDay(id) == null ? null : id;
  if (date is DateTime) return nzDateKeyOf(date);
  final String text = date is String ? date.trim() : '';
  final RegExpMatch? found = _stamp.firstMatch(text);
  final String? key = found?.group(1);
  if (key == null || _realDay(key) == null) return null;
  if (found!.group(2) == null) return key; // a local date
  final DateTime? at = DateTime.tryParse(text);
  return at == null ? null : nzDateKeyOf(at);
}

/// How each record that is NOT a day's own record compares with the others.
/// One with no known day is left out, because there is nothing to compare it
/// with.
///
/// It is compared with the day's own records, and with any other record whose
/// id comes first. So of two identical extra records, only one is a copy.
Map<String, RecordMatch> matchRecords(
    Iterable<({String id, String? day, Object? exercises})> records) {
  final Map<String, List<List<_Set>>> byDay = <String, List<List<_Set>>>{};
  final List<({String id, String? day, Object? exercises})> others =
      <({String id, String? day, Object? exercises})>[];
  void add(String day, List<_Set> sets) =>
      byDay.putIfAbsent(day, () => <List<_Set>>[]).add(sets);
  for (final r in records) {
    if (r.day == null) continue;
    if (isDayRecord(r.id)) {
      add(r.day!, _setsOf(r.exercises));
    } else {
      others.add(r);
    }
  }
  others.sort((a, b) => a.id.compareTo(b.id));
  final Map<String, RecordMatch> out = <String, RecordMatch>{};
  for (final r in others) {
    final DateTime day = _realDay(r.day!)!;
    List<List<_Set>> on(int offset) =>
        byDay[bodyweightDateKeyOf(
            DateTime(day.year, day.month, day.day + offset))] ??
        const <List<_Set>>[];
    final List<_Set> sets = _setsOf(r.exercises);
    out[r.id] = _match(sets, on(0), <List<_Set>>[...on(-1), ...on(1)]);
    add(r.day!, sets);
  }
  return out;
}
