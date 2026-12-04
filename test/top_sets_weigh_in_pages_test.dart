// CR10.a: a weigh-in row whose `timestamp` is not a date never ends the
// history. Firestore orders a field by type first, so newest first, text (and
// other types) come before every date. The reader must skip such rows, keep the
// server cursor moving, and decide that history has ended only when the server
// runs out of rows.

// ignore_for_file: subtype_of_sealed_class

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:localtest222/top_sets_weigh_ins.dart';

/// One row as the server holds it.
class _Row {
  _Row(this.id, this.data);
  final String id;
  final Map<String, dynamic> data;
}

class _Doc extends Fake implements QueryDocumentSnapshot<Map<String, dynamic>> {
  _Doc(this.row);
  final _Row row;
  @override
  String get id => row.id;
  @override
  Map<String, dynamic> data() => row.data;
}

class _Meta extends Fake implements SnapshotMetadata {
  _Meta(this.isFromCache);
  @override
  final bool isFromCache;
}

class _Page extends Fake implements QuerySnapshot<Map<String, dynamic>> {
  _Page(this.docs, {bool cache = false}) : metadata = _Meta(cache);
  @override
  final List<QueryDocumentSnapshot<Map<String, dynamic>>> docs;
  @override
  final SnapshotMetadata metadata;
  @override
  int get size => docs.length;
}

/// The server: [rows] are already in Firestore's order, newest first.
class _Server {
  _Server(this.rows);
  final List<_Row> rows;
  int reads = 0;
  int rowsSent = 0;
  bool offline = false;

  /// Rows saved on this device, for an offline read.
  Set<String> saved = <String>{};
}

class _Weights extends Fake implements CollectionReference<Map<String, dynamic>> {
  _Weights(this.server, {this.after, this.max});
  final _Server server;
  final String? after;
  final int? max;

  @override
  Query<Map<String, dynamic>> orderBy(Object field, {bool descending = false}) {
    expect(field, 'timestamp');
    expect(descending, isTrue);
    return this;
  }

  @override
  Query<Map<String, dynamic>> startAfterDocument(DocumentSnapshot<Object?> d) =>
      _Weights(server, after: d.id, max: max);

  @override
  Query<Map<String, dynamic>> limit(int limit) =>
      _Weights(server, after: after, max: limit);

  @override
  Future<QuerySnapshot<Map<String, dynamic>>> get([GetOptions? options]) async {
    int start = 0;
    if (after != null) start = server.rows.indexWhere((r) => r.id == after) + 1;
    final Iterable<_Row> rest = server.rows.skip(start);
    if (options?.source == Source.cache || server.offline) {
      final List<_Row> saved =
          rest.where((r) => server.saved.contains(r.id)).toList();
      return _Page(
          (max == null ? saved : saved.take(max!)).map(_Doc.new).toList(),
          cache: true);
    }
    server.reads++;
    final List<_Row> page = (max == null ? rest : rest.take(max!)).toList();
    server.rowsSent += page.length;
    return _Page(page.map(_Doc.new).toList());
  }
}

/// Noon in Auckland on [day] of November 2026.
DateTime _nov(int day) => DateTime.utc(2026, 11, day - 1, 23);

_Row _weighIn(String id, int day, double kg) => _Row(id, <String, dynamic>{
      'weight': kg,
      'unit': 'kg',
      'tod': 'am',
      'timestamp': Timestamp.fromDate(_nov(day)),
    });

/// Rows whose stamp is not a date: text, a map and a list sort before dates.
List<_Row> _broken(String prefix, int n) => <_Row>[
      for (int i = 0; i < n; i++)
        _Row('$prefix$i', <String, dynamic>{
          'weight': 99,
          'unit': 'kg',
          'timestamp': i % 3 == 0
              ? '2026-11-${20 + i}'
              : i % 3 == 1
                  ? <String, dynamic>{'seconds': 1}
                  : <int>[1, 2],
        }),
    ];

void main() {
  test('a text row before the dates does not hide an 80 kg weigh-in', () async {
    final _Server server = _Server(<_Row>[
      ..._broken('text', 1),
      _weighIn('w1', 10, 80),
    ]);
    final WeighInHistory history = WeighInHistory(_Weights(server));
    await history.loadBackTo(_nov(15));
    expect(history.on(_nov(15)), (kg: 80.0, known: true));
    expect(history.on(_nov(9)), (kg: null, known: true),
        reason: 'only the server running out ends it');
  });

  test('a whole page without dates is passed, and the next page is read',
      () async {
    final _Server server = _Server(<_Row>[
      ..._broken('text', 6),
      _weighIn('w3', 20, 85),
      _weighIn('w2', 12, 82),
      _weighIn('w1', 5, 80),
      // Numbers sort after every date, newest first. Still not a date.
      _Row('n1', <String, dynamic>{'weight': 70, 'unit': 'kg', 'timestamp': 12345}),
    ]);
    for (final int pageSize in <int>[1, 2, 3, 6, 7, 50]) {
      server.reads = 0;
      server.rowsSent = 0;
      final WeighInHistory history =
          WeighInHistory(_Weights(server), pageSize: pageSize);
      await history.loadBackTo(_nov(25));
      expect(history.on(_nov(25)), (kg: 85.0, known: true), reason: '$pageSize');
      await history.loadBackTo(_nov(13));
      expect(history.on(_nov(13)), (kg: 82.0, known: true), reason: '$pageSize');
      await history.loadBackTo(_nov(6));
      expect(history.on(_nov(6)), (kg: 80.0, known: true), reason: '$pageSize');
      await history.loadBackTo(_nov(1));
      expect(history.on(_nov(1)), (kg: null, known: true), reason: '$pageSize');
      // Every row was read once, and the reads stopped.
      expect(server.rowsSent, server.rows.length, reason: '$pageSize');
      expect(history.documentsRead, server.rows.length);
      final int reads = server.reads;
      await history.loadBackTo(_nov(1));
      expect(server.reads, reads, reason: 'no loop: $pageSize');
    }
  });

  test('after a sparse offline page, a retry online gives the same exact answer',
      () async {
    final _Server server = _Server(<_Row>[
      ..._broken('text', 4),
      _weighIn('w2', 18, 84),
      _weighIn('w1', 3, 81),
    ])
      ..offline = true
      ..saved = <String>{'w1'};
    final WeighInHistory history = WeighInHistory(_Weights(server), pageSize: 3);
    await expectLater(history.loadBackTo(_nov(20)), throwsStateError);
    final ({double? kg, bool known}) offline = history.on(_nov(20));
    expect(offline.known, isFalse, reason: 'a saved weigh-in never makes it known');
    expect(offline.kg, 81.0, reason: 'only the best this device has');

    server.offline = false;
    await history.loadBackTo(_nov(20));
    expect(history.on(_nov(20)), (kg: 84.0, known: true));
    await history.loadBackTo(_nov(10));
    expect(history.on(_nov(10)), (kg: 81.0, known: true));
  });

  test('leaving stops the reads, and a new athlete starts from the top',
      () async {
    final _Server server = _Server(<_Row>[
      ..._broken('text', 9),
      _weighIn('w1', 2, 79),
    ]);
    final WeighInHistory history = WeighInHistory(_Weights(server), pageSize: 3);
    history.close();
    await history.loadBackTo(_nov(10));
    expect(server.reads, 0, reason: 'nothing is read after leaving');
    expect(history.on(_nov(10)).known, isFalse);

    final WeighInHistory other = WeighInHistory(_Weights(server), pageSize: 3);
    await other.loadBackTo(_nov(10));
    expect(other.on(_nov(10)), (kg: 79.0, known: true));
    expect(server.reads, 4, reason: 'three pages of other rows, then the date');
  });
}
