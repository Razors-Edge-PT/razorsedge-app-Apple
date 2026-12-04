import 'bodyweight_load.dart';

/// The load one set is compared and scored by, in kg, so that choosing the best
/// set and showing its E1RM can never use different loads.
///
/// On a bodyweight exercise, this is the TOTAL load. The set itself says
/// whether [storedKg] is the added load (WES2) or the total (the old screen).
/// [bodyweightKg] must be the one recorded on or before that day. Without one,
/// an added load has no total. The result is then null, and is never guessed.
double? comparedLoadKg(
  Map<dynamic, dynamic> set,
  double storedKg, {
  required bool isBodyweight,
  required double? bodyweightKg,
}) {
  if (!isBodyweight) return storedKg;
  final double? total = totalLoadKg(
    basis: BodyweightLoadBasis.ofSetMap(set),
    storedKg: storedKg,
    typedAddedKg: typedAddedKgOf(set),
    bodyweightKg: bodyweightKg,
  );
  return total == null || total <= 0 ? null : total;
}
