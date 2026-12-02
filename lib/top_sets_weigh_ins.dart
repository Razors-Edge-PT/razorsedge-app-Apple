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

  /// Every weigh-in the server has sent so far.
  final List<BodyweightEntry> _entries = <BodyweightEntry>[];

  /// [_entries] and any older weigh-ins saved on this device, while the server
  /// can't be reached. Some may be missing, so they never make a day known,
  /// and the server's next page replaces them.
  List<BodyweightEntry>? _withSaved;
  final Map<String, ({double? kg, bool known})> _byDay =
      <String, ({double? kg, bool known})>{};
  DocumentSnapshot<Map<String, dynamic>>? _last;
  String? _lastDay;
  bool _complete = false;
  bool _closed = false;
  Future<void>? _pageLoad;

  /// How many weigh-in documents the server has sent.
  int get documentsRead => _documentsRead;
  int _documentsRead = 0;

  /// The bodyweight recorded on or before [date].
  ///
  /// `known` is false while a weigh-in that the server has not sent could
  /// change the answer, so null means "never recorded" only when `known` is
  /// true. Until then, the answer is only the best one saved on this device,
  /// if any. The last day loaded may be incomplete, so a weigh-in from that day
  /// is not enough: another one that day could be used instead.
  ({double? kg, bool known}) on(DateTime date) {
    final String day = bodyweightDateKeyOf(date);
    return _byDay.putIfAbsent(day, () {
      final RecordedBodyweight? pick = pickBodyweightAsOf(_entries, day);
      final bool known = _complete ||
          (pick != null && pick.dateKey.compareTo(_lastDay!) > 0);
      if (known) return (kg: pick?.weightKg, known: true);
      final List<BodyweightEntry>? saved = _withSaved;
      return (
        kg: saved == null ? null : pickBodyweightAsOf(saved, day)?.weightKg,
        known: false,
      );
    });
  }

  /// Loads until [on] knows the answer for [date]. Every later date is then
  /// known too. Throws if a page fails, or if the server can't be reached and
  /// only saved weigh-ins are available. Calling it again carries on from the
  /// last page the server sent. Stops early after [close].
  Future<void> loadBackTo(DateTime date) async {
    while (!_closed && !on(date).known) {
      await (_pageLoad ??= _loadPage().whenComplete(() => _pageLoad = null));
    }
  }

  /// Stops loading, even part way through [loadBackTo].
  void close() => _closed = true;

  Future<void> _loadPage() async {
    Query<Map<String, dynamic>> query =
        _weights.orderBy('timestamp', descending: true);
    if (_last != null) query = query.startAfterDocument(_last!);
    final QuerySnapshot<Map<String, dynamic>> page =
        await query.limit(pageSize).get();
    if (page.metadata.isFromCache) {
      if (_closed) return;
      // Any of them may be missing from this device, not only the oldest ones.
      final List<QueryDocumentSnapshot<Map<String, dynamic>>> saved =
          page.docs.length < pageSize
              ? page.docs
              : (await query.get(const GetOptions(source: Source.cache))).docs;
      _withSaved = <BodyweightEntry>[
        ..._entries,
        for (final d in saved)
          if (_entryOf(d) case final BodyweightEntry entry) entry,
      ];
      _byDay.clear();
      throw StateError('Only the weigh-ins saved on this device are available');
    }
    final List<QueryDocumentSnapshot<Map<String, dynamic>>> docs = page.docs;
    _documentsRead += docs.length;
    _withSaved = null;
    for (final d in docs) {
      // The server's cursor moves past every row it sent, whatever it holds.
      _last = d;
      final Object? stamp = d.data()['timestamp'];
      // Firestore sorts a field by type first. Newest first, text and other
      // types come BEFORE every date, and numbers after them. A row without a
      // date is skipped: it never says that the history has ended.
      if (stamp is! Timestamp) continue;
      _lastDay = bodyweightDateKeyOf(stamp.toDate());
      if (_entryOf(d) case final BodyweightEntry entry) _entries.add(entry);
    }
    // Only the server running out of rows ends the history.
    if (docs.length < pageSize) _complete = true;
    _byDay.clear();
  }

  static BodyweightEntry? _entryOf(
      QueryDocumentSnapshot<Map<String, dynamic>> d) {
    final Map<String, dynamic> data = d.data();
    final Object? stamp = data['timestamp'];
    final Object? weight = data['weight'];
    if (stamp is! Timestamp || weight is! num) return null;
    final DateTime at = stamp.toDate();
    return BodyweightEntry(
      weight: weight.toDouble(),
      unit: data['unit']?.toString(),
      tod: data['tod']?.toString(),
      dateKey: bodyweightDateKeyOf(at),
      tsMillis: at.millisecondsSinceEpoch,
      id: d.id,
    );
  }
}
