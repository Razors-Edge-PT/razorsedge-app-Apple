/// The New Zealand calendar month — the one the server's leaderboard and
/// monthly profile periods run on (Pacific/Auckland, see `currentPeriodKey` in
/// functions/leaderboard/firestore_store.js) — whatever zone this device is in.
///
/// Only "which month is it now?" is answered here. A training date is never
/// converted: workouts keep their own `YYYY-MM-DD` keys.
///
/// The offset follows the daylight-saving rule in force since 2007: NZDT
/// (UTC+13) from 2 am on the last Sunday of September to 3 am on the first
/// Sunday of April, otherwise NZST (UTC+12). Both changes fall at 14:00 UTC on
/// the Saturday. functions/test/fixtures/nz_period_vectors.json pins this to
/// the server's own calendar.
library;

/// The `YYYY-MM` month it is in New Zealand at [now].
String nzPeriodKey(DateTime now) {
  final DateTime utc = now.toUtc();
  final DateTime local = utc.add(_nzOffset(utc));
  return '${local.year.toString().padLeft(4, '0')}-'
      '${local.month.toString().padLeft(2, '0')}';
}

/// Shifts a validated YYYY-MM key by whole calendar months.
String shiftMonthKey(String key, int months) {
  final DateTime month = DateTime.parse('$key-01');
  final DateTime shifted = DateTime.utc(month.year, month.month + months);
  return shifted.toIso8601String().substring(0, 7);
}

bool isMonthKey(String key) => RegExp(r'^\d{4}-(0[1-9]|1[0-2])$').hasMatch(key);

String latestCompletedNzMonth(DateTime now) =>
    shiftMonthKey(nzPeriodKey(now), -1);

/// The `YYYY-MM-DD` day it is in New Zealand at the instant [at], whatever
/// zone this device is in. The server reads an instant the same way
/// (`localDateKey(…, 'Pacific/Auckland')`), so a record saved at 13:00 UTC on
/// 30 November is on 1 December on every device (CR09.c).
String nzDateKeyOf(DateTime at) {
  final DateTime utc = at.toUtc();
  final DateTime local = utc.add(_nzOffset(utc));
  return '${local.year.toString().padLeft(4, '0')}-'
      '${local.month.toString().padLeft(2, '0')}-'
      '${local.day.toString().padLeft(2, '0')}';
}

/// The instant (UTC) the next New Zealand month begins after [now].
DateTime nextNzMonthStart(DateTime now) {
  final DateTime utc = now.toUtc();
  final DateTime local = utc.add(_nzOffset(utc));
  final DateTime midnight = DateTime.utc(local.year, local.month + 1);
  // Neither change happens within an hour of a month's first midnight, so the
  // offset just before it is the one in force at it.
  return midnight.subtract(
      _nzOffset(midnight.subtract(const Duration(hours: 13))));
}

Duration _nzOffset(DateTime utc) {
  const Duration beforeSunday = Duration(hours: 10); // Saturday 14:00 UTC
  final DateTime firstOfApril = DateTime.utc(utc.year, 4);
  final DateTime lastOfSeptember = DateTime.utc(utc.year, 9, 30);
  final DateTime standardFrom = firstOfApril
      .add(Duration(days: (DateTime.sunday - firstOfApril.weekday) % 7))
      .subtract(beforeSunday);
  final DateTime daylightFrom = lastOfSeptember
      .subtract(Duration(days: lastOfSeptember.weekday % 7))
      .subtract(beforeSunday);
  final bool standard =
      !utc.isBefore(standardFrom) && utc.isBefore(daylightFrom);
  return Duration(hours: standard ? 12 : 13);
}
