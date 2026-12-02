// How saved workout records compare (CR09). The server's inventory (CR03) must
// give the same answers, so both use functions/showcase/saved_record_vectors.json.
// Every expected answer in it was written by hand.

import 'dart:convert';
import 'dart:io';

import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:localtest222/SavedWorkoutsScreen.dart';
import 'package:localtest222/profile/core/nz_calendar.dart';
import 'package:localtest222/saved_record_match.dart';

void main() {
  final List<Map<String, dynamic>> cases = ((jsonDecode(
              File('functions/showcase/saved_record_vectors.json')
                  .readAsStringSync()) as Map<String, dynamic>)['cases']
          as List<dynamic>)
      .cast<Map<String, dynamic>>();

  test('the cases cover every answer', () {
    final Set<Object?> answers = <Object?>{
      for (final c in cases) ...(c['expect'] as Map<String, dynamic>).values,
    };
    expect(answers, <String>{
      for (final RecordMatch m in RecordMatch.values) m.name,
      'noDate',
    });
  });

  for (final Map<String, dynamic> c in cases) {
    test('${c['name']}', () {
      final Map<String, Map<String, dynamic>> records =
          (c['records'] as Map<String, dynamic>)
              .cast<String, Map<String, dynamic>>();
      // The order in which they are read must not matter.
      for (final bool reversed in <bool>[false, true]) {
        final docs = [
          for (final MapEntry<String, Map<String, dynamic>> r
              in records.entries)
            (id: r.key, data: r.value),
        ];
        final grouped = groupSavedWorkouts(reversed ? docs.reversed : docs);
        final Map<String, String> answers = <String, String>{
          for (final SavedWorkout w in grouped.undated) w.id: 'noDate',
          for (final List<SavedWorkout> day in grouped.byDay.values)
            for (final SavedWorkout w in day)
              if (!isDayRecord(w.id)) w.id: w.match!.name,
        };
        expect(answers, c['expect']);

        // Every record is there once, by itself, exactly as it was stored.
        final List<SavedWorkout> all = <SavedWorkout>[
          ...grouped.byDay.values.expand((List<SavedWorkout> d) => d),
          ...grouped.undated,
        ];
        expect(all.map((SavedWorkout w) => w.id),
            unorderedEquals(records.keys));
        for (final SavedWorkout w in all) {
          final Object? exercises = records[w.id]!['exercises'];
          expect(
              w.exercises,
              exercises is List
                  ? exercises.whereType<Map<String, dynamic>>().toList()
                  : isEmpty);
          if (isDayRecord(w.id)) expect(w.match, isNull);
        }
      }
      for (final MapEntry<String, dynamic> d
          in ((c['days'] ?? <String, dynamic>{}) as Map<String, dynamic>)
              .entries) {
        expect(recordDayKey(d.key, records[d.key]!['date']), d.value);
      }
    });
  }

  // CR09.c: one record, one day, on every device. The server's inventory
  // reads a moment in New Zealand (functions/test/saved_records.test.js uses
  // the same instants), so the viewer does too, whatever zone it runs in.
  test('a moment in time is read in New Zealand, and a local date as it is', () {
    for (final (String utc, String nzDay) in const <(String, String)>[
      ('2026-11-30T13:00:00Z', '2026-12-01'), // the reviewer's instant
      ('2026-11-30T10:59:59Z', '2026-11-30'), // 11:59 pm, daylight saving
      ('2026-11-30T11:00:00Z', '2026-12-01'),
      ('2026-06-10T11:59:59Z', '2026-06-10'), // standard time
      ('2026-06-10T12:00:00Z', '2026-06-11'),
      ('2029-03-31T13:59:59Z', '2029-04-01'), // the clocks go back that night
      ('2029-04-01T13:00:00Z', '2029-04-02'),
      ('2028-02-29T10:30:00Z', '2028-02-29'),
    ]) {
      final DateTime at = DateTime.parse(utc);
      // The same instant, written in UTC and in this device's own zone.
      for (final DateTime instant in <DateTime>[at, at.toLocal()]) {
        expect(recordDayKey('x', instant), nzDay, reason: utc);
        expect(nzDateKeyOf(instant), nzDay, reason: utc);
      }
      expect(recordDayKey('x', utc), nzDay, reason: utc);
      expect(recordDayKey('x', utc.replaceFirst('Z', '+00:00')), nzDay);
      expect(recordDayKey('x', utc.replaceFirst('Z', '+0000')), nzDay);
      expect(recordDayKey('x', at.toLocal().toIso8601String().substring(0, 19)),
          isNotNull, reason: 'a local date and time keeps its own day');

      final grouped = groupSavedWorkouts([
        (id: 'x', data: <String, dynamic>{'date': Timestamp.fromDate(at)}),
      ]);
      final List<int> ymd = nzDay.split('-').map(int.parse).toList();
      expect(grouped.byDay.keys.single, DateTime(ymd[0], ymd[1], ymd[2]),
          reason: 'listed under its New Zealand day: $utc');
    }
    // A date written without a time zone is already a local date.
    expect(recordDayKey('x', '2026-11-30T23:59:59'), '2026-11-30');
    expect(recordDayKey('x', '2026-11-30'), '2026-11-30');
  });

  test('a date is never rolled over, and an id that is not a day has none', () {
    for (final String bad in const <String>[
      '2026-02-29',
      '2026-11-31',
      '2026-00-10',
      '2026-11-10T24:00:00',
      '2026-11-10T12:60:00',
      '2026-11-10T12:00:61Z',
      '2026-11-10T12:00:00+24:00',
      '2026-11-10x',
      '20261110',
    ]) {
      expect(recordDayKey('x', bad), isNull, reason: bad);
    }
    expect(recordDayKey('2026-11-31', '2026-11-10'), isNull);
    expect(recordDayKey('2026-11-30', '2026-11-10'), '2026-11-30',
        reason: 'WES2 and scoring use the id');
  });
}
