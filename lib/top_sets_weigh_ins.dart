import 'package:cloud_firestore/cloud_firestore.dart';

import 'bodyweight_load.dart';

/// One athlete's weigh-ins, loaded newest first and only as far back as needed,
/// so that each workout uses the bodyweight recorded on or before its day.
///
/// This is separate from PeriodizationModelUtils' bodyweight history, which
/// holds every weigh-in for progression. A screen that has loaded only part of
/// the history must never replace it.
class WeighInHistory {
  WeighInHistory(this._weights, {this.pageSize = 200});

  final CollectionReference<Map<String, dynamic>> _weights;
  final int pageSize;

  final List<BodyweightEntry> _entries = <BodyweightEntry>[];
  final Map<String, ({double? kg, bool known})> _byDay =
      <String, ({double? kg, bool known})>{};
  DocumentSnapshot<Map<String, dynamic>>? _last;
  String? _lastDay;
  bool _complete = false;
  Future<void>? _pageLoad;

  /// How many weigh-in documents have been read.
  int get documentsRead => _documentsRead;
  int _documentsRead = 0;

  /// The bodyweight recorded on or before [date].
  ///
  /// `known` is false while a weigh-in that has not been loaded could change
  /// the answer, so null means "never recorded" only when `known` is true. The
  /// last day loaded may be incomplete, so a weigh-in from that day is not
  /// enough: another one that day could be used instead.
  ({double? kg, bool known}) on(DateTime date) {
    final String day = bodyweightDateKeyOf(date);
    return _byDay.putIfAbsent(day, () {
      final RecordedBodyweight? pick = pickBodyweightAsOf(_entries, day);
      final bool known = _complete ||
          (pick != null && pick.dateKey.compareTo(_lastDay!) > 0);
      return (kg: known ? pick?.weightKg : null, known: known);
    });
  }

  /// Loads until [on] knows the answer for [date]. Every later date is then
  /// known too. Throws if a page fails. Calling it again carries on from there.
  Future<void> loadBackTo(DateTime date) async {
    while (!on(date).known) {
      await (_pageLoad ??= _loadPage().whenComplete(() => _pageLoad = null));
    }
  }

  Future<void> _loadPage() async {
    Query<Map<String, dynamic>> query =
        _weights.orderBy('timestamp', descending: true).limit(pageSize);
    if (_last != null) query = query.startAfterDocument(_last!);
    final List<QueryDocumentSnapshot<Map<String, dynamic>>> docs =
        (await query.get()).docs;
    _documentsRead += docs.length;
    for (final d in docs) {
      final Map<String, dynamic> data = d.data();
      final Object? stamp = data['timestamp'];
      if (stamp is! Timestamp) {
        // Firestore sorts by type, so there are no more timestamps after this.
        _complete = true;
        break;
      }
      final DateTime at = stamp.toDate();
      _last = d;
      _lastDay = bodyweightDateKeyOf(at);
      final Object? weight = data['weight'];
      if (weight is! num) continue;
      _entries.add(BodyweightEntry(
        weight: weight.toDouble(),
        unit: data['unit']?.toString(),
        tod: data['tod']?.toString(),
        dateKey: _lastDay,
        tsMillis: at.millisecondsSinceEpoch,
        id: d.id,
      ));
    }
    if (docs.length < pageSize) _complete = true;
    _byDay.clear();
  }
}
